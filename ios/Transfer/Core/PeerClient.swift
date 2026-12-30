import CryptoKit
import Foundation

struct PeerAddress: Hashable, Sendable {
    var host: String
    var port: Int
}

enum SendFailure: String, Codable, Error {
    case offline, timeout, refused, certificate, busy, rejected, protocolMismatch, pinRequired, rateLimited, peerError
    case fileMissing, localNetworkDenied, noWiFi, network
    /// The file's transfer stopped and could not go on (transfer-chat::REQ-012/AC-05, transfer-chat::REQ-012/AC-07)
    case interrupted
    /// The receiver cancelled the waiting file (transfer-chat::REQ-012/AC-06)
    case cancelled
    /// A picked item's download from iCloud failed, after the library stated it is not on the phone, and one that could
    /// not be taken from the library otherwise (ios-client::REQ-002/AC-13)
    case iCloudDownload, unreadable
}

struct OutgoingFile: Sendable {
    let id: String
    let url: URL
    /// Made for the file when it is first sent, carried by a resend of it (ADR-0028)
    var resumeKey = UUID().uuidString.lowercased()
}

/// How one file of a send to a receiver that resumes ended
enum FileOutcome: Equatable, Sendable {
    case done
    /// Its connection broke: it waits for the receiver (transfer-chat::REQ-012/AC-01)
    case waiting
    case failed(SendFailure)
}

/// How a send of files ended
enum FilesResult: Equatable, Sendable {
    /// Every accepted file is with the receiver
    case done
    /// Not every accepted file arrived: file id -> its token and how it ended, waiting only with a receiver that
    /// resumes (transfer-chat::REQ-018/AC-02)
    case stopped(session: String, files: [String: StoppedFile])

    struct StoppedFile: Equatable, Sendable {
        let token: String
        let outcome: FileOutcome
    }
}

/// What a receiver answers when asked how many bytes it holds for a file (HEAD upload, ADR-0028)
enum HeldAnswer: Equatable, Sendable {
    case held(Int64)
    /// 409 busy, 410 cancelled, 404 gone, 403 refused, or another status
    case status(Int)
    /// The receiver could not be reached
    case unreachable

    /// What a waiting sent file does next on this answer
    enum Step: Equatable, Sendable {
        case sendRest(from: Int64)
        case fail(SendFailure)
        case waitForNextRound
    }

    var step: Step {
        switch self {
        case .held(let bytes): .sendRest(from: bytes)
        // The receiver cancelled it (transfer-chat::REQ-012/AC-06)
        case .status(410): .fail(.cancelled)
        // The receiver no longer knows it (transfer-chat::REQ-012/AC-07)
        case .status(404): .fail(.interrupted)
        // Busy, refused or out of reach: asked again on the next round
        default: .waitForNextRound
        }
    }
}

/// What a receiver answers a sender's cancel of a waiting file (DELETE upload, transfer-chat::REQ-012/AC-06)
enum CancelAnswer: Equatable, Sendable {
    case status(Int)
    /// The receiver could not be reached
    case unreachable

    /// The receiver knows of the cancel: it took it (204), or no longer knows the file (404). Otherwise it is told
    /// again on a later round.
    var isTold: Bool {
        if case .status(let status) = self { status == 204 || status == 404 } else { false }
    }
}

/// The connections to a peer for one piece of work, such as a send of files. A request goes out on one an earlier request
/// is done with, or on a new one.
final class PeerLink: @unchecked Sendable {
    private let address: PeerAddress
    private let fingerprint: String?
    private var free: [HTTPConnection] = []
    private var busy: [ObjectIdentifier: HTTPConnection] = [:]
    /// The requests in a row that ended because their connection broke
    private var broken = 0
    /// Why no more requests are made
    private var failure: SendFailure?
    private let lock = NSLock()
    private let isOnLAN: @Sendable () -> Bool

    fileprivate init(to address: PeerAddress, expecting fingerprint: String?, isOnLAN: @escaping @Sendable () -> Bool) {
        self.address = address
        self.fingerprint = fingerprint
        self.isOnLAN = isOnLAN
    }

