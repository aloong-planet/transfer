import Foundation
import Network
import Security

struct HTTPAnswer: Sendable {
    let status: Int
    /// Keys in lower case
    let headers: [String: String]
    let body: Data
    /// Whether the peer takes another request on the same connection
    let keepsConnection: Bool
}

/// A TLS connection to a peer, for one HTTP/1.1 request after the other. Not left to URLSession: that unpacks a
/// compressed answer, and takes one with a head of any length, before the app has a say, and a few hundred bytes can
/// unpack to more than there is memory for (discovery::REQ-005/AC-04).
final class HTTPConnection: @unchecked Sendable {
    enum Body {
        case none
        case data(Data)
        /// `count` bytes of a file, from one on
        case file(URL, from: Int64, count: Int64)
    }

    /// How long it may take. Connecting takes no longer than `LocalSend.connectTimeout` either way.
    enum Limit {
        /// Until the answer is whole
        case total(TimeInterval)
        /// Without a byte going out or coming in, the limit for a file (ADR-0020)
        case silence(TimeInterval)
    }

    private let host: String
    private let connection: NWConnection
    private let stream: HTTPStream
    private let certificate: PeerCertificate
    private let queue = DispatchQueue(label: "transfer.http.client")
    private let lock = NSLock()
    private var connected = false
    /// Whether the last request has gone out whole and the peer takes another
    private var free = false
    private var sent = false
    private var lastByte = ContinuousClock.now
    /// Why it was ended from here
    private var cause: SendFailure?

    /// The fingerprint of the certificate the peer presented
    var fingerprint: String? { certificate.seen }
    /// Whether another request can be made
    var isFree: Bool { lock.withLock { free && cause == nil } }

    /// With no fingerprint expected, any certificate is taken
    init(to address: PeerAddress, expecting fingerprint: String?) {
        let certificate = PeerCertificate(expected: fingerprint)
        let tls = NWProtocolTLS.Options(), security = tls.securityProtocolOptions
        sec_protocol_options_set_min_tls_protocol_version(security, .TLSv12)
        sec_protocol_options_add_tls_application_protocol(security, "http/1.1")
        // Every connection shows its certificate, which one that takes up an earlier session does not
        sec_protocol_options_set_tls_resumption_enabled(security, false)
        sec_protocol_options_set_verify_block(security, { _, trust, done in
            done(certificate.isExpected(sec_trust_copy_ref(trust).takeRetainedValue()))
        }, queue)
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.enableKeepalive = true
        let parameters = NWParameters(tls: tls, tcp: tcp)
        // Peers are on the LAN, which a configured proxy cannot reach
        parameters.preferNoProxies = true
        self.certificate = certificate
        host = address.host.contains(":") ? "[\(address.host)]:\(address.port)" : "\(address.host):\(address.port)"
        connection = NWConnection(
            host: .init(address.host), port: .init(rawValue: UInt16(clamping: address.port)) ?? .any, using: parameters
        )
        stream = HTTPStream(connection, BodyReading())
        stream.onBytes = { [weak self] in self?.touch() }
    }

    func close() { connection.cancel() }

    /// Makes a request, one at a time. `progress` is told how many bytes of the body have gone out, at most ten
    /// times a second. Throws a SendFailure.
    func run(
        _ method: String, _ target: String, headers: [String: String] = [:], _ body: Body = .none, within limit: Limit,
        maxAnswer: Int = LocalSend.maxSmallBody, progress: (@Sendable (Int64) -> Void)? = nil
    ) async throws -> HTTPAnswer {
        lock.withLock { (free, sent, lastByte) = (false, false, .now) }
        let watch = Task { await watch(limit) }
        defer {
            watch.cancel()
            if !isFree { close() }
        }
        return try await withTaskCancellationHandler {
            do {
                if !lock.withLock({ connected }) { try await connect() }
                let sending = Task { await send(head(method, target, headers, body), body, progress) }
                defer { sending.cancel() }
                // Read while the body still goes out: a peer that refuses it can answer before its end
                let answer = try await stream.answer(toHead: method == "HEAD", upTo: maxAnswer)
                let (stays, cause) = lock.withLock {
                    // A peer that refused the request can close the connection without having said so
                    free = sent && answer.keepsConnection && (200..<300).contains(answer.status)
                    return (free, self.cause)
                }
                // One whose end is that of the connection looks whole also when it was ended from here
                if let cause, !answer.keepsConnection { throw cause }
                if stays { stream.readAhead { [weak self] in self?.lock.withLock { self?.free = false } } }
                return answer
            } catch { throw failure(error) }
        } onCancel: { end(.network) }
    }

