import Foundation

struct Message: Identifiable, Codable, Equatable, Sendable {
    enum Direction: String, Codable, Sendable { case sent, received }
    enum Content: Codable, Equatable, Sendable {
        case text(String)
        /// `path` is relative to the folder it lives in, as the app's container moves with every update
        case file(name: String, size: Int64, path: String?)
    }
    enum Status: Codable, Equatable, Sendable {
        case transferring
        /// A file whose transfer stopped and waits for its connection (transfer-chat::REQ-012/AC-01)
        case waiting
        /// A received file that waits for the user's answer
        case awaitingAnswer
        case done
        case declined
        case expired
        case failed(SendFailure)
        case receiveFailed(ReceiveProblem)
    }
    enum ReceiveProblem: String, Codable, Sendable { case storage, checksum, interrupted, cancelled }

    var id = UUID()
    var direction: Direction
    var peer: String
    var content: Content
    var status: Status
    var date = Date()
    /// A file's key for resuming (ADR-0028): a sent file's own, or the one a received file came with
    var resumeKey: String?
    /// A received file: the SHA-256 its sender stated
    var sha256: String?
    /// A received file that stopped: its kept bytes, by name in the app's own data (transfer-chat::REQ-013/AC-01)
    var partialPath: String?
    /// When the file's transfer stopped; its 24 hours count from here (transfer-chat::REQ-012/AC-05)
    var stoppedAt: Date?
    /// A sent photo or video: the local identifier of the library item it is taken from (ios-client::REQ-002/AC-08)
    var libraryItem: String?

    var fileURL: URL? {
        guard case .file(_, _, let path?) = content else { return nil }
        let folder = direction == .sent ? AppFolders.outgoing : AppFolders.received
        let url = folder.appendingPathComponent(path)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    /// What it has in common with a resend of it
    var sameFile: SameFile? {
        guard case .file(_, let size, _) = content else { return nil }
        return SameFile(resumeKey: resumeKey, size: size, sha256: sha256)
    }

    var isUnfinished: Bool { status == .transferring || status == .waiting || status == .awaitingAnswer }

    /// Only a waiting file can be cancelled, on both sides (transfer-chat::REQ-012/AC-06)
    var canBeCancelled: Bool { status == .waiting }
}

/// Messages in the order they came, each found by its id at once: a request can have thousands
struct MessageList {
    private(set) var all: [Message]
    private var places: [Message.ID: Int] = [:]

    init(_ messages: [Message] = []) {
        all = messages
        index()
    }

    subscript(id: Message.ID) -> Message? { places[id].map { all[$0] } }

    mutating func append(_ message: Message) {
        places[message.id] = all.count
        all.append(message)
    }

    mutating func update(_ id: Message.ID, _ change: (inout Message) -> Void) {
        if let place = places[id] { change(&all[place]) }
    }

    mutating func remove(where isGone: (Message) -> Bool) {
        all.removeAll(where: isGone)
        index()
    }

    private mutating func index() {
        places = Dictionary(all.indices.map { (all[$0].id, $0) }, uniquingKeysWith: { $1 })
    }
}

/// A file the user cancelled while it waited, kept until the other side knows of it (transfer-chat::REQ-012/AC-06):
/// a sent file's until its receiver has been told, a received file's to answer its sender, either at most for the 24
/// hours from the file's stop (transfer-chat::REQ-012/AC-05). It outlives a restart of the app.
struct KeptCancel: Codable, Equatable, Sendable {
    enum Direction: String, Codable, Sendable { case sent, received }
    let direction: Direction
    /// The other device's fingerprint
    let peer: String
    let sessionId: String
    let fileId: String
    let token: String
    let stoppedAt: Date

    var key: String { uploadKey(sessionId, fileId) }

    func isOver(at now: Date) -> Bool { LocalSend.waitIsOver(since: stoppedAt, at: now) }
}

/// The one key of a file of a transfer, for the cancels and the receipts alike
func uploadKey(_ sessionId: String, _ fileId: String) -> String { "\(sessionId)\n\(fileId)" }

/// A file that arrived whole from a sender that resumes, kept so that its sender, should the answer to its upload be
/// lost, learns that it arrived (transfer-chat::REQ-012/AC-08). It outlives a restart of the app, in `receipts.json`.
struct KeptReceipt: Codable, Hashable, Sendable {
    let sessionId: String
    let fileId: String
    let token: String
    /// Answered as `Upload-Offset`
    let size: Int64
    /// When its transfer stopped or ended, from which its 24 hours count; nil while the transfer goes on
    var endedAt: Date?

    var key: String { uploadKey(sessionId, fileId) }

    /// The receipts kept at a start: one whose transfer had not ended counts its 24 hours from `now`, and one whose 24
    /// hours are over goes (transfer-chat::REQ-012/AC-08)
    static func restored(_ stored: [KeptReceipt], at now: Date) -> [KeptReceipt] {
        stored.compactMap { stored in
            let endedAt = stored.endedAt ?? now
            guard !LocalSend.waitIsOver(since: endedAt, at: now) else { return nil }
            var receipt = stored
            receipt.endedAt = endedAt
            return receipt
        }
    }
}

enum AppFolders {
    /// Received files: the app's own folder in the Files app
    static let received = URL.documentsDirectory
    static let outgoing = make("Outgoing")
    static let incoming = make("Incoming")
    static let support = make(nil)