    /// Throws a SendFailure. After as many broken connections in a row as files go at a time, the requests that have not
    /// begun fail like them, without a try of their own (transfer-chat::REQ-018/AC-05).
    fileprivate func run(_ request: (HTTPConnection) async throws -> HTTPAnswer) async throws -> HTTPAnswer {
        let connection = try lock.withLock {
            if let failure { throw failure }
            let connection = resting() ?? HTTPConnection(to: address, expecting: fingerprint)
            busy[ObjectIdentifier(connection)] = connection
            return connection
        }
        defer {
            lock.withLock {
                busy[ObjectIdentifier(connection)] = nil
                if connection.isFree, failure == nil { free.append(connection) } else { connection.close() }
            }
        }
        do {
            let answer = try await request(connection)
            lock.withLock { broken = 0 }
            return answer
        } catch {
            var failure = error as? SendFailure ?? .network
            switch failure {
            case .fileMissing, .certificate: throw failure
            // What a connection that failed without Wi-Fi is blamed on. Looked at only after the failure: a computer can
            // still be reachable through a VPN.
            case .timeout, .refused, .offline, .network: if !isOnLAN() { failure = .noWiFi }
            default: break
            }
            lock.withLock {
                broken += 1
                if broken >= PeerClient.filesAtATime { self.failure = self.failure ?? failure }
            }
            throw failure
        }
    }

    /// One an earlier request is done with, and the peer has not closed since
    private func resting() -> HTTPConnection? {
        while let connection = free.popLast() {
            if connection.isFree { return connection }
            connection.close()
        }
        return nil
    }

    /// Ends the requests under way, and makes no more
    fileprivate func end(_ cause: SendFailure) {
        let open = lock.withLock {
            failure = failure ?? cause
            defer { free = [] }
            return free + busy.values
        }
        open.forEach { $0.end(cause) }
    }
}

/// Requests to peers. Every request checks the peer's certificate against its fingerprint (ADR-0004); only the first
/// contact with an address the user typed has none to check, and it reports the certificate it saw.
final class PeerClient: @unchecked Sendable {
    /// The files of a send that are on their way at the same time (transfer-chat::REQ-018/AC-04)
    static let filesAtATime = 4

    private var links: [ObjectIdentifier: PeerLink] = [:]
    private let lock = NSLock()
    private let isOnLAN: @Sendable () -> Bool

    init(isOnLAN: @escaping @Sendable () -> Bool = { !LANInterface.connected().isEmpty }) {
        self.isOnLAN = isOnLAN
    }

    /// Ends the requests under way, whose connections do not survive the app's suspension
    func reset() {
        lock.withLock { Array(links.values) }.forEach { $0.end(.network) }
    }

    /// Gives `work` a link of its own, which ends with it
    func linked<T>(
        to address: PeerAddress, _ fingerprint: String?, _ work: (PeerLink) async throws -> T
    ) async rethrows -> T {
        let link = PeerLink(to: address, expecting: fingerprint, isOnLAN: isOnLAN)
        lock.withLock { links[ObjectIdentifier(link)] = link }
        defer {
            lock.withLock { links[ObjectIdentifier(link)] = nil }
            link.end(.network)
        }
        return try await work(link)
    }

    /// Tells a known peer where this phone is. The peer lists the phone and answers with its own description. One that
    /// takes longer than `registerTimeout` in all counts as not there, so that it does not keep the others waiting.
    func register(at address: PeerAddress, fingerprint: String, as own: DeviceInfo) async throws -> DeviceInfo {
        try await linked(to: address, fingerprint) { try await register($0, own, within: .total(LocalSend.registerTimeout)).info }
    }

    /// First contact: accepts the certificate it meets, and only a peer that names that certificate as its own.
    func discover(at address: PeerAddress, as own: DeviceInfo) async throws -> DeviceInfo {
        let (info, seen) = try await linked(to: address, nil) {
            try await register($0, own, within: .silence(LocalSend.registerTimeout))
        }
        guard let seen, Fingerprint.matches(seen, info.fingerprint) else { throw SendFailure.certificate }
        return info
    }

