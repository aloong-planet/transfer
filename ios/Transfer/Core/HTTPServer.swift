import Foundation
import Network
import Security

/// The small part of HTTP/1.1 that peers use: requests with a Content-Length or chunked body, on connections that
/// stay open. Bodies are streamed, so the size of a received file is not limited by memory.
final class HTTPServer: @unchecked Sendable {
    typealias Handler = @Sendable (HTTPRequest) async -> HTTPResponse

    private let identity: SecIdentity
    private let handler: Handler
    private let queue = DispatchQueue(label: "transfer.http", attributes: .concurrent)
    private let lock = NSLock()
    private var listener: NWListener?
    private var connections: [ObjectIdentifier: NWConnection] = [:]
    /// Called when a running listener dies, which iOS does to listening sockets around suspension
    var onFailure: (@Sendable () -> Void)?

    init(identity: SecIdentity, handler: @escaping Handler) {
        self.identity = identity
        self.handler = handler
    }

    /// Listens on `port`, or on the next free one, and returns the port in use.
    func start(port: Int, attempts: Int = 20) async throws -> Int {
        var lastError: Error = POSIXError(.EADDRINUSE)
        for candidate in port..<(port + attempts) {
            do {
                try await listen(on: candidate)
                return candidate
            } catch let error as NWError where error == .posix(.EADDRINUSE) {
                lastError = error
            }
        }
        throw lastError
    }

    private func listen(on port: Int) async throws {
        let tls = NWProtocolTLS.Options()
        guard let local = sec_identity_create(identity) else { throw IdentityError.invalidCertificate }
        sec_protocol_options_set_local_identity(tls.securityProtocolOptions, local)
        sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
        let tcp = NWProtocolTCP.Options()
        tcp.enableKeepalive = true
        tcp.noDelay = true
        let parameters = NWParameters(tls: tls, tcp: tcp)
        // Discovery is IPv4 only, and a session is bound to the sender's address as IPv4 text
        (parameters.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options)?.version = .v4

        let listener = try NWListener(using: parameters, on: NWEndpoint.Port(rawValue: UInt16(port))!)
        listener.newConnectionHandler = { [weak self] in self?.serve($0) }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let once = Once()
            listener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    if once.claim() { continuation.resume() }
                case .failed(let error), .waiting(let error):
                    listener.cancel()
                    if once.claim() { continuation.resume(throwing: error) } else { self?.onFailure?() }
                case .cancelled:
                    if once.claim() { continuation.resume(throwing: CancellationError()) }
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
        lock.withLock { self.listener = listener }
    }

    func stop() {
        let (listener, open) = lock.withLock {
            defer { self.listener = nil; connections = [:] }
            return (self.listener, Array(connections.values))
        }
        listener?.cancel()
        open.forEach { $0.cancel() }
    }

    private func serve(_ connection: NWConnection) {
        guard case .hostPort(let host, _) = connection.endpoint else { return connection.cancel() }
        // An address can carry its interface ("192.168.3.5%en0")
        let remoteIP = String("\(host)".split(separator: "%").first ?? "")
        let id = ObjectIdentifier(connection)
        lock.withLock { connections[id] = connection }
        connection.start(queue: queue)
        Task { [handler, weak self] in
            let stream = HTTPStream(connection)
            while let request = try? await stream.nextRequest(remoteIP: remoteIP) {
                let response = await handler(request)
                do {
                    try await stream.send(response)
                    if response.closes {
                        await Self.dropRest(of: request.body, connection)
                        break
                    }
                    // What the handler left unread stands in front of the next request
                    try await request.body.drain()
                } catch { break }
                if request.headers["connection"]?.lowercased() == "close" { break }
            }
            connection.cancel()
            _ = self?.lock.withLock { self?.connections.removeValue(forKey: id) }
        }
    }

    /// Reads what is left of an answered request's body before its connection is closed, for two seconds at most:
    /// closed with bytes unread, the connection can break before the peer has the answer.
    private static func dropRest(of body: HTTPBody, _ connection: NWConnection) async {
        let cut = Task {
            try await Task.sleep(for: .seconds(2))
            connection.cancel()
        }
        try? await body.drain()
        cut.cancel()
    }
}

/// Lets exactly one of several callbacks resume a continuation
final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false
    func claim() -> Bool {
        lock.withLock {
            defer { claimed = true }
            return !claimed
        }
    }
}

struct HTTPRequest: Sendable {
    let method: String
    let path: String
    let query: [String: String]
    /// Keys in lower case
    let headers: [String: String]
    let remoteIP: String
    let body: HTTPBody
    /// Ends the connection, and with it a body still being read
    let abort: @Sendable () -> Void
}

struct HTTPResponse: Sendable {
    let status: Int
    var body = Data()
    var headers: [String: String] = [:]
    /// Closes the connection after the answer, however much is left of the body
    var closes = false

    static func json(_ value: some Encodable) -> HTTPResponse {
        HTTPResponse(status: 200, body: (try? JSONEncoder().encode(value)) ?? Data())
    }

    static func message(_ status: Int, _ text: String) -> HTTPResponse {
        HTTPResponse(status: status, body: (try? JSONEncoder().encode(["message": text])) ?? Data())
    }
}

enum HTTPError: Error {
    case malformed
    case tooLarge
    case closed
}

/// The bytes of one connection, read in order by one task.
final class HTTPStream: @unchecked Sendable {
    private let connection: NWConnection
    private var buffer = Data()
    private static let maxHead = 64 * 1024

    init(_ connection: NWConnection) {
        self.connection = connection
    }

