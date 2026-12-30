import CryptoKit
import Foundation
import Network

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

/// Requests to peers. Every request checks the peer's certificate against its fingerprint (ADR-0004); only the first
/// contact with an address the user typed has none to check, and it reports the certificate it saw.
final class PeerClient: @unchecked Sendable {
    /// One session per fingerprint, so a connection opened for one peer is never reused for another
    private var sessions: [String: URLSession] = [:]
    private let lock = NSLock()
    private let isOnLAN: @Sendable () -> Bool

    init(isOnLAN: @escaping @Sendable () -> Bool = { !LANInterface.connected().isEmpty }) {
        self.isOnLAN = isOnLAN
    }

    private static func makeSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.waitsForConnectivity = false
        // Peers are on the LAN; a configured proxy cannot reach them
        configuration.connectionProxyDictionary = [:]
        configuration.httpMaximumConnectionsPerHost = 4
        return URLSession(configuration: configuration)
    }

    private func session(for fingerprint: String) -> URLSession {
        lock.withLock {
            if let existing = sessions[fingerprint] { return existing }
            let session = Self.makeSession()
            sessions[fingerprint] = session
            return session
        }
    }

    /// Drops what is kept for a device that is no longer in the list, a while later: a request about to begin may hold its
    /// session already, and beginning one on an ended session stops the app
    func forget(_ fingerprint: String) {
        guard let old = lock.withLock({ sessions.removeValue(forKey: fingerprint) }) else { return }
        DispatchQueue.global().asyncAfter(deadline: .now() + 10) { old.finishTasksAndInvalidate() }
    }

    /// Drops the open connections, which do not survive the app's suspension
    func reset() {
        let old = lock.withLock {
            defer { sessions = [:] }
            return Array(sessions.values)
        }
        old.forEach { $0.invalidateAndCancel() }
    }

    /// Tells a known peer where this phone is. The peer lists the phone and answers with its own description.
    func register(at address: PeerAddress, fingerprint: String, as own: DeviceInfo) async throws -> DeviceInfo {
        let pin = CertificatePin(expected: fingerprint)
        return try await register(at: address, own, session(for: fingerprint), pin)
    }

    /// First contact: accepts the certificate it meets, and only a peer that names that certificate as its own.
    func discover(at address: PeerAddress, as own: DeviceInfo) async throws -> DeviceInfo {
        let pin = CertificatePin(expected: nil)
        let session = Self.makeSession()
        defer { session.finishTasksAndInvalidate() }
        let info = try await register(at: address, own, session, pin)
        guard let seen = pin.seen, Fingerprint.matches(seen, info.fingerprint) else { throw SendFailure.certificate }
        return info
    }

    private func register(
        at address: PeerAddress, _ own: DeviceInfo, _ session: URLSession, _ pin: CertificatePin
    ) async throws -> DeviceInfo {
        let body = try JSONEncoder().encode(own)
        let (status, data) = try await send(
            request(address, LocalSend.register, timeout: LocalSend.registerTimeout), body, session, pin
        )
        guard status == 200, let info = try? JSONDecoder().decode(DeviceInfo.self, from: data),
              LocalSend.isPeerFingerprint(info.fingerprint) else { throw SendFailure.protocolMismatch }
        return info
    }

    func sendText(_ text: String, to address: PeerAddress, fingerprint: String, as own: DeviceInfo) async throws {
        let id = UUID().uuidString.lowercased()
        let meta = FileMeta(id: id, fileName: "\(id).txt", size: Int64(text.utf8.count), fileType: "text", preview: text)
        _ = try await prepare([id: meta], at: address, fingerprint, own)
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
        guard let answer = try await prepare(metas, at: address, fingerprint, own) else { return .done }
        answered()
        await accepted(Set(files.map(\.id).filter { answer.files[$0] != nil }))
        let target = Target(address: address, fingerprint: fingerprint, session: answer.sessionId)
        // A receiver that answers `resume` resumes (ADR-0028); with any other a file whose upload breaks fails
        // (transfer-chat::REQ-015). Either way each file ends by its own outcome (transfer-chat::REQ-018/AC-02).
        let resume = answer.resume
        let sent = await withTaskGroup(of: (String, FilesResult.StoppedFile).self) { group in
            for file in files {
                guard let token = answer.files[file.id] else { continue }
                group.addTask {
                    let outcome: FileOutcome
                    if let resume {
                        // A resent file continues from the bytes the receiver holds for it (transfer-chat::REQ-014/AC-04)
                        let held = resume[file.id] ?? 0
                        outcome = await self.outcome(file.url, target, file.id, token, offset: held > 0 ? held : nil) {
                            progress(file.id, $0)
                        }
                    } else {
                        outcome = await self.plainOutcome(file.url, target, file.id, token) { progress(file.id, $0) }
                    }
                    let result = FilesResult.StoppedFile(token: token, outcome: outcome)
                    await ended(answer.sessionId, file.id, result)
                    return (file.id, result)
                }
            }
            var all: [String: FilesResult.StoppedFile] = [:]
            for await (id, file) in group { all[id] = file }
            return all
        }
        if sent.values.allSatisfy({ $0.outcome == .done }) { return .done }
        return .stopped(session: answer.sessionId, files: sent)
    }

    /// Where a file of an accepted send goes
    struct Target: Sendable {
        let address: PeerAddress
        let fingerprint: String
        let session: String
    }

    /// Asks the receiver how many bytes it holds for a waiting file (transfer-chat::REQ-012/AC-02)
    func heldBytes(_ target: Target, fileId: String, token: String) async -> HeldAnswer {
        let request = request(target.address, LocalSend.upload, query: [
            "sessionId": target.session, "fileId": fileId, "token": token
        ], method: "HEAD", timeout: LocalSend.connectTimeout)
        let pin = CertificatePin(expected: target.fingerprint)
        guard let (_, response) = try? await session(for: target.fingerprint).data(for: request, delegate: pin),
              let http = response as? HTTPURLResponse else { return .unreachable }
        if http.statusCode == 204, let text = http.value(forHTTPHeaderField: "Upload-Offset"),
           text.allSatisfy(\.isNumber), let held = Int64(text) { return .held(held) }
        return .status(http.statusCode)
    }

    /// Tells the receiver this phone cancelled a waiting file (DELETE upload, transfer-chat::REQ-012/AC-06)
    func cancel(_ target: Target, fileId: String, token: String) async -> CancelAnswer {
        let request = request(target.address, LocalSend.upload, query: [
            "sessionId": target.session, "fileId": fileId, "token": token
        ], method: "DELETE", timeout: LocalSend.connectTimeout)
        let pin = CertificatePin(expected: target.fingerprint)
        guard let (_, response) = try? await session(for: target.fingerprint).data(for: request, delegate: pin),
              let http = response as? HTTPURLResponse else { return .unreachable }
        return .status(http.statusCode)
    }

    /// Sends a waiting file from the bytes the receiver holds (transfer-chat::REQ-012/AC-02). The file goes as it is
    /// now: one changed meanwhile fails the receiver's checksum (transfer-chat::REQ-013/AC-02) or, when it grew, its
    /// size (transfer-chat::REQ-008/AC-05).
    func sendRest(
        of url: URL, _ target: Target, fileId: String, token: String, from offset: Int64,
        progress: @escaping @Sendable (Double) -> Void
    ) async -> FileOutcome {
        await outcome(url, target, fileId, token, offset: offset, progress)
    }

    /// How a file sent to a receiver that does not resume ended: a broken upload fails it (transfer-chat::REQ-015)
    private func plainOutcome(
        _ url: URL, _ target: Target, _ fileId: String, _ token: String, _ progress: @escaping @Sendable (Double) -> Void
    ) async -> FileOutcome {
        do {
            try await upload(url, target, fileId, token, offset: nil, progress)
            return .done
        } catch {
            return .failed(error as? SendFailure ?? .network)
        }
    }

    /// One file's upload to a receiver that resumes. A connection that breaks (a network error, the idle timeout, the
    /// receiver holding other bytes than offered) makes it wait, and so does its 403; a file that cannot be read, or
    /// another answer that refuses it, fails it.
    private func outcome(
        _ url: URL, _ target: Target, _ fileId: String, _ token: String, offset: Int64?,
        _ progress: @escaping @Sendable (Double) -> Void
    ) async -> FileOutcome {
        do {
            try await upload(url, target, fileId, token, offset: offset, progress)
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
        _ url: URL, _ target: Target, _ fileId: String, _ token: String, offset: Int64?,
        _ progress: @escaping @Sendable (Double) -> Void
    ) async throws {
        var request = request(target.address, LocalSend.upload, query: [
            "sessionId": target.session, "fileId": fileId, "token": token
        ], timeout: LocalSend.uploadIdle, type: "application/octet-stream")
        let from = offset ?? 0
        let size: Int64
        do {
            size = try (FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value ?? 0
        } catch { throw SendFailure.fileMissing }
        guard from <= size else { throw SendFailure.fileMissing }
        if let offset { request.setValue(String(offset), forHTTPHeaderField: "Upload-Offset") }
        let pin = CertificatePin(expected: target.fingerprint) { fraction in
            guard size > 0 else { return progress(1) }
            progress((Double(from) + fraction * Double(size - from)) / Double(size))
        }
        let session = session(for: target.fingerprint)
        do {
            let response: URLResponse
            if from == 0 {
                (_, response) = try await session.upload(for: request, fromFile: url, delegate: pin)
            } else {
                // URLSession sends a file only whole: the rest goes as a stream that starts at the offset
                pin.bodyStream = { Self.stream(url, from: from) }
                request.httpBodyStream = Self.stream(url, from: from)
                request.setValue(String(size - from), forHTTPHeaderField: "Content-Length")
                (_, response) = try await session.data(for: request, delegate: pin)
            }
            try Self.check((response as? HTTPURLResponse)?.statusCode ?? 0)
        } catch { throw classify(error, pin) }
    }

    private static func stream(_ url: URL, from offset: Int64) -> InputStream? {
        let stream = InputStream(url: url)
        // A file stream starts reading where this property says when it is set before the stream is opened
        stream?.setProperty(NSNumber(value: offset), forKey: .fileCurrentOffsetKey)
        return stream
    }

    /// Nil when the peer wants nothing uploaded, which is the answer to a text
    private func prepare(
        _ files: [String: FileMeta], at address: PeerAddress, _ fingerprint: String, _ own: DeviceInfo
    ) async throws -> PrepareUploadResponse? {
        let session = session(for: fingerprint)
        // The answer may take minutes, so whether the peer can be reached at all is found out first, with a short limit
        _ = try await send(
            request(address, LocalSend.info, method: "GET", timeout: LocalSend.connectTimeout), nil, session,
            CertificatePin(expected: fingerprint)
        )
        let body = try JSONEncoder().encode(PrepareUploadRequest(info: own, files: files))
        let (status, data) = try await send(
            request(address, LocalSend.prepareUpload, timeout: LocalSend.prepareTimeout), body, session,
            CertificatePin(expected: fingerprint, maxAnswer: LocalSend.maxFileList)
        )
        if status == 204 { return nil }
        try Self.check(status)
        guard let answer = try? JSONDecoder().decode(PrepareUploadResponse.self, from: data) else {
            throw SendFailure.protocolMismatch
        }
        return answer
    }

    private func request(
        _ address: PeerAddress, _ path: String, query: [String: String] = [:], method: String = "POST",
        timeout: TimeInterval, type: String = "application/json"
    ) -> URLRequest {
        var components = URLComponents()
        components.scheme = "https"
        components.host = address.host
        components.port = address.port
        components.path = path
        if !query.isEmpty { components.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) } }
        // An address the URL parser refuses cannot be reached either; 0.0.0.0 fails at once
        var request = URLRequest(url: components.url ?? URL(string: "https://0.0.0.0")!)
        request.httpMethod = method
        // For URLSession this is the longest silence, not the longest duration (ADR-0020)
        request.timeoutInterval = timeout
        if method == "POST" { request.setValue(type, forHTTPHeaderField: "Content-Type") }
        return request
    }

    private func send(
        _ request: URLRequest, _ body: Data?, _ session: URLSession, _ pin: CertificatePin
    ) async throws -> (Int, Data) {
        do {
            let (data, response) = if let body {
                try await session.upload(for: request, from: body, delegate: pin)
            } else {
                try await session.data(for: request, delegate: pin)
            }
            return ((response as? HTTPURLResponse)?.statusCode ?? 0, data)
        } catch { throw classify(error, pin) }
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

    private func classify(_ error: Error, _ pin: CertificatePin) -> Error {
        if error is SendFailure { return error }
        if pin.mismatch { return SendFailure.certificate }
        guard let error = error as? URLError else { return SendFailure.network }
        // iOS reports a denied Local Network permission as "offline", with the reason only in the network path
        if let path = error.userInfo["_NSURLErrorNWPathKey"], "\(path)".contains("Local network prohibited") {
            return SendFailure.localNetworkDenied
        }
        let failure: SendFailure
        switch error.code {
        case .fileDoesNotExist, .cannotOpenFile, .noPermissionsToReadFile: return SendFailure.fileMissing
        case .timedOut: failure = .timeout
        case .cannotConnectToHost: failure = .refused
        case .cannotFindHost, .dnsLookupFailed: failure = .offline
        default: failure = .network
        }
        // Looked at only after the failure: without Wi-Fi a computer can still be reachable through a VPN
        return isOnLAN() ? failure : .noWiFi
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

/// Accepts a self-signed certificate only when it is the expected peer's, reports upload progress, and ends a request
/// whose answer is larger than any there is, as a broken connection does (discovery::REQ-005/AC-04).
private final class CertificatePin: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let expected: String?
    private let onProgress: (@Sendable (Double) -> Void)?
    private let maxAnswer: Int
    private var answer: NSKeyValueObservation?
    /// A new body for a request sent from a stream, when URLSession has to send it again
    var bodyStream: (() -> InputStream?)?
    private let lock = NSLock()
    private var _seen: String?
    private var _mismatch = false
    private var lastReport = ContinuousClock.now

    var seen: String? { lock.withLock { _seen } }
    var mismatch: Bool { lock.withLock { _mismatch } }

    init(expected: String?, maxAnswer: Int = LocalSend.maxSmallBody, onProgress: (@Sendable (Double) -> Void)? = nil) {
        self.expected = expected
        self.maxAnswer = maxAnswer
        self.onProgress = onProgress
    }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
        answer = task.observe(\.countOfBytesReceived) { [maxAnswer] task, _ in
            if task.countOfBytesReceived > maxAnswer { task.cancel() }
        }
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust
        else { return (.performDefaultHandling, nil) }
        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first else {
            return (.cancelAuthenticationChallenge, nil)
        }
        let fingerprint = Identity.fingerprint(of: leaf)
        let trusted = expected.map { Fingerprint.matches($0, fingerprint) } ?? true
        lock.withLock {
            _seen = fingerprint
            _mismatch = !trusted
        }
        return trusted ? (.useCredential, URLCredential(trust: trust)) : (.cancelAuthenticationChallenge, nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, needNewBodyStream completionHandler: @escaping (InputStream?) -> Void) {
        completionHandler(bodyStream?())
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
        totalBytesSent: Int64, totalBytesExpectedToSend: Int64
    ) {
        guard let onProgress, totalBytesExpectedToSend > 0 else { return }
        let complete = totalBytesSent >= totalBytesExpectedToSend
        let due = lock.withLock {
            guard complete || lastReport.duration(to: .now) >= .milliseconds(100) else { return false }
            lastReport = .now
            return true
        }
        if due { onProgress(Double(totalBytesSent) / Double(totalBytesExpectedToSend)) }
    }
}