    private func register(
        _ link: PeerLink, _ own: DeviceInfo, within limit: HTTPConnection.Limit
    ) async throws -> (info: DeviceInfo, seen: String?) {
        var seen: String?
        let answer = try await link.run {
            defer { seen = $0.fingerprint }
            return try await $0.run("POST", LocalSend.register, headers: Self.json, .data(JSONEncoder().encode(own)), within: limit)
        }
        guard answer.status == 200, let info = try? JSONDecoder().decode(DeviceInfo.self, from: answer.body),
              LocalSend.isPeerFingerprint(info.fingerprint) else { throw SendFailure.protocolMismatch }
        return (info, seen)
    }

    private static let json = ["Content-Type": "application/json"]

    func sendText(_ text: String, to address: PeerAddress, fingerprint: String, as own: DeviceInfo) async throws {
        let id = UUID().uuidString.lowercased()
        let meta = FileMeta(id: id, fileName: "\(id).txt", size: Int64(text.utf8.count), fileType: "text", preview: text)
        _ = try await linked(to: address, fingerprint) { try await prepare([id: meta], $0, own) }
    }

    /// Sends the files and returns when each accepted one has ended one way or another. `prepared` is awaited once every
    /// file has been read for its hash, before the request goes out (transfer-chat::REQ-017/AC-01); `answered` is called
    /// once the peer has accepted them, and `accepted` awaited with the ids of the files it accepted, before the bytes go
    /// out (transfer-chat::REQ-018/AC-03); `ended` is awaited as each accepted file ends, while the others go on
    /// (transfer-chat::REQ-018/AC-01).
    @discardableResult
    func sendFiles(
        _ files: [OutgoingFile], to address: PeerAddress, fingerprint: String, as own: DeviceInfo,
        prepared: @escaping @Sendable () async -> Void = {},
        answered: @escaping @Sendable () -> Void = {},
        accepted: @escaping @Sendable (Set<String>) async -> Void = { _ in },
        ended: @escaping @Sendable (_ session: String, _ fileId: String, FilesResult.StoppedFile) async -> Void = { _, _, _ in },
        progress: @escaping @Sendable (_ fileId: String, _ fraction: Double) -> Void
    ) async throws -> FilesResult {
        var metas: [String: FileMeta] = [:]
        for file in files {
            do {
                let (size, sha256) = try await Self.digest(file.url)
                metas[file.id] = FileMeta(
                    id: file.id, fileName: file.url.lastPathComponent, size: size,
                    fileType: "application/octet-stream", sha256: sha256, resumeKey: file.resumeKey
                )
            } catch { throw SendFailure.fileMissing }
        }
        await prepared()
        return try await linked(to: address, fingerprint) { [metas] link in
            try await send(files, metas, link, address, fingerprint, own, answered, accepted, ended, progress)
        }
    }

    private func send(
        _ files: [OutgoingFile], _ metas: [String: FileMeta], _ link: PeerLink, _ address: PeerAddress, _ fingerprint: String,
        _ own: DeviceInfo, _ answered: @escaping @Sendable () -> Void, _ accepted: @escaping @Sendable (Set<String>) async -> Void,
        _ ended: @escaping @Sendable (_ session: String, _ fileId: String, FilesResult.StoppedFile) async -> Void,
        _ progress: @escaping @Sendable (_ fileId: String, _ fraction: Double) -> Void
    ) async throws -> FilesResult {
        guard let answer = try await prepare(metas, link, own) else { return .done }
        answered()
        await accepted(Set(files.map(\.id).filter { answer.files[$0] != nil }))
        // A receiver that answers `resume` resumes (ADR-0028); with any other a file whose upload breaks fails
        // (transfer-chat::REQ-015). Either way each file ends by its own outcome (transfer-chat::REQ-018/AC-02).
        let resume = answer.resume
        let sent = await results(of: files.filter { answer.files[$0.id] != nil }, atATime: Self.filesAtATime) { file in
            let token = answer.files[file.id]!
            let path = Self.path(session: answer.sessionId, file.id, token)
            let outcome: FileOutcome
            if let resume {
                // A resent file continues from the bytes the receiver holds for it (transfer-chat::REQ-014/AC-04)
                let held = resume[file.id] ?? 0
                outcome = await self.outcome(file.url, path, link, offset: held > 0 ? held : nil) {
                    progress(file.id, $0)
                }
            } else {
                outcome = await self.plainOutcome(file.url, path, link) { progress(file.id, $0) }
            }
            let result = FilesResult.StoppedFile(token: token, outcome: outcome)
            await ended(answer.sessionId, file.id, result)
            return (file.id, result)
        }
        if sent.allSatisfy({ $0.1.outcome == .done }) { return .done }
        return .stopped(session: answer.sessionId, files: Dictionary(sent, uniquingKeysWith: { $1 }))
    }

