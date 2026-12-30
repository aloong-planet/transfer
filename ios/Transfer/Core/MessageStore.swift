import Foundation
import SQLite3

/// The messages and the kept receipts, in `messages.sqlite` (ios-client, Implementation Decisions; ADR-0031). What is
/// written is read back at once, and is on disk after `commit()`. Used by one thread at a time.
final class MessageStore {
    struct Stored {
        /// Greater for a message that came later
        let place: Int64
        let message: Message
    }

    /// Who sent a file that arrived, and when
    struct Arrival: Sendable {
        let peer: String
        let size: Int64
        let date: Date
    }

    private let database: Database
    /// Nil when the messages are kept for this run only
    private let file: URL?
    /// What was written since the last commit: SQLite can take all of it back when it finds no room
    private var uncommitted: [(sql: String, values: [Database.Value])] = []
    /// Whether some of `uncommitted` is not in the database
    private var isBehind = false

    private init(_ database: Database, _ file: URL?) {
        (self.database, self.file) = (database, file)
    }

    /// The messages kept in `folder`, those included that an earlier version kept there as JSON. When they cannot be
    /// opened, the messages of this run are not kept, and what is on disk stays as it is.
    static func open(in folder: URL) -> MessageStore {
        let file = folder.appendingPathComponent("messages.sqlite")
        if let database = opened(file) {
            let store = MessageStore(database, file)
            if store.takeOver(from: folder) {
                // What a full disk has no room for stays in memory, where the next commit finds it
                try? database.run("PRAGMA cache_spill = OFF")
                return store
            }
        }
        let store = inMemory()
        _ = store.takeOver(from: folder)
        return store
    }

    static func inMemory() -> MessageStore {
        let database = try! Database(":memory:")
        try! setUp(database)
        return MessageStore(database, nil)
    }

    /// A damaged database is set aside and a new one begun
    private static func opened(_ file: URL) -> Database? {
        do { return try open(file) } catch let failure as Database.Failure where [SQLITE_CORRUPT, SQLITE_NOTADB].contains(failure.code & 0xff) {
            for end in ["", "-wal", "-shm"] {
                let damaged = URL(fileURLWithPath: file.path + end), aside = URL(fileURLWithPath: file.path + ".damaged" + end)
                try? FileManager.default.removeItem(at: aside)
                try? FileManager.default.moveItem(at: damaged, to: aside)
            }
            return try? open(file)
        } catch { return nil }
    }

    private static func open(_ file: URL) throws -> Database {
        do { return try open(file, alone: false) } catch let failure as Database.Failure where failure.code & 0xff == SQLITE_IOERR {
            // A full disk has no room for the file that connections share. One alone needs none, and shows what there is.
            return try open(file, alone: true)
        }
    }

    private static func open(_ file: URL, alone: Bool) throws -> Database {
        let database = try Database(file.path)
        if alone { try database.run("PRAGMA locking_mode = EXCLUSIVE") }
        // Set before the first table: a removed conversation gives its space back. Setting it writes, for which a full disk
        // has no room.
        let vacuum = try database.rows("PRAGMA auto_vacuum") { $0.integer(0) }
        if vacuum != [2] { try database.run("PRAGMA auto_vacuum = INCREMENTAL") }
        // A commit then does not wait for the disk. The app closing loses nothing committed; the phone losing power can
        // lose the last commits, and leaves the database whole.
        try database.run("PRAGMA journal_mode = WAL")
        try database.run("PRAGMA synchronous = NORMAL")
        try setUp(database)
        return database
    }

    private static func setUp(_ database: Database) throws {
        for statement in schema { try database.run(statement) }
    }

    private static let unfinished = "status IN ('transferring', 'waiting', 'awaitingAnswer')"