    private static func make(_ name: String?) -> URL {
        let base = URL.applicationSupportDirectory
        let url = name.map { base.appendingPathComponent($0, isDirectory: true) } ?? base
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }
}

struct Device: Identifiable, Codable, Equatable, Sendable {
    var fingerprint: String
    var name: String
    var model: String?
    var type: String?
    /// Where it last answered or called from
    var address: String
    var port: Int
    /// What the user typed, when the device was added by hand
    var typedHost: String?
    var lastSeen: Date?
    var readUntil: Date?
    /// The number of the colour it is shown in, given once and kept
    var hue: Int?
    var isOnline = false
    /// Its last device info stated `textsAlongsideFiles` (transfer-chat::REQ-016/AC-05); not saved, so after a restart
    /// texts wait for an answer until the device is heard again
    var takesTextsAlongsideFiles = false

    var id: String { fingerprint }

    /// The user added it, or has had its conversation open: it is never dropped from the list (ios-client::REQ-001/AC-09)
    var isUsed: Bool { typedHost != nil || readUntil != nil }

    private enum CodingKeys: String, CodingKey {
        case fingerprint, name, model, type, address, port, typedHost, lastSeen, readUntil, hue
    }

    /// The devices a full list can drop for a new one, in this order (ios-client::REQ-001/AC-09): those there was never a
    /// message with, then those whose messages the user never opened, each from the one heard from longest ago. One the
    /// user used, or with which a transfer goes on or waits, is not among them.
    static func droppable(among devices: [Device], messages: [Message]) -> [Device] {
        /// Whether something of its messages is unfinished, by device; nil without a message
        var unfinished: [String: Bool] = [:]
        for message in messages where unfinished[message.peer] != true { unfinished[message.peer] = message.isUnfinished }
        return devices.filter { !$0.isUsed && unfinished[$0.fingerprint] != true }.sorted { one, other in
            let isSilent = (unfinished[one.fingerprint] == nil, unfinished[other.fingerprint] == nil)
            if isSilent.0 != isSilent.1 { return isSilent.0 }
            return (one.lastSeen ?? .distantPast) < (other.lastSeen ?? .distantPast)
        }
    }

    /// Every place worth trying, best first. The certificate check keeps a stranger at a recycled address out.
    var hosts: [String] {
        var result = [address]
        if let typedHost { result.append(contentsOf: HostInput.candidates(typedHost)) }
        if let named = HostInput.hostName(inDeviceName: name) { result.append(contentsOf: HostInput.candidates(named)) }
        var seen = Set<String>()
        return result.filter { seen.insert($0.lowercased()).inserted }
    }
}

/// The address a user types to add a device: an IP address or a computer name, with an optional port.
struct HostInput: Equatable {
    let host: String
    let port: Int

    init?(_ text: String) {
        var rest = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // Chinese keyboards produce these in place of the dot and colon
        rest = rest.replacingOccurrences(of: "。", with: ".").replacingOccurrences(of: "：", with: ":")
        if let scheme = rest.range(of: "://") { rest = String(rest[scheme.upperBound...]) }
        rest = String(rest.prefix { $0 != "/" })
        let parts = rest.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        guard parts.count <= 2, Self.isHost(parts[0]) else { return nil }
        if parts.count == 2 {
            guard let port = Int(parts[1]), (1...65_535).contains(port) else { return nil }
            self.port = port
        } else {
            port = LocalSend.defaultPort
        }
        host = parts[0]
    }

    static func isHost(_ text: String) -> Bool {
        !text.isEmpty && text.count <= 253
            && text.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || "-._".unicodeScalars.contains($0) }
    }

    /// A bare computer name is looked up over mDNS first, then as it is.
    static func candidates(_ host: String) -> [String] {
        host.contains(".") ? [host] : ["\(host).local", host]
    }

    /// The host name inside the desktop's default device name, "<user>'s <host>".
    static func hostName(inDeviceName name: String) -> String? {
        guard let mark = name.range(of: "'s ", options: .backwards) else { return nil }
        let host = String(name[mark.upperBound...])
        return isHost(host) ? host : nil
    }
}

/// Devices and messages as JSON files. What cannot be read is skipped, so one bad entry does not lose the rest.
struct Storage {
    private let devicesURL: URL
    private let messagesURL: URL
    private let cancelsURL: URL
    private let receiptsURL: URL

    init(folder: URL = AppFolders.support) {
        devicesURL = folder.appendingPathComponent("devices.json")
        messagesURL = folder.appendingPathComponent("messages.json")
        cancelsURL = folder.appendingPathComponent("cancels.json")
        receiptsURL = folder.appendingPathComponent("receipts.json")
    }

    private struct Lenient<T: Decodable>: Decodable {
        let value: T?
        init(from decoder: Decoder) throws { value = try? T(from: decoder) }
    }

    private func load<T: Decodable>(_ url: URL) -> [T] {
        guard let data = try? Data(contentsOf: url) else { return [] }
        return (try? JSONDecoder().decode([Lenient<T>].self, from: data))?.compactMap(\.value) ?? []
    }

    /// An earlier version kept any port a device stated
    func loadDevices() -> [Device] {
        load(devicesURL).map { (device: Device) in
            var device = device
            if !LocalSend.isPort(device.port) { device.port = LocalSend.defaultPort }
            return device
        }
    }
    func loadMessages() -> [Message] { load(messagesURL) }
    func loadCancels() -> [KeptCancel] { load(cancelsURL) }
    func loadReceipts() -> [KeptReceipt] { load(receiptsURL) }

    func save(devices: [Device]) { try? JSONEncoder().encode(devices).write(to: devicesURL, options: .atomic) }
    func save(messages: [Message]) { try? JSONEncoder().encode(messages).write(to: messagesURL, options: .atomic) }
    func save(cancels: [KeptCancel]) { try? JSONEncoder().encode(cancels).write(to: cancelsURL, options: .atomic) }
    func save(receipts: [KeptReceipt]) { try? JSONEncoder().encode(receipts).write(to: receiptsURL, options: .atomic) }
}
