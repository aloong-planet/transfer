import Foundation
import SQLite3

/// The messages and the kept receipts, in an SQLite database (ios-client, Implementation Decisions; ADR-0031). What is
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

    /// Where the messages are
    private enum Home {
        /// In the file, which other connections can read too
        case shared
        /// In the file, for one connection: a full disk had no room for the file that connections share
        case alone
        /// In memory, for this run only: the file cannot be opened, or has no room for what an earlier version kept
        case memory
    }

    /// Where the database is, for the store that writes it
    private let folder: URL?
    private var database: Database
    private var home: Home
    /// Goes up when the messages come from another database, in which they can have other places
    private(set) var generation = 0
    /// What was written since the last commit: SQLite can take all of it back when it finds no room
    private var uncommitted: [(sql: String, values: [Database.Value])] = []
    /// Whether some of `uncommitted` is not in the database
    private(set) var isBehind = false
    /// The database is damaged: the next commit puts a new one in its place
    private(set) var isDamaged = false
    /// Called when a read finds the database damaged
    var onDamage: (() -> Void)?
    private let retriesAfter: Duration
    private var nextTry = ContinuousClock.now

    private init(_ database: Database, _ home: Home, _ folder: URL? = nil, retriesAfter: Duration = .zero) {
        (self.database, self.home, self.folder, self.retriesAfter) = (database, home, folder, retriesAfter)
    }

    // MARK: Opening

    /// The messages kept in `folder`, those included that an earlier version kept there as JSON. While they cannot be
    /// kept there, commits fail, and try again at most every `retriesAfter`.
    static func open(in folder: URL, retriesAfter: Duration = .seconds(5)) -> MessageStore {
        let store: MessageStore
        if let (database, home) = opened(in: folder) {
            store = MessageStore(database, home, folder, retriesAfter: retriesAfter)
        } else {
            store = MessageStore(empty(), .memory, folder, retriesAfter: retriesAfter)
            try? takeOver(from: folder, into: store.database, letsGo: false)
        }
        // What a start reads. Damage to it is repaired before.
        _ = (store.unfinished, store.partial, store.receipts)
        if store.isDamaged { store.commit() }
        return store
    }

    static func inMemory() -> MessageStore { MessageStore(empty(), .memory) }

    private static func empty() -> Database {
        let database = try! Database(":memory:")
        try! setUp(database)
        return database
    }

    /// No message has this place or a greater one
    static let unused: Int64 = 1 << 60

    /// The one that takes the place of a damaged database has the next number: nothing is moved, for which a full disk can
    /// have no room, and which the app closing can cut short
    private static func file(_ number: Int, in folder: URL) -> URL {
        folder.appendingPathComponent(number == 1 ? "messages.sqlite" : "messages-\(number).sqlite")
    }

    /// The numbers of the databases in a folder, the one in use first, which there may not be yet
    private static func numbers(in folder: URL) throws -> [Int] {
        let later = try FileManager.default.contentsOfDirectory(atPath: folder.path)
            .compactMap { $0.wholeMatch(of: #/messages-([0-9]+)\.sqlite/#).flatMap { Int($0.1) } }
        return (later + [1]).sorted(by: >)
    }

    /// The database in a folder, with what an earlier version kept there. Nil when it cannot be opened, or has no room for
    /// that. One so damaged that it does not open is replaced.
    private static func opened(in folder: URL) -> (Database, Home)? {
        func open() throws -> (Database, Home) {
            let numbers = try numbers(in: folder), opened = try Self.open(file(numbers[0], in: folder))
            try takeOver(from: folder, into: opened.0, letsGo: true)
            // Of the damaged ones the last stays
            numbers.dropFirst(2).forEach { discard(file($0, in: folder)) }
            return opened
        }
        var opened: (Database, Home)?
        do { opened = try open() } catch {
            guard (error as? Database.Failure)?.isDamage == true, replace(in: folder) else { return nil }
            opened = try? open()
        }
        guard let (database, home) = opened else { return nil }
        // From here on a commit does not wait. The app closing loses nothing committed; the phone losing
        // power can lose the last commits, and leaves the database whole.
        try? database.run("PRAGMA synchronous = NORMAL")
        try? database.run("PRAGMA fullfsync = OFF")
        // What a full disk has no room for stays in memory, where the next commit finds it
        try? database.run("PRAGMA cache_spill = OFF")
        return (database, home)
    }

    /// Deletes a database, its own file last: without the others it is still found
    private static func discard(_ file: URL) {
        for end in ["-journal", "-wal", "-shm", ""] { unlink(file.path + end) }
    }

    private static func open(_ file: URL) throws -> (Database, Home) {
        do { return (try open(file, alone: false), .shared) } catch let failure as Database.Failure where !failure.isDamage {
            // One connection alone does without the file that connections share, for which a full disk has no room, and
            // shows what there is
            return (try open(file, alone: true), .alone)
        }
    }

    private static func open(_ file: URL, alone: Bool) throws -> Database {
        let database = try Database(file.path)
        if alone { try database.run("PRAGMA locking_mode = EXCLUSIVE") }
        try waitForTheDisk(database)
        // Set before the first table: a removed conversation gives its space back. Setting it writes, for which a full disk
        // has no room.
        let vacuum = try database.rows("PRAGMA auto_vacuum") { $0.integer(0) }
        if vacuum != [2] { try database.run("PRAGMA auto_vacuum = INCREMENTAL") }
        try database.run("PRAGMA journal_mode = WAL")
        try setUp(database)
        return database
    }

    /// What is committed then outlives the phone losing power
    private static func waitForTheDisk(_ database: Database) throws {
        // Not the default of the system's SQLite for a write-ahead log
        try database.run("PRAGMA synchronous = FULL")
        try database.run("PRAGMA fullfsync = ON")
    }

    /// Opens the database anew: when the messages are in memory only, when it is damaged, and when no other connection can
    /// read it. False when that changed nothing for the better.
    private func reopen() -> Bool {
        guard let folder, ContinuousClock.now >= nextTry else { return false }
        // From its end: a try can take a while
        defer { nextTry = .now + retriesAfter }
        if isDamaged {
            if database.isInTransaction { try? database.run("ROLLBACK") }
            guard Self.replace(in: folder, database) else {
                writeAgain()
                return false
            }
        }
        // It locks out every other connection
        if home == .alone { database = Self.empty() }
        if let (database, home) = Self.opened(in: folder) {
            change(to: database, home)
            return true
        }
        if home != .memory { change(to: Self.empty(), .memory) }
        return false
    }

    private func change(to database: Database, _ home: Home) {
        if isDamaged || [home, self.home].contains(.memory) { generation += 1 }
        (self.database, self.home, isDamaged) = (database, home, false)
        writeAgain()
    }

    /// Puts a new database in the place of the damaged one in use, with every row that can still be read. False when that
    /// cannot be done, as on a full disk: then the damaged one is in use as before.
    private static func replace(in folder: URL, _ damaged: Database? = nil) -> Bool {
        let new = folder.appendingPathComponent("messages.new")
        // Also one that the app was closed over
        discard(new)
        defer { discard(new) }
        do {
            let number = try numbers(in: folder)[0]
            try fill(new, from: damaged ?? Database(file(number, in: folder).path))
            // In use from here on
            return renamex_np(new.path, file(number + 1, in: folder).path, UInt32(RENAME_EXCL)) == 0
        } catch { return false }
    }

    private static func fill(_ file: URL, from damaged: Database) throws {
        let new = try Database(file.path)
        try new.run("PRAGMA auto_vacuum = INCREMENTAL")
        try waitForTheDisk(new)
        try setUp(new)
        try new.run("BEGIN")
        try copy(from: damaged, to: new)
        try new.run("COMMIT")
        // Now, as there may be no room for it when it is opened
        try new.run("PRAGMA journal_mode = WAL")
    }

    /// Copies the rows of a damaged database that can be read, each message to the place it has. Throws when the new one
    /// cannot take them.
    private static func copy(from damaged: Database, to new: Database) throws {
        /// Copies rows for as long as they can be read and `goesOn` with them. False when that was not to the end.
        func rows(
            of table: String, _ columns: String, _ rest: String = "", _ places: [Int64] = [], while goesOn: (Database.Row) -> Bool = { _ in true }
        ) throws -> Bool {
            // Not by an index, which can be damaged itself
            let selection = "SELECT \(columns) FROM \(table) NOT INDEXED \(rest)"
            // One with something missing is left out
            let insertion = "INSERT OR IGNORE INTO \(table) (\(columns)) VALUES (\(columns.split(separator: ",").map { _ in "?" }.joined(separator: ", ")))"
            var (isAll, failure): (Bool, Error?) = (true, nil)
            let isRead: Void? = try? damaged.run(selection, places.map(Database.Value.integer)) { row in
                guard goesOn(row) else {
                    isAll = false
                    return false
                }
                do { try new.run(insertion, row.values) } catch { failure = error }
                return failure == nil
            }
            if let failure { throw failure }
            return isAll && isRead != nil
        }
        func place(_ sql: String, _ values: Int64...) -> Int64? {
            (try? damaged.first(sql, values.map(Database.Value.integer)) { $0.integer(0) }) ?? nil
        }

        let greatest = min(unused - 1, max(
            place("SELECT seq FROM sqlite_sequence WHERE name = 'messages'") ?? 0,
            place("SELECT place FROM messages NOT INDEXED ORDER BY place DESC LIMIT 1") ?? 0
        ))
        // A damaged page can be an older one, whose rows are not in order with the others. Only a greater place leads on,
        // so that this comes to an end whatever is in the file.
        var (done, misses): (Int64, Int) = (0, 0)
        while true {
            let isAll = try rows(of: "messages", fields, "WHERE place > ? ORDER BY place", [done]) { row in
                guard let place = row.integer(0), place > done, place < unused else { return false }
                done = place
                return true
            }
            if isAll { break }
            // Over what cannot be read to a row that can, and back from there. Place by place, which takes some microseconds
            // for each, until that has been very many.
            var (next, probe, step): (Int64?, Int64, Int64) = (nil, done, 1)
            while next == nil, probe < greatest {
                probe = min(probe + step, greatest)
                next = place("SELECT place FROM messages NOT INDEXED WHERE place >= ? ORDER BY place LIMIT 1", probe).flatMap { $0 >= probe ? $0 : nil }
                misses += 1
                if misses > 10_000 { step *= 2 }
            }
            var last = next.map { $0 + 1 } ?? unused
            _ = try rows(of: "messages", fields, "WHERE place > ? AND place < ? ORDER BY place DESC", [done, last]) { row in
                guard let place = row.integer(0), place > done, place < last else { return false }
                last = place
                return true
            }
            guard let next else { break }
            done = next
        }
        _ = try rows(of: "receipts", "session, file, token, size, ended_at")
    }

    private static func setUp(_ database: Database) throws {
        for statement in schema { try database.run(statement) }
    }

    private static let unfinished = "status IN ('transferring', 'waiting', 'awaitingAnswer')"

    /// Creates what is not there yet. A column added here later has to be added to the tables there are, too, which these
    /// statements leave as they are, and before a repair copies from them.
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
    /// the same, and goes with the next commit. False too while nothing at all can be kept.
    @discardableResult
    func commit() -> Bool {
        if isDamaged || home == .memory && folder != nil, !reopen() { return false }
        guard put() else { return false }
        // There may be room by now for what connections share
        if home == .alone { _ = reopen() }
        return true
    }

    private func put() -> Bool {
        guard !uncommitted.isEmpty else { return true }
        if isBehind { writeAgain() }
        if !isBehind, attempt({ try $0.run("COMMIT") }) != nil {
            uncommitted = []
            return true
        }
        if !database.isInTransaction { writeAgain() }
        return false
    }

    /// Writes all of `uncommitted` once more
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
        let isWritten: Void? = attempt { database in
            if !database.isInTransaction { try database.run("BEGIN") }
            try database.run(sql, values)
        }
        if isWritten == nil { isBehind = true }
    }

    /// What `work` gives; nil when it fails
    private func attempt<T>(_ work: (Database) throws -> T) -> T? {
        do { return try work(database) } catch {
            if (error as? Database.Failure)?.isDamage == true { foundDamage() }
            // SQLite can take back what was written when it fails to read, too
            if !uncommitted.isEmpty, !database.isInTransaction { isBehind = true }
            return nil
        }
    }

    private func foundDamage() {
        guard home != .memory, !isDamaged else { return }
        isDamaged = true
        onDamage?()
    }

    /// The reader of a snapshot found the database damaged
    func foundDamage(in snapshot: Snapshot) {
        // Not one that has been replaced since
        if snapshot.file == self.snapshot()?.file { foundDamage() }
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

    /// Removes a conversation. Its space goes back to the disk with `giveBackSpace()`.
    func removeAll(of peer: String) {
        commit()
        // To the disk as it goes: a long conversation is too much for memory
        try? database.run("PRAGMA cache_spill = ON")
        write("DELETE FROM messages WHERE peer = ?", [.text(peer)])
        commit()
        try? database.run("PRAGMA cache_spill = OFF")
        // In memory after all when the disk has no room for it
        if isBehind { writeAgain() }
    }

    /// Gives a part of the space that what was removed left behind back to the disk. False when there is no more.
    func giveBackSpace() -> Bool {
        func free() -> Int64 { attempt { try $0.first("PRAGMA freelist_count") { $0.integer(0) } ?? 0 } ?? 0 }
        let before = free()
        guard before > 0, attempt({ try $0.run("PRAGMA incremental_vacuum(1000)") }) != nil else { return false }
        return (1..<before).contains(free())
    }

    func keep(_ receipt: KeptReceipt) { write(Self.receiptInsertion, Self.values(receipt)) }

    func drop(_ receipt: KeptReceipt) {
        write("DELETE FROM receipts WHERE session = ? AND file = ?", [.text(receipt.sessionId), .text(receipt.fileId)])
    }

    /// Takes over what an earlier version kept as JSON arrays, in their order; an entry that cannot be read is left out.
    /// `letsGo`: the files go once all of it is on disk, and one that cannot be read at all is set aside.
    private static func takeOver(from folder: URL, into database: Database, letsGo: Bool) throws {
        let old = ["messages.json", "receipts.json"].map(folder.appendingPathComponent)
        guard old.contains(where: { FileManager.default.fileExists(atPath: $0.path) }) else { return }
        let messages: [Message]? = Storage.entries(old[0]), receipts: [KeptReceipt]? = Storage.entries(old[1])
        do {
            try database.run("BEGIN")
            for message in messages ?? [] { try database.run(insertion + " ON CONFLICT (id) DO NOTHING", values(message)) }
            for receipt in receipts ?? [] { try database.run(receiptInsertion, values(receipt)) }
            try database.run("COMMIT")
        } catch {
            if database.isInTransaction { try? database.run("ROLLBACK") }
            throw error
        }
        guard letsGo else { return }
        for (file, isRead) in zip(old, [messages != nil, receipts != nil]) {
            if isRead { try? FileManager.default.removeItem(at: file) } else { rename(file.path, file.path + ".damaged") }
        }
    }

    // MARK: Reading

    subscript(id: Message.ID) -> Stored? { first("WHERE id = ?", [.text(id.uuidString)]) }

    /// Those that a transfer goes on with, that wait, or that the user is asked about, in their order
    var unfinished: [Stored] { read("WHERE \(Self.unfinished) ORDER BY place") }

    /// The files of which bytes are kept, in their order
    var partial: [Message] { read("WHERE partial_path IS NOT NULL ORDER BY place").map(\.message) }

    /// The names of the kept bytes; nil when not all of them are known
    var partialPaths: Set<String>? {
        guard home != .memory else { return nil }
        return attempt { try $0.rows("SELECT partial_path FROM messages WHERE partial_path IS NOT NULL") { $0.text(0) } }.map(Set.init)
    }

    func message(at place: Int64) -> Message? { first("WHERE place = ?", [.integer(place)])?.message }

    /// The last message of a conversation that this version can read
    func last(of peer: String) -> Message? { first("WHERE peer = ? ORDER BY place DESC", [.text(peer)])?.message }

    /// Whether there is no message of a conversation, not even one that cannot be read
    func isEmpty(_ peer: String) -> Bool {
        attempt { try $0.first("SELECT 1 FROM messages WHERE peer = ? LIMIT 1", [.text(peer)]) { $0.integer(0) } == nil } ?? false
    }

    /// Where the messages of a conversation are, in their order
    func places(of peer: String) -> [Int64] {
        attempt { try $0.rows("SELECT place FROM messages WHERE peer = ? ORDER BY place", [.text(peer)]) { $0.integer(0) } } ?? []
    }

    /// The place of the last message that arrived at a device
    func delivered(to peer: String) -> Int64? {
        attempt { database in
            try database.first(
                "SELECT place FROM messages WHERE direction = 'sent' AND status = 'done' AND peer = ? ORDER BY place DESC LIMIT 1", [.text(peer)]
            ) { $0.integer(0) }
        } ?? nil
    }

    /// The number of messages received from a device since a moment
    func received(from peer: String, since date: Date) -> Int {
        let count = attempt { database in
            try database.first(
                "SELECT count(*) FROM messages WHERE direction = 'received' AND peer = ? AND date > ?", [.text(peer), .init(date)]
            ) { $0.integer(0) }
        }
        return Int((count ?? nil) ?? 0)
    }

    /// Where the copies of the files sent to a device are
    func outgoing(to peer: String) -> [String] {
        attempt { database in
            try database.rows("SELECT path FROM messages WHERE peer = ? AND direction = 'sent' AND path IS NOT NULL", [.text(peer)]) { $0.text(0) }
        } ?? []
    }

    var receipts: [KeptReceipt] {
        attempt { database in
            try database.rows("SELECT session, file, token, size, ended_at FROM receipts ORDER BY session, file") { row in
                guard let session = row.text(0), let file = row.text(1), let token = row.text(2), let size = row.integer(3) else { return nil }
                return KeptReceipt(sessionId: session, fileId: file, token: token, size: size, endedAt: row.date(4))
            }
        } ?? []
    }

    /// The file received under a name; a name can be used again after its file is deleted, and the last one counts
    func arrival(named path: String) -> Arrival? {
        first("WHERE direction = 'received' AND path IS NOT NULL AND path = ? AND status = 'done' ORDER BY place DESC LIMIT 1", [.text(path)])
            .flatMap { stored in
                guard case .file(_, let size, _) = stored.message.content else { return nil }
                return Arrival(peer: stored.message.peer, size: size, date: stored.message.date)
            }
    }

    /// The messages as they were at the last commit, over a connection of its own that another thread can use. Nil when
    /// there cannot be another connection.
    func snapshot() -> Snapshot? {
        guard home == .shared, let folder, let number = try? Self.numbers(in: folder)[0] else { return nil }
        return Snapshot(file: Self.file(number, in: folder))
    }

    struct Snapshot: Sendable {
        fileprivate let file: URL

        func open() -> MessageStore? {
            guard let database = try? Database(file.path, readOnly: true),
                  (try? database.run("SELECT 1 FROM messages LIMIT 1")) != nil else { return nil }
            return MessageStore(database, .shared)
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
        attempt { try $0.rows("SELECT \(Self.fields) FROM messages \(rest)", values, Self.stored) } ?? []
    }

    private func first(_ rest: String, _ values: [Database.Value]) -> Stored? {
        attempt { try $0.first("SELECT \(Self.fields) FROM messages \(rest)", values, Self.stored) } ?? nil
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