    private static let schema = [
        """
        CREATE TABLE IF NOT EXISTS messages (
          place INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, peer TEXT NOT NULL, direction TEXT NOT NULL, date REAL NOT NULL,
          status TEXT NOT NULL, problem TEXT, text TEXT, name TEXT, size INTEGER, path TEXT, resume_key TEXT, sha256 TEXT,
          partial_path TEXT, stopped_at REAL, library_item TEXT
        )
        """,
        "CREATE INDEX IF NOT EXISTS messages_of_peer ON messages (peer, place)",
        "CREATE INDEX IF NOT EXISTS messages_received ON messages (peer, date) WHERE direction = 'received'",
        "CREATE INDEX IF NOT EXISTS messages_delivered ON messages (peer, place) WHERE direction = 'sent' AND status = 'done'",
        "CREATE INDEX IF NOT EXISTS messages_unfinished ON messages (place) WHERE \(unfinished)",
        "CREATE INDEX IF NOT EXISTS messages_partial ON messages (place) WHERE partial_path IS NOT NULL",
        "CREATE INDEX IF NOT EXISTS messages_arrived ON messages (path, place) WHERE direction = 'received' AND path IS NOT NULL",
        """
        CREATE TABLE IF NOT EXISTS receipts (
          session TEXT NOT NULL, file TEXT NOT NULL, token TEXT NOT NULL, size INTEGER NOT NULL, ended_at REAL,
          PRIMARY KEY (session, file)
        ) WITHOUT ROWID
        """
    ]

    // MARK: Writing

    /// Puts what was written since the last time on disk. False when it could not be, as on a full disk: it reads back all
    /// the same, and goes with the next commit.
    @discardableResult
    func commit() -> Bool {
        guard !uncommitted.isEmpty else { return true }
        if isBehind { writeAgain() }
        if !isBehind, (try? database.run("COMMIT")) != nil {
            uncommitted = []
            return true
        }
        if !database.isInTransaction { writeAgain() }
        return false
    }

    /// Writes all of `uncommitted` once more, each message to the place it had
    private func writeAgain() {
        if database.isInTransaction { try? database.run("ROLLBACK") }
        isBehind = false
        uncommitted.forEach { perform($0.sql, $0.values) }
    }

    private func write(_ sql: String, _ values: [Database.Value] = []) {
        uncommitted.append((sql, values))
        perform(sql, values)
    }

    private func perform(_ sql: String, _ values: [Database.Value]) {
        do {
            if !database.isInTransaction { try database.run("BEGIN") }
            try database.run(sql, values)
        } catch { isBehind = true }
    }

    /// Saves a message, a new one behind all others, and returns the place of a new one; nil when it could not be written
    @discardableResult
    func save(_ message: Message) -> Int64? {
        write(Self.insertion + " ON CONFLICT (id) DO UPDATE SET " + Self.changing, Self.values(message))
        return isBehind ? nil : database.lastRow
    }

    func remove(_ ids: some Sequence<Message.ID>) {
        for id in ids { write("DELETE FROM messages WHERE id = ?", [.text(id.uuidString)]) }
    }

    func removeAll(of peer: String) {
        write("DELETE FROM messages WHERE peer = ?", [.text(peer)])
        commit()
        try? database.run("PRAGMA incremental_vacuum")
    }

    func keep(_ receipt: KeptReceipt) { write(Self.receiptInsertion, Self.values(receipt)) }

    func drop(_ receipt: KeptReceipt) {
        write("DELETE FROM receipts WHERE session = ? AND file = ?", [.text(receipt.sessionId), .text(receipt.fileId)])
    }

    /// Takes over what an earlier version kept as JSON arrays, in their order; an entry that cannot be read is left out.
    /// The files go once all of it is on disk. False when it could not be written.
    private func takeOver(from folder: URL) -> Bool {
        let old = ["messages.json", "receipts.json"].map(folder.appendingPathComponent)
        guard old.contains(where: { FileManager.default.fileExists(atPath: $0.path) }) else { return true }
        do {
            try database.run("BEGIN")
            for message: Message in Storage.entries(old[0]) {
                try database.run(Self.insertion + " ON CONFLICT (id) DO NOTHING", Self.values(message))
            }
            for receipt: KeptReceipt in Storage.entries(old[1]) { try database.run(Self.receiptInsertion, Self.values(receipt)) }
            try database.run("COMMIT")
        } catch {
            if database.isInTransaction { try? database.run("ROLLBACK") }
            return false
        }
        if file != nil { old.forEach { try? FileManager.default.removeItem(at: $0) } }
        return true
    }

