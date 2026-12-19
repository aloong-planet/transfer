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
}

struct OutgoingFile: Sendable {
    let id: String
    let url: URL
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

    /// Sends the files and returns when every one is with the peer. `answered` is called once the peer has accepted
    /// them, before the bytes go out.
    func sendFiles(
        _ files: [OutgoingFile], to address: PeerAddress, fingerprint: String, as own: DeviceInfo,
        answered: @escaping @Sendable () -> Void = {},
        progress: @escaping @Sendable (_ fileId: String, _ fraction: Double) -> Void
    ) async throws {
        var metas: [String: FileMeta] = [:]
        for file in files {
            do {
                let (size, sha256) = try await Self.digest(file.url)
                metas[file.id] = FileMeta(
                    id: file.id, fileName: file.url.lastPathComponent, size: size,
                    fileType: "application/octet-stream", sha256: sha256
                )
            } catch { throw SendFailure.fileMissing }
        }
        guard let answer = try await prepare(metas, at: address, fingerprint, own) else { return }
        answered()
        let session = session(for: fingerprint)
        try await withThrowingTaskGroup(of: Void.self) { group in
            for file in files {
                guard let token = answer.files[file.id] else { continue }
                let request = request(address, LocalSend.upload, query: [
                    "sessionId": answer.sessionId, "fileId": file.id, "token": token
                ], timeout: LocalSend.uploadIdle, type: "application/octet-stream")
                group.addTask {
                    let pin = CertificatePin(expected: fingerprint) { progress(file.id, $0) }
                    do {
                        let (_, response) = try await session.upload(for: request, fromFile: file.url, delegate: pin)
                        try Self.check((response as? HTTPURLResponse)?.statusCode ?? 0)
                    } catch { throw self.classify(error, pin) }
                }
            }
            try await group.waitForAll()
        }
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
            CertificatePin(expected: fingerprint)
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

/// Accepts a self-signed certificate only when it is the expected peer's, and reports upload progress.
private final class CertificatePin: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let expected: String?
    private let onProgress: (@Sendable (Double) -> Void)?
    private let lock = NSLock()
    private var _seen: String?
    private var _mismatch = false
    private var lastReport = ContinuousClock.now

    var seen: String? { lock.withLock { _seen } }
    var mismatch: Bool { lock.withLock { _mismatch } }

    init(expected: String?, onProgress: (@Sendable (Double) -> Void)? = nil) {
        self.expected = expected
        self.onProgress = onProgress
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