    /// Where a file of an accepted send goes
    struct Target: Sendable {
        let link: PeerLink
        let session: String
    }

    /// Asks the receiver how many bytes it holds for a waiting file (transfer-chat::REQ-012/AC-02)
    func heldBytes(_ target: Target, fileId: String, token: String) async -> HeldAnswer {
        guard let answer = await ask("HEAD", target, fileId, token) else { return .unreachable }
        if answer.status == 204, let text = answer.headers["upload-offset"], text.allSatisfy(\.isNumber), let held = Int64(text) {
            return .held(held)
        }
        return .status(answer.status)
    }

    /// Tells the receiver this phone cancelled a waiting file (DELETE upload, transfer-chat::REQ-012/AC-06)
    func cancel(_ target: Target, fileId: String, token: String) async -> CancelAnswer {
        await ask("DELETE", target, fileId, token).map { .status($0.status) } ?? .unreachable
    }

    /// Nil when the receiver could not be reached
    private func ask(_ method: String, _ target: Target, _ fileId: String, _ token: String) async -> HTTPAnswer? {
        try? await target.link.run {
            try await $0.run(method, Self.path(session: target.session, fileId, token), within: .total(LocalSend.connectTimeout))
        }
    }

    private static func path(session: String, _ fileId: String, _ token: String) -> String {
        var components = URLComponents()
        components.path = LocalSend.upload
        components.queryItems = [("sessionId", session), ("fileId", fileId), ("token", token)].map { URLQueryItem(name: $0, value: $1) }
        return "\(components.percentEncodedPath)?\(components.percentEncodedQuery ?? "")"
    }

    /// Sends a waiting file from the bytes the receiver holds (transfer-chat::REQ-012/AC-02). The file goes as it is
    /// now: one changed meanwhile fails the receiver's checksum (transfer-chat::REQ-013/AC-02) or, when it grew, its
    /// size (transfer-chat::REQ-008/AC-05).
    func sendRest(
        of url: URL, _ target: Target, fileId: String, token: String, from offset: Int64,
        progress: @escaping @Sendable (Double) -> Void
    ) async -> FileOutcome {
        await outcome(url, Self.path(session: target.session, fileId, token), target.link, offset: offset, progress)
    }

    /// How a file sent to a receiver that does not resume ended: a broken upload fails it (transfer-chat::REQ-015)
    private func plainOutcome(
        _ url: URL, _ path: String, _ link: PeerLink, _ progress: @escaping @Sendable (Double) -> Void
    ) async -> FileOutcome {
        do {
            try await upload(url, path, link, offset: nil, progress)
            return .done
        } catch {
            return .failed(error as? SendFailure ?? .network)
        }
    }