    // MARK: Reading

    subscript(id: Message.ID) -> Stored? { read("WHERE id = ?", [.text(id.uuidString)]).first }

    /// Those that a transfer goes on with, that wait, or that the user is asked about, in their order
    var unfinished: [Stored] { read("WHERE \(Self.unfinished) ORDER BY place") }

    /// The files of which bytes are kept, in their order
    var partial: [Message] { read("WHERE partial_path IS NOT NULL ORDER BY place").map(\.message) }

    func message(at place: Int64) -> Message? { read("WHERE place = ?", [.integer(place)]).first?.message }

    /// The last message of a conversation
    func last(of peer: String) -> Message? { read("WHERE peer = ? ORDER BY place DESC LIMIT 1", [.text(peer)]).first?.message }

    /// Where the messages of a conversation are, in their order
    func places(of peer: String) -> [Int64] {
        (try? database.rows("SELECT place FROM messages WHERE peer = ? ORDER BY place", [.text(peer)]) { $0.integer(0) }) ?? []
    }

    /// The place of the last message that arrived at a device
    func delivered(to peer: String) -> Int64? {
        try? database.rows(
            "SELECT place FROM messages WHERE direction = 'sent' AND status = 'done' AND peer = ? ORDER BY place DESC LIMIT 1", [.text(peer)]
        ) { $0.integer(0) }.first
    }

    /// The number of messages received from a device since a moment
    func received(from peer: String, since date: Date) -> Int {
        let count = try? database.rows(
            "SELECT count(*) FROM messages WHERE direction = 'received' AND peer = ? AND date > ?", [.text(peer), .init(date)]
        ) { $0.integer(0) }
        return Int(count?.first ?? 0)
    }

    /// Where the copies of the files sent to a device are
    func outgoing(to peer: String) -> [String] {
        (try? database.rows("SELECT path FROM messages WHERE peer = ? AND direction = 'sent' AND path IS NOT NULL", [.text(peer)]) { $0.text(0) }) ?? []
    }

    var receipts: [KeptReceipt] {
        (try? database.rows("SELECT session, file, token, size, ended_at FROM receipts ORDER BY session, file") { row in
            guard let session = row.text(0), let file = row.text(1), let token = row.text(2), let size = row.integer(3) else { return nil }
            return KeptReceipt(sessionId: session, fileId: file, token: token, size: size, endedAt: row.date(4))
        }) ?? []
    }

    /// The file received under a name; a name can be used again after its file is deleted, and the last one counts
    func arrival(named path: String) -> Arrival? {
        read("WHERE direction = 'received' AND path IS NOT NULL AND path = ? AND status = 'done' ORDER BY place DESC LIMIT 1", [.text(path)])
            .first.flatMap { stored in
                guard case .file(_, let size, _) = stored.message.content else { return nil }
                return Arrival(peer: stored.message.peer, size: size, date: stored.message.date)
            }
    }

    /// The messages as they are now, over a connection of its own that another thread can use. Nil when they are not on disk.
    func snapshot() -> Snapshot? {
        commit()
        return file.map(Snapshot.init)
    }

    var isOnDisk: Bool { file != nil }

    struct Snapshot: Sendable {
        fileprivate let file: URL

        /// Nil too when the app's connection does not share (`open(_:alone:)`)
        func open() -> MessageStore? {
            guard let database = try? Database(file.path, readOnly: true),
                  (try? database.run("SELECT 1 FROM messages LIMIT 1")) != nil else { return nil }
            return MessageStore(database, file)
        }
    }

    // MARK: Rows

