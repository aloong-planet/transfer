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
    private struct Open {
        let connection: NWConnection
        /// Since when no request of it is being answered, as a place in the order of such moments; nil while one is
        var restsSince: Int?
    }
    private var connections: [ObjectIdentifier: Open] = [:]
    private var rests = 0
    private let maxConnections: Int
    private let bodies: BodyReading
    /// Called when a running listener dies, which iOS does to listening sockets around suspension
    var onFailure: (@Sendable () -> Void)?

    init(
        identity: SecIdentity, maxConnections: Int = LocalSend.maxConnections, bodies: BodyReading = BodyReading(),
        handler: @escaping Handler
    ) {
        self.identity = identity
        self.maxConnections = OpenFiles.connections(upTo: maxConnections)
        self.bodies = bodies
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
            return (self.listener, connections.values.map(\.connection))
        }
        listener?.cancel()
        open.forEach { $0.cancel() }
    }

    private func serve(_ connection: NWConnection) {
        guard case .hostPort(let host, _) = connection.endpoint else { return connection.cancel() }
        // An address can carry its interface ("192.168.3.5%en0")
        let remoteIP = String("\(host)".split(separator: "%").first ?? "")
        let id = ObjectIdentifier(connection)
        guard takes(connection, id) else { return connection.cancel() }
        connection.start(queue: queue)
        Task { [handler, bodies, weak self] in
            let stream = HTTPStream(connection, bodies)
            while let request = try? await stream.nextRequest(remoteIP: remoteIP) {
                self?.setRests(id, false)
                let response = await handler(request)
                // Also while the peer takes its time with the answer or with what is left of the body
                self?.setRests(id, true)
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

    /// Whether there is room for one more connection. When there is none, the one that has rested longest goes for it: one
    /// device could otherwise keep all the others out with connections it does nothing with (discovery::REQ-005/AC-05).
    private func takes(_ connection: NWConnection, _ id: ObjectIdentifier) -> Bool {
        let (isTaken, gone): (Bool, NWConnection?) = lock.withLock {
            var gone: NWConnection?
            if connections.count >= maxConnections {
                let resting = connections.lazy.compactMap { id, open in open.restsSince.map { (id: id, since: $0) } }
                guard let longest = resting.min(by: { $0.since < $1.since }) else { return (false, nil) }
                gone = connections.removeValue(forKey: longest.id)?.connection
            }
            rests += 1
            connections[id] = Open(connection: connection, restsSince: rests)
            return (true, gone)
        }
        gone?.cancel()
        return isTaken
    }

    private func setRests(_ id: ObjectIdentifier, _ isResting: Bool) {
        lock.withLock {
            rests += 1
            connections[id]?.restsSince = isResting ? rests : nil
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

/// The files the app can have open at a time, connections among them
enum OpenFiles {
    /// Left for the app's own files and for its connections to other devices
    private static let spare = 512

    /// How many connections the app can hold, `most` at most. iOS starts an app with room for few open files, 256, so more
    /// is asked for first; without it, too many connections would leave none for the file being received.
    static func connections(upTo most: Int) -> Int {
        var limit = rlimit()
        guard getrlimit(RLIMIT_NOFILE, &limit) == 0 else { return min(most, 128) }
        let wanted = rlim_t(most + spare)
        if limit.rlim_cur < wanted {
            var raised = limit
            raised.rlim_cur = min(wanted, limit.rlim_max)
            if setrlimit(RLIMIT_NOFILE, &raised) == 0 { limit = raised }
        }
        let files = Int(clamping: limit.rlim_cur)
        return min(most, files - min(spare, files / 2))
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
    /// The body has not arrived whole in its time
    case late
    /// Other bodies hold the memory there is for them
    case noRoom
}

/// What the bodies being read whole may take: each its time, and the larger ones their memory together
/// (discovery::REQ-005/AC-02)
final class BodyReading: @unchecked Sendable {
    fileprivate let time: TimeInterval
    private let together: Int
    private let lock = NSLock()
    private var held = 0

    init(time: TimeInterval = LocalSend.bodyTime, together: Int = LocalSend.maxBodiesTogether) {
        (self.time, self.together) = (time, together)
    }

    func take(_ bytes: Int) throws {
        try lock.withLock {
            guard held + bytes <= together else { throw HTTPError.noRoom }
            held += bytes
        }
    }

    func give(_ bytes: Int) { lock.withLock { held -= bytes } }
}

extension NWConnection {
    /// Returns once the bytes are on their way, which a peer that takes none puts off
    func write(_ data: Data) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            send(content: data, completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            })
        }
    }
}

/// The bytes of one connection, read in order by one task.
final class HTTPStream: @unchecked Sendable {
    private let connection: NWConnection
    fileprivate let bodies: BodyReading
    private var buffer = Data()
    /// How many bytes of `buffer` have been handed out: they go when more arrive, so that small pieces do not each move
    /// what is behind them
    private var used = 0
    /// When a body read whole has to be there
    fileprivate var deadline: DispatchTime?
    /// Called whenever bytes arrive
    var onBytes: (() -> Void)?
    /// What was waited for before the next answer was
    private var ahead: Task<Bool, Error>?
    private static let maxHead = 16 * 1024

    init(_ connection: NWConnection, _ bodies: BodyReading) {
        self.connection = connection
        self.bodies = bodies
    }

    /// Begins to wait for the next answer before there is a request for it, which shows when the peer closes the connection
    /// meanwhile: `came` is called once anything has come, or nothing will. All that came before has to be read.
    func readAhead(_ came: @escaping @Sendable () -> Void) {
        ahead = Task {
            defer { came() }
            return try await fill(idle: nil, upTo: Self.maxHead)
        }
    }

    /// The next head, its first line apart from its fields, whose names are in lower case; nil when the peer has closed the
    /// connection
    private func nextHead() async throws -> (start: String, headers: [String: String])? {
        if let ahead {
            self.ahead = nil
            guard try await ahead.value else { return nil }
        }
        var head: Data?
        while head == nil {
            if let end = buffer.range(of: Data("\r\n\r\n".utf8), in: used..<buffer.count) {
                guard end.lowerBound - used <= Self.maxHead else { throw HTTPError.tooLarge }
                head = Data(buffer[used..<end.lowerBound])
                used = end.upperBound
            } else {
                guard buffer.count - used < Self.maxHead else { throw HTTPError.tooLarge }
                // Kept-alive connections may rest between requests for as long as the peer keeps them
                guard try await fill(idle: nil, upTo: Self.maxHead) else { return nil }
            }
        }
        let lines = String(decoding: head!, as: UTF8.self).components(separatedBy: "\r\n")
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        return (lines[0], headers)
    }

    /// How the end of the body behind a head is told; nil when the head does not say
    private static func framing(_ headers: [String: String]) throws -> HTTPBody.Framing? {
        if headers["transfer-encoding"]?.lowercased().contains("chunked") == true { return .chunked }
        guard let text = headers["content-length"] else { return nil }
        guard let length = Int64(text), length >= 0 else { throw HTTPError.malformed }
        return .length(length)
    }

    /// The answer to the request made on this connection, with a body of `limit` bytes at most
    func answer(toHead: Bool, upTo limit: Int) async throws -> HTTPAnswer {
        while true {
            guard let (start, headers) = try await nextHead() else { throw HTTPError.closed }
            let line = start.split(separator: " ")
            guard line.count > 1, line[0].hasPrefix("HTTP/1."), let status = Int(line[1]) else { throw HTTPError.malformed }
            // Only the one after these is the answer
            if (100..<200).contains(status) { continue }
            var all = Data(), endsWithConnection = false
            if !toHead, status != 204, status != 304 {
                let framing = try Self.framing(headers)
                endsWithConnection = framing == nil
                let body = HTTPBody(self, framing ?? .untilClosed)
                while let part = try await body.next() {
                    guard all.count + part.count <= limit else { throw HTTPError.tooLarge }
                    all.append(part)
                }
            }
            let staysOpen = line[0] == "HTTP/1.1" && headers["connection"]?.lowercased() != "close" && !endsWithConnection
            // More than the answer is no answer to anything
            return HTTPAnswer(status: status, headers: headers, body: all, keepsConnection: staysOpen && used == buffer.count)
        }
    }

    /// The next request, or nil when the peer has closed the connection between requests.
    func nextRequest(remoteIP: String) async throws -> HTTPRequest? {
        guard let (line, headers) = try await nextHead() else { return nil }
        let start = line.split(separator: " ")
        guard start.count == 3, let url = URLComponents(string: String(start[1])) else { throw HTTPError.malformed }
        let framing = try Self.framing(headers) ?? .length(0)
        if headers["expect"]?.lowercased() == "100-continue" {
            try await connection.write(Data("HTTP/1.1 100 Continue\r\n\r\n".utf8))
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
        try await connection.write(Data((head + "\r\n").utf8) + response.body)
    }

    /// Up to `limit` bytes that have arrived, waiting for at least one. Throws when the connection ends first.
    fileprivate func read(upTo limit: Int64) async throws -> Data {
        if used == buffer.count {
            guard try await fill(idle: LocalSend.sessionIdle) else { throw HTTPError.closed }
        }
        let end = Int64(buffer.count - used) <= limit ? buffer.count : used + Int(limit)
        if used == 0, end == buffer.count {
            defer { buffer = Data() }
            return buffer
        }
        defer { used = end }
        return Data(buffer[used..<end])
    }

    fileprivate func readLine() async throws -> String {
        while true {
            if let end = buffer.range(of: Data("\r\n".utf8), in: used..<buffer.count) {
                defer { used = end.upperBound }
                return String(decoding: buffer[used..<end.lowerBound], as: UTF8.self)
            }
            guard buffer.count - used < Self.maxHead else { throw HTTPError.tooLarge }
            guard try await fill(idle: LocalSend.sessionIdle) else { throw HTTPError.closed }
        }
    }

    /// Appends what arrives next; false at the end of the stream. With `idle`, gives up on a connection that stays
    /// silent that long: the time between bytes, never the length of the transfer (ADR-0020). Throws at the `deadline`,
    /// which then stands instead: a connection that is given up gets no answer.
    private func fill(idle: TimeInterval?, upTo most: Int = 256 * 1024) async throws -> Bool {
        let connection = self.connection
        let watchdog = (deadline == nil ? idle : nil).map { seconds in
            let item = DispatchWorkItem { connection.cancel() }
            DispatchQueue.global().asyncAfter(deadline: .now() + seconds, execute: item)
            return item
        }
        defer { watchdog?.cancel() }
        if let deadline, deadline <= .now() { throw HTTPError.late }
        var late: DispatchWorkItem?
        defer { late?.cancel() }
        let data: Data? = try await withCheckedThrowingContinuation { continuation in
            let once = Once()
            if let deadline {
                let item = DispatchWorkItem { if once.claim() { continuation.resume(throwing: HTTPError.late) } }
                DispatchQueue.global().asyncAfter(deadline: deadline, execute: item)
                late = item
            }
            connection.receive(minimumIncompleteLength: 1, maximumLength: most) { data, _, _, error in
                guard once.claim() else { return }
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
        if used > 0 {
            buffer = Data(buffer[used...])
            used = 0
        }
        buffer.append(data)
        onBytes?()
        return true
    }
}

/// The body of one request or answer, handed out piece by piece as it arrives.
final class HTTPBody: @unchecked Sendable {
    enum Framing {
        case length(Int64)
        case chunked
        /// All that comes until the peer closes the connection
        case untilClosed
    }

    private let stream: HTTPStream
    private let chunked: Bool
    private let endsWithConnection: Bool
    /// Bytes left of the body, or of the current chunk when chunked
    private var remaining: Int64
    private var finished: Bool
    private var readAnyChunk = false
    /// The length the peer declared, if any
    let declaredLength: Int64?

    init(_ stream: HTTPStream, _ framing: Framing) {
        self.stream = stream
        switch framing {
        case .length(let length):
            (chunked, endsWithConnection, remaining, finished, declaredLength) = (false, false, length, length == 0, length)
        case .chunked:
            (chunked, endsWithConnection, remaining, finished, declaredLength) = (true, false, 0, false, nil)
        case .untilClosed:
            (chunked, endsWithConnection, remaining, finished, declaredLength) = (false, true, .max, false, nil)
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
        let data: Data
        do { data = try await stream.read(upTo: remaining) } catch HTTPError.closed where endsWithConnection {
            finished = true
            return nil
        }
        remaining -= Int64(data.count)
        if !chunked && remaining == 0 { finished = true }
        return data
    }

    /// Reads the whole body, of `limit` bytes at most, and hands it to `use` (discovery::REQ-005/AC-01, AC-02)
    func whole<T>(upTo limit: Int, _ use: (Data) async throws -> T) async throws -> T {
        if let declaredLength, declaredLength > limit { throw HTTPError.tooLarge }
        var all = Data(), room = 0, taken = 0
        defer { stream.bodies.give(taken) }
        stream.deadline = .now() + stream.bodies.time
        defer { stream.deadline = nil }
        while let part = try await next() {
            let needed = all.count + part.count
            guard needed <= limit else { throw HTTPError.tooLarge }
            if needed > room {
                // No more than a small body may have, until it is larger: a small one is always read
                let most = min(declaredLength.map(Int.init) ?? limit, needed > LocalSend.maxSmallBody ? limit : LocalSend.maxSmallBody)
                room = min(most, max(needed, 2 * room))
                if room > LocalSend.maxSmallBody {
                    try stream.bodies.take(room - taken)
                    taken = room
                }
                all.reserveCapacity(room)
            }
            all.append(part)
        }
        stream.deadline = nil
        return try await use(all)
    }

    func drain() async throws {
        while try await next() != nil {}
    }
}