    /// One file's upload to a receiver that resumes. A connection that breaks (a network error, the idle timeout, the
    /// receiver holding other bytes than offered) makes it wait, and so does its 403; a file that cannot be read, or
    /// another answer that refuses it, fails it.
    private func outcome(
        _ url: URL, _ path: String, _ link: PeerLink, offset: Int64?, _ progress: @escaping @Sendable (Double) -> Void
    ) async -> FileOutcome {
        do {
            try await upload(url, path, link, offset: offset, progress)
            return .done
        } catch let failure as SendFailure {
            switch failure {
            case .fileMissing, .certificate: return .failed(failure)
            case .busy where offset != nil: return .waiting
            // The receiver has gone waiting meanwhile, and takes files again once asked about one
            // (transfer-chat::REQ-018/AC-06)
            case .rejected: return .waiting
            case .timeout, .refused, .offline, .network, .noWiFi, .localNetworkDenied: return .waiting
            default: return .failed(failure)
            }
        } catch {
            return .waiting
        }
    }

    /// Uploads a file, from `offset` on with `Upload-Offset` when given. Progress is the share of the whole file.
    private func upload(
        _ url: URL, _ path: String, _ link: PeerLink, offset: Int64?, _ progress: @escaping @Sendable (Double) -> Void
    ) async throws {
        let from = offset ?? 0
        let size: Int64
        do {
            size = try (FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value ?? 0
        } catch { throw SendFailure.fileMissing }
        guard from <= size else { throw SendFailure.fileMissing }
        var headers = ["Content-Type": "application/octet-stream"]
        if let offset { headers["Upload-Offset"] = String(offset) }
        let answer = try await link.run { [headers] in
            try await $0.run(
                "POST", path, headers: headers, .file(url, from: from, count: size - from), within: .silence(LocalSend.uploadIdle)
            ) { sent in progress(Double(from + sent) / Double(size)) }
        }
        try Self.check(answer.status)
    }

    /// Nil when the peer wants nothing uploaded, which is the answer to a text
    private func prepare(
        _ files: [String: FileMeta], _ link: PeerLink, _ own: DeviceInfo
    ) async throws -> PrepareUploadResponse? {
        // The answer may take minutes, so whether the peer can be reached at all is found out first, with a short limit
        _ = try await link.run { try await $0.run("GET", LocalSend.info, within: .total(LocalSend.connectTimeout)) }
        let body = try JSONEncoder().encode(PrepareUploadRequest(info: own, files: files))
        let answer = try await link.run {
            try await $0.run(
                "POST", LocalSend.prepareUpload, headers: Self.json, .data(body), within: .total(LocalSend.prepareTimeout),
                maxAnswer: LocalSend.maxFileList
            )
        }
        if answer.status == 204 { return nil }
        try Self.check(answer.status)
        guard let accepted = try? JSONDecoder().decode(PrepareUploadResponse.self, from: answer.body) else {
            throw SendFailure.protocolMismatch
        }
        return accepted
    }

    private static func check(_ status: Int) throws {
        switch status {
        case 200..<300: return
        case 400: throw SendFailure.protocolMismatch
        case 401: throw SendFailure.pinRequired
        case 403: throw SendFailure.rejected
        case 409: throw SendFailure.busy
        case 429: throw SendFailure.rateLimited
        default: throw SendFailure.peerError
        }
    }

    /// Size and SHA-256, read piece by piece so the file's size does not matter
    private static func digest(_ url: URL) async throws -> (Int64, String) {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hash = SHA256()
        var size: Int64 = 0
        while let data = try handle.read(upToCount: 1024 * 1024), !data.isEmpty {
            hash.update(data: data)
            size += Int64(data.count)
            await Task.yield()
        }
        return (size, hash.finalize().map { String(format: "%02x", $0) }.joined())
    }
}

/// What `work` makes of each of the items, `count` of them at a time
func results<Item: Sendable, Result: Sendable>(
    of items: [Item], atATime count: Int, _ work: @escaping @Sendable (Item) async -> Result
) async -> [Result] {
    await withTaskGroup(of: Result.self) { group in
        var waiting = items.makeIterator()
        for _ in 0..<count { if let item = waiting.next() { group.addTask { await work(item) } } }
        var all: [Result] = []
        for await result in group {
            all.append(result)
            if let item = waiting.next() { group.addTask { await work(item) } }
        }
        return all
    }
}