    /// Ends it, with `cause` as its outcome unless it is over
    func end(_ cause: SendFailure) {
        lock.withLock { if self.cause == nil { self.cause = cause } }
        connection.cancel()
    }

    private func touch() { lock.withLock { lastByte = .now } }

    private func watch(_ limit: Limit) async {
        let start = ContinuousClock.now
        while !Task.isCancelled {
            let (connected, lastByte) = lock.withLock { (self.connected, self.lastByte) }
            var end: ContinuousClock.Instant = switch limit {
            case .total(let seconds): start + .seconds(seconds)
            case .silence(let seconds): lastByte + .seconds(seconds)
            }
            if !connected { end = min(end, start + .seconds(LocalSend.connectTimeout)) }
            guard ContinuousClock.now < end else { return self.end(.timeout) }
            try? await Task.sleep(until: end, clock: .continuous)
        }
    }

    private func connect() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let once = Once()
            connection.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if once.claim() { continuation.resume() }
                // It would try again once the network changes; the caller does so itself
                case .waiting(let error), .failed(let error):
                    if once.claim() { continuation.resume(throwing: error) }
                case .cancelled:
                    if once.claim() { continuation.resume(throwing: CancellationError()) }
                default:
                    break
                }
            }
            // One that was cancelled first would never say so
            let isOver = lock.withLock {
                if cause == nil { connection.start(queue: queue) }
                return cause != nil
            }
            if isOver, once.claim() { continuation.resume(throwing: CancellationError()) }
        }
        lock.withLock { (connected, lastByte) = (true, .now) }
    }

    private func head(_ method: String, _ target: String, _ headers: [String: String], _ body: Body) -> Data {
        var lines = ["\(method) \(target) HTTP/1.1", "Host: \(host)", "Accept-Encoding: identity"]
        lines += headers.sorted { $0.key < $1.key }.map { "\($0.key): \($0.value)" }
        switch body {
        case .none: if method == "POST" { lines.append("Content-Length: 0") }
        case .data(let data): lines.append("Content-Length: \(data.count)")
        case .file(_, _, let count): lines.append("Content-Length: \(count)")
        }
        return Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
    }

    private func send(_ head: Data, _ body: Body, _ progress: (@Sendable (Int64) -> Void)?) async {
        do {
            try await write(head)
            switch body {
            case .none: break
            case .data(let data): try await write(data)
            case .file(let url, let from, let count): try await sendFile(url, from, count, progress)
            }
            lock.withLock { sent = true }
        } catch is NWError {
            // The connection broke, or the peer has closed it after an answer: reading that says which
        } catch is CancellationError {
        } catch { end(.fileMissing) }
    }

    private func sendFile(_ url: URL, _ from: Int64, _ count: Int64, _ progress: (@Sendable (Int64) -> Void)?) async throws {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(from))
        var sent: Int64 = 0, lastReport = ContinuousClock.now
        while sent < count {
            try Task.checkCancellation()
            // Let go piece by piece: what is read would otherwise stay until the file has gone out
            let part = try autoreleasepool { try handle.read(upToCount: Int(min(count - sent, 1 << 19))) }
            // It has become shorter
            guard let part, !part.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
            try await write(part)
            sent += Int64(part.count)
            if let progress, sent == count || lastReport.duration(to: .now) >= .milliseconds(100) {
                lastReport = .now
                progress(sent)
            }
        }
    }

    private func write(_ data: Data) async throws {
        try await connection.write(data)
        touch()
    }

    private func failure(_ error: Error) -> SendFailure {
        if certificate.isOther { return .certificate }
        if let cause = lock.withLock({ cause }) { return cause }
        if connection.currentPath?.unsatisfiedReason == .localNetworkDenied { return .localNetworkDenied }
        return switch error as? NWError {
        case .posix(.ECONNREFUSED): .refused
        case .posix(.ETIMEDOUT): .timeout
        case .dns(let code) where code == kDNSServiceErr_PolicyDenied: .localNetworkDenied
        case .dns: .offline
        default: .network
        }
    }
}

/// The certificate a peer presents, which it signs itself: it is the one expected or it is refused (ADR-0004)
private final class PeerCertificate: @unchecked Sendable {
    private let expected: String?
    private let lock = NSLock()
    private var _seen: String?

    init(expected: String?) { self.expected = expected }

    var seen: String? { lock.withLock { _seen } }
    var isOther: Bool { seen.map { !matches($0) } ?? false }

    func isExpected(_ trust: SecTrust) -> Bool {
        guard let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first else { return false }
        let fingerprint = Identity.fingerprint(of: leaf)
        lock.withLock { _seen = fingerprint }
        return matches(fingerprint)
    }

    private func matches(_ fingerprint: String) -> Bool { expected.map { Fingerprint.matches($0, fingerprint) } ?? true }
}