    private static let fields = "place, id, peer, direction, date, status, problem, text, name, size, path, resume_key, sha256, partial_path, stopped_at, library_item"
    private static let insertion = "INSERT INTO messages (\(fields)) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    /// What can change of a message
    private static let changing = ["status", "problem", "name", "size", "path", "partial_path", "stopped_at"]
        .map { "\($0) = excluded.\($0)" }.joined(separator: ", ")

    private static let receiptInsertion = """
        INSERT INTO receipts VALUES (?, ?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET token = excluded.token, size = excluded.size, ended_at = excluded.ended_at
        """

    private static func values(_ receipt: KeptReceipt) -> [Database.Value] {
        [.text(receipt.sessionId), .text(receipt.fileId), .text(receipt.token), .integer(receipt.size), .init(receipt.endedAt)]
    }

    private func read(_ rest: String, _ values: [Database.Value] = []) -> [Stored] {
        (try? database.rows("SELECT \(Self.fields) FROM messages \(rest)", values, Self.stored)) ?? []
    }

    private static func values(_ message: Message) -> [Database.Value] {
        let status = message.status.stored
        var (text, name, size, path): (String?, String?, Database.Value, String?) = (nil, nil, .none, nil)
        switch message.content {
        case .text(let content): text = content
        case .file(let its, let bytes, let place): (name, size, path) = (its, .integer(bytes), place)
        }
        return [
            .text(message.id.uuidString), .text(message.peer), .text(message.direction.rawValue), .init(message.date),
            .text(status.name), .init(status.problem), .init(text), .init(name), size, .init(path), .init(message.resumeKey),
            .init(message.sha256), .init(message.partialPath), .init(message.stoppedAt), .init(message.libraryItem)
        ]
    }

    /// Nil for a row this version cannot read, such as one with a status of a later version
    private static func stored(_ row: Database.Row) -> Stored? {
        guard let place = row.integer(0), let id = row.text(1).flatMap(UUID.init(uuidString:)), let peer = row.text(2),
              let direction = row.text(3).flatMap(Message.Direction.init(rawValue:)), let date = row.date(4),
              let status = row.text(5).flatMap({ Message.Status(name: $0, problem: row.text(6)) }) else { return nil }
        let content: Message.Content
        if let text = row.text(7) {
            content = .text(text)
        } else if let name = row.text(8), let size = row.integer(9) {
            content = .file(name: name, size: size, path: row.text(10))
        } else { return nil }
        var message = Message(id: id, direction: direction, peer: peer, content: content, status: status, date: date)
        (message.resumeKey, message.sha256, message.partialPath) = (row.text(11), row.text(12), row.text(13))
        (message.stoppedAt, message.libraryItem) = (row.date(14), row.text(15))
        return Stored(place: place, message: message)
    }
}

private extension Message.Status {
    /// As the columns `status` and `problem` hold it
    var stored: (name: String, problem: String?) {
        switch self {
        case .transferring: ("transferring", nil)
        case .waiting: ("waiting", nil)
        case .awaitingAnswer: ("awaitingAnswer", nil)
        case .done: ("done", nil)
        case .declined: ("declined", nil)
        case .expired: ("expired", nil)
        case .failed(let failure): ("failed", failure.rawValue)
        case .receiveFailed(let problem): ("receiveFailed", problem.rawValue)
        }
    }

    init?(name: String, problem: String?) {
        switch name {
        case "transferring": self = .transferring
        case "waiting": self = .waiting
        case "awaitingAnswer": self = .awaitingAnswer
        case "done": self = .done
        case "declined": self = .declined
        case "expired": self = .expired
        case "failed":
            guard let failure = problem.flatMap(SendFailure.init(rawValue:)) else { return nil }
            self = .failed(failure)
        case "receiveFailed":
            guard let problem = problem.flatMap(Message.ReceiveProblem.init(rawValue:)) else { return nil }
            self = .receiveFailed(problem)
        default: return nil
        }
    }
}