    /// The next request, or nil when the peer has closed the connection between requests.
    func nextRequest(remoteIP: String) async throws -> HTTPRequest? {
        var head: Data?
        while head == nil {
            if let end = buffer.range(of: Data("\r\n\r\n".utf8)) {
                head = Data(buffer[buffer.startIndex..<end.lowerBound])
                buffer = Data(buffer[end.upperBound...])
            } else {
                guard buffer.count < Self.maxHead else { throw HTTPError.tooLarge }
                // Kept-alive connections may rest between requests for as long as the peer keeps them
                guard try await fill(idle: nil) else { return nil }
            }
        }
        let lines = String(decoding: head!, as: UTF8.self).components(separatedBy: "\r\n")
        let start = lines[0].split(separator: " ")
        guard start.count == 3, let url = URLComponents(string: String(start[1])) else { throw HTTPError.malformed }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let framing: HTTPBody.Framing
        if headers["transfer-encoding"]?.lowercased().contains("chunked") == true {
            framing = .chunked
        } else if let text = headers["content-length"] {
            guard let length = Int64(text), length >= 0 else { throw HTTPError.malformed }
            framing = .length(length)
        } else {
            framing = .length(0)
        }
        if headers["expect"]?.lowercased() == "100-continue" {
            try await write(Data("HTTP/1.1 100 Continue\r\n\r\n".utf8))
        }
        return HTTPRequest(
            method: String(start[0]),
            path: url.path,
            query: Dictionary((url.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { $1 }),
            headers: headers,
            remoteIP: remoteIP,
            body: HTTPBody(self, framing),
            abort: { [connection] in connection.cancel() }
        )
    }

    func send(_ response: HTTPResponse) async throws {
        var head = "HTTP/1.1 \(response.status) \(HTTPURLResponse.localizedString(forStatusCode: response.status))\r\n"
        if !response.body.isEmpty { head += "Content-Type: application/json; charset=utf-8\r\n" }
        // 204 must not declare a length
        if response.status != 204 { head += "Content-Length: \(response.body.count)\r\n" }
        for (name, value) in response.headers.sorted(by: { $0.key < $1.key }) { head += "\(name): \(value)\r\n" }
        if response.closes { head += "Connection: close\r\n" }
        try await write(Data((head + "\r\n").utf8) + response.body)
    }

    /// Up to `limit` bytes that have arrived, waiting for at least one. Throws when the connection ends first.
    fileprivate func read(upTo limit: Int64) async throws -> Data {
        if buffer.isEmpty {
            guard try await fill(idle: LocalSend.sessionIdle) else { throw HTTPError.closed }
        }
        if Int64(buffer.count) <= limit {
            defer { buffer = Data() }
            return buffer
        }
        let part = Data(buffer.prefix(Int(limit)))
        buffer = Data(buffer.dropFirst(Int(limit)))
        return part
    }

    fileprivate func readLine() async throws -> String {
        while true {
            if let end = buffer.range(of: Data("\r\n".utf8)) {
                let line = String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
                buffer = Data(buffer[end.upperBound...])
                return line
            }
            guard buffer.count < Self.maxHead else { throw HTTPError.tooLarge }
            guard try await fill(idle: LocalSend.sessionIdle) else { throw HTTPError.closed }
        }
    }

    /// Appends what arrives next; false at the end of the stream. With `idle`, gives up on a connection that stays
    /// silent that long: the time between bytes, never the length of the transfer (ADR-0020).
    private func fill(idle: TimeInterval?) async throws -> Bool {
        let connection = self.connection
        let watchdog = idle.map { seconds in
            let item = DispatchWorkItem { connection.cancel() }
            DispatchQueue.global().asyncAfter(deadline: .now() + seconds, execute: item)
            return item
        }
        defer { watchdog?.cancel() }
        let data: Data? = try await withCheckedThrowingContinuation { continuation in
            connection.receive(minimumIncompleteLength: 1, maximumLength: 256 * 1024) { data, _, _, error in
                if let data, !data.isEmpty {
                    continuation.resume(returning: data)
                } else if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
        guard let data else { return false }
        buffer.append(data)
        return true
    }

    private func write(_ data: Data) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: data, completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            })
        }
    }
}

/// One request's body, handed out piece by piece as it arrives.
final class HTTPBody: @unchecked Sendable {
    enum Framing {
        case length(Int64)
        case chunked
    }

    private let stream: HTTPStream
    private let chunked: Bool
    /// Bytes left of the body, or of the current chunk when chunked
    private var remaining: Int64
    private var finished: Bool
    private var readAnyChunk = false
    /// The length the peer declared; nil when chunked
    let declaredLength: Int64?

    init(_ stream: HTTPStream, _ framing: Framing) {
        self.stream = stream
        switch framing {
        case .length(let length):
            (chunked, remaining, finished, declaredLength) = (false, length, length == 0, length)
        case .chunked:
            (chunked, remaining, finished, declaredLength) = (true, 0, false, nil)
        }
    }

    /// The next piece, or nil when the body is complete.
    func next() async throws -> Data? {
        if finished { return nil }
        if chunked && remaining == 0 {
            if readAnyChunk { _ = try await stream.readLine() } // the line break that closes the previous chunk
            let size = try await stream.readLine().split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces) }
            guard let size, let length = Int64(size, radix: 16), length >= 0 else { throw HTTPError.malformed }
            readAnyChunk = true
            if length == 0 {
                while try await !stream.readLine().isEmpty {} // trailers
                finished = true
                return nil
            }
            remaining = length
        }
        let data = try await stream.read(upTo: remaining)
        remaining -= Int64(data.count)
        if !chunked && remaining == 0 { finished = true }
        return data
    }

    func collect(limit: Int) async throws -> Data {
        var all = Data()
        while let part = try await next() {
            all.append(part)
            guard all.count <= limit else { throw HTTPError.tooLarge }
        }
        return all
    }

    func drain() async throws {
        while try await next() != nil {}
    }
}
