import Foundation
import Network
import Testing
@testable import Transfer

/// What any device on the network can make the phone read, keep and do (discovery::REQ-005, discovery::REQ-006,
/// ios-client::REQ-001/AC-09).
///
/// Not covered: the limit on the announcements answered at the same time, which nothing shows from outside, and that the
/// app goes on answering the user while a request of 30,000 files comes in or ends: a time that depends on the machine.
/// Measure that again when the way messages are held changes. How many files iOS lets the app have open on a phone, which
/// starts it with fewer than the simulator does.
struct PeerReadingTests {
    private func device(_ fields: String) throws -> DeviceInfo {
        try JSONDecoder().decode(DeviceInfo.self, from: Data(#"{"alias":"A","fingerprint":"F",\#(fields)}"#.utf8))
    }

    // discovery::REQ-006/AC-01, discovery::REQ-001/AC-03
    @Test(arguments: [
        ("1", 1), ("65535", 65535), ("0", nil), ("65536", nil), ("-1", nil), ("99999999999999999999", nil), ("1.5", nil),
        (#""53317""#, nil), ("null", nil)
    ] as [(String, Int?)])
    func aPortThatIsNoneReadsAsAbsent(_ stated: String, _ port: Int?) throws {
        #expect(try device(#""port":\#(stated)"#).port == port)
    }

    // discovery::REQ-006/AC-01
    @Test func aFieldOfAnotherTypeReadsAsAbsentAndALongTextIsCut() throws {
        let odd = try device(#""version":1,"deviceModel":[],"deviceType":"toaster","protocol":"ftp","download":"no","textsAlongsideFiles":1"#)
        #expect(odd == DeviceInfo(alias: "A", fingerprint: "F"))
        let long = String(repeating: "长", count: 129)
        let cut = try device(#""version":"\#(long)","deviceModel":"\#(long)","deviceType":"mobile""#)
        #expect(cut.version == String(repeating: "长", count: 128))
        #expect(cut.deviceModel == cut.version)
        #expect(cut.deviceType == "mobile")
        // One character of two code units, which the cut would split
        let split = try JSONDecoder().decode(
            DeviceInfo.self, from: Data(#"{"alias":"\#(String(repeating: "a", count: 127))👋","fingerprint":"F"}"#.utf8)
        )
        #expect(split.alias == String(repeating: "a", count: 127))
    }

    private func request(_ file: String, id: String = "f") throws -> PrepareUploadRequest {
        let body = #"{"info":{"alias":"A","fingerprint":"F"},"files":{"\#(id)":\#(file)}}"#
        return try JSONDecoder().decode(PrepareUploadRequest.self, from: Data(body.utf8))
    }

    private static func text(_ count: Int) -> String { #""\#(String(repeating: "x", count: count))""# }

    // discovery::REQ-006/AC-06
    @Test(arguments: [
        #"{"size":1}"#, #"{"fileName":1,"size":1}"#, #"{"fileName":"a"}"#, #"{"fileName":"a","size":-1}"#,
        #"{"fileName":"a","size":1.5}"#, #"{"fileName":"a","size":"1"}"#, #"{"fileName":"a","size":9007199254740992}"#,
        #"{"fileName":"a","size":9223372036854775807}"#, #"{"fileName":\#(text(4097)),"size":1}"#,
        #"{"fileName":"a","size":1,"sha256":\#(text(129))}"#, #"{"fileName":"a","size":1,"resumeKey":\#(text(129))}"#
    ])
    func aRequestWithAFileThatIsNoneIsRefused(_ file: String) {
        #expect(throws: DecodingError.self) { try request(file) }
    }

    @Test func aRequestWithATooLongIdIsRefused() throws {
        let file = #"{"fileName":"a","size":1}"#
        #expect(try request(file, id: String(repeating: "x", count: 1024)).files.count == 1)
        #expect(throws: DecodingError.self) { try request(file, id: String(repeating: "x", count: 1025)) }
    }

    // discovery::REQ-006/AC-06, AC-08
    @Test func aFileAtTheLimitsIsTakenAndWhatNothingDependsOnReadsAsAbsent() throws {
        let file = try #require(try request(#"""
        {"id":"other","fileName":\#(Self.text(4096)),"size":9007199254740991,"sha256":\#(Self.text(128)),"resumeKey":7,"fileType":\#(Self.text(129))}
        """#, id: "named").files["named"])
        #expect(file.id == "named")
        #expect(file.fileName.count == 4096)
        #expect(file.size == 9_007_199_254_740_991)
        #expect(file.sha256?.count == 128)
        #expect(file.resumeKey == nil)
        #expect(file.fileType == "")
    }

    @Test func aSumOfSizesStopsAtTheLargestNumber() {
        #expect([Int64](repeating: 9_007_199_254_740_991, count: 1025).total == .max)
        #expect([Int64(1), 2, 3].total == 6)
    }

    /// The memory of the larger bodies is given back as each is done with (discovery::REQ-005/AC-02)
    @Test func theLargerBodiesShareTheirMemory() throws {
        let bodies = BodyReading()
        for _ in 0..<4 { try bodies.take(LocalSend.maxFileList) }
        #expect(throws: HTTPError.noRoom) { try bodies.take(1) }
        bodies.give(LocalSend.maxFileList)
        try bodies.take(LocalSend.maxFileList)
    }

    // discovery::REQ-005/AC-05: with their connections, the app has room for the files it writes
    @Test func theAppCanHaveAsManyFilesOpenAsItsConnectionsNeed() {
        // As iOS starts an app
        var limit = rlimit()
        getrlimit(RLIMIT_NOFILE, &limit)
        limit.rlim_cur = 256
        setrlimit(RLIMIT_NOFILE, &limit)
        #expect(OpenFiles.connections(upTo: LocalSend.maxConnections) == LocalSend.maxConnections)
        getrlimit(RLIMIT_NOFILE, &limit)
        #expect(limit.rlim_cur > LocalSend.maxConnections + 256)
    }
}

/// How the devices of a long list take turns (ios-client::REQ-001/AC-04)
@MainActor
struct SlotsTests {
    @Test func aFewRunAtATimeAndWhatIsToGoFirstDoes() async throws {
        let slots = Slots(2)
        var began: [String] = [], going: [String: CheckedContinuation<Void, Never>] = [:]
        let runs = [("a", false), ("b", false), ("c", false), ("d", false), ("e", true)]
        for (name, first) in runs {
            Task {
                await slots.run(first: first) {
                    began.append(name)
                    await withCheckedContinuation { going[name] = $0 }
                }
            }
            try await settle()
        }
        #expect(began == ["a", "b"])
        for next in ["e", "c", "d"] {
            going.removeValue(forKey: try #require(began.first { going[$0] != nil }))?.resume()
            try await until("the next") { began.last == next }
            #expect(going.count <= 2)
        }
        going.values.forEach { $0.resume() }
    }
}

/// Requests that wait until the test lets them be answered
@MainActor
final class Gate {
    private(set) var came = 0
    private var held: [CheckedContinuation<Void, Never>] = []
    private var isOpen = false

    func pass() async {
        came += 1
        if !isOpen { await withCheckedContinuation { held.append($0) } }
    }

    func open() {
        isOpen = true
        held.forEach { $0.resume() }
        held = []
    }
}

/// The server's and the client's limits over real connections
@MainActor
@Suite(.serialized)
struct PeerConnectionLimitTests {
    /// A server that answers every request, reading its body as one of 64 KB at most
    private func withServer(
        maxConnections: Int = LocalSend.maxConnections, bodies: BodyReading = BodyReading(),
        answer: @escaping HTTPServer.Handler = { request in
            do { return try await request.body.whole(upTo: LocalSend.maxSmallBody) { .message(200, "\($0.count)") } } catch {
                return .message(418, "\(error)")
            }
        }, _ body: (PeerAddress, String) async throws -> Void
    ) async throws {
        let identity = try Identity.loadOrCreate()
        let server = HTTPServer(identity: identity.secIdentity, maxConnections: maxConnections, bodies: bodies, handler: answer)
        let port = try await server.start(port: 54_617)
        defer { server.stop() }
        try await body(PeerAddress(host: "127.0.0.1", port: port), identity.fingerprint)
    }

    /// What comes back on `connection` first, or nil when it is closed instead
    private func reply(on connection: NWConnection, to text: String = "") async -> String? {
        if !text.isEmpty { connection.send(content: Data(text.utf8), completion: .idempotent) }
        return await withCheckedContinuation { reply in
            connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { data, _, _, _ in
                reply.resume(returning: data.map { String(decoding: $0, as: UTF8.self) })
            }
        }
    }

    // discovery::REQ-005/AC-05
    @Test func oneConnectionTooManyTakesThePlaceOfTheOneThatRestedLongest() async throws {
        let gate = Gate()
        try await withServer(maxConnections: 2, answer: { request in
            if request.path == "/held" { await gate.pass() }
            return .message(200, "")
        }) { address, _ in
            let ask = "GET / HTTP/1.1\r\n\r\n", askHeld = "GET /held HTTP/1.1\r\n\r\n"
            // One that never asks anything, and one that asked
            let silent = rawConnection(to: address.port)
            try await until("the silent one") { silent.state == .ready }
            let one = rawConnection(to: address.port)
            #expect(await reply(on: one, to: ask) != nil)
            let two = rawConnection(to: address.port)
            #expect(await reply(on: two, to: ask) != nil)
            #expect(await reply(on: silent) == nil)
            // Those there is a request of stay, and with only such ones there is no room
            async let first = reply(on: one, to: askHeld)
            async let second = reply(on: two, to: askHeld)
            try await until("the requests") { gate.came == 2 }
            #expect(await reply(on: rawConnection(to: address.port), to: ask) == nil)
            gate.open()
            #expect(await first != nil)
            #expect(await second != nil)
            // One that closes makes room
            one.cancel()
            try await settle()
            let three = rawConnection(to: address.port)
            #expect(await reply(on: three, to: ask) != nil)
            #expect(await reply(on: two, to: ask) != nil)
            [two, three].forEach { $0.cancel() }
        }
    }

    // discovery::REQ-005/AC-01, AC-02
    @Test func aBodyThatCannotBeReadIsAnsweredWithWhy() async throws {
        let stub = try StubReceiver(statesMarker: true)
        let routes = PeerServer(receiveDirectory: FileManager.default.temporaryDirectory)
        routes.delegate = stub
        // Room for one of the requests below and not for two
        let bodies = BodyReading(time: 3, together: 200_000)
        try await withServer(bodies: bodies, answer: { await routes.handle($0) }) { address, _ in
            func post(_ path: String, _ length: Int, _ sent: Int) -> (NWConnection, String) {
                let head = "POST \(path) HTTP/1.1\r\nContent-Length: \(length)\r\n\r\n"
                return (rawConnection(to: address.port), head + String(repeating: " ", count: sent))
            }
            func status(_ post: (NWConnection, String)) async -> String? {
                await reply(on: post.0, to: post.1)?.split(separator: " ").dropFirst().first.map(String.init)
            }
            #expect(await status(post(LocalSend.register, LocalSend.maxSmallBody + 1, 0)) == "413")
            #expect(await status(post(LocalSend.prepareUpload, LocalSend.maxFileList + 1, 0)) == "413")
            // The first takes most of the memory there is for all of them, and never ends
            let slow = post(LocalSend.prepareUpload, 150_000, 140_000)
            async let late = status(slow)
            try await until("the slow one") {
                let isFree = (try? bodies.take(100_000)) != nil
                if isFree { bodies.give(100_000) }
                return !isFree
            }
            #expect(await status(post(LocalSend.prepareUpload, 150_000, 150_000)) == "503")
            #expect(await status(post(LocalSend.register, LocalSend.maxSmallBody, LocalSend.maxSmallBody)) == "400")
            #expect(await late == "408")
            // What it took is there again: the list is read, and is none. It takes no more than its length, also when it
            // comes in pieces.
            let (connection, start) = post(LocalSend.prepareUpload, 150_000, 70_000)
            for piece in [start, String(repeating: " ", count: 65_000)] {
                try await connection.write(Data(piece.utf8))
                try await Task.sleep(for: .milliseconds(100))
            }
            #expect(await status((connection, String(repeating: " ", count: 15_000))) == "400")
        }
    }

    // discovery::REQ-005/AC-02
    @Test func aBodyThatTakesTooLongIsRefused() async throws {
        try await withServer(bodies: BodyReading(time: 0.3)) { address, _ in
            let connection = rawConnection(to: address.port)
            let answer = await reply(on: connection, to: "POST / HTTP/1.1\r\nContent-Length: 3\r\n\r\na")
            #expect(answer?.contains("late") == true)
            connection.cancel()
        }
    }

    /// Small chunks, some of them with the start of the next request behind them, arrive as the body they make up
    @Test func aBodyInSmallChunksArrivesWholeAndTheNextRequestIsRead() async throws {
        try await withServer { address, _ in
            let connection = rawConnection(to: address.port)
            let chunks = String(repeating: "1\r\na\r\n", count: 5000) + "0\r\n\r\n"
            let head = "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n"
            var answers = await reply(on: connection, to: head + chunks + "GET / HTTP/1.1\r\n\r\n") ?? ""
            // Both can come at once
            while !answers.contains(#""0""#), let more = await reply(on: connection) { answers += more }
            #expect(answers.contains(#""5000""#))
            #expect(answers.contains(#""0""#))
            connection.cancel()
        }
    }

    private let own = DeviceInfo(alias: "Client", fingerprint: "AA:BB", port: 2, protocol: "https")

    private nonisolated static let described = Data(#"{"alias":"A","fingerprint":"AA"}"#.utf8)

    // discovery::REQ-005/AC-04: a packed answer stays packed, however much is in it
    @Test func anAnswerThatComesPackedIsNone() async throws {
        let packed = try #require(Data(base64Encoded: "H4sIAAAAAAACE6tWSszJTCxWslJyVNJRSsvMS08tKijKzCsBiTgq1QIAhFfXxCAAAAA="))
        for (headers, body) in [(["Content-Encoding": "gzip"], packed), ([:], Self.described)] {
            try await withServer(answer: { _ in HTTPResponse(status: 200, body: body, headers: headers) }) { address, fingerprint in
                let answer = try? await PeerClient().register(at: address, fingerprint: fingerprint, as: own)
                #expect(answer?.alias == (headers.isEmpty ? "A" : nil))
            }
        }
    }

    // discovery::REQ-005/AC-04
    @Test func anAnswerWithALongHeadFailsTheRequest() async throws {
        try await withServer(answer: { _ in
            HTTPResponse(status: 200, body: Self.described, headers: ["X-Long": String(repeating: "x", count: 100_000)])
        }) { address, fingerprint in
            await #expect(throws: SendFailure.network) { try await PeerClient().register(at: address, fingerprint: fingerprint, as: own) }
        }
    }

    /// What HTTP/1.1 lets a peer answer: another head first, a body in chunks, and one that ends with the connection
    @Test(arguments: [
        "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: 32\r\n\r\nBODY",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n20\r\nBODY\r\n0\r\n\r\n", "HTTP/1.1 200\r\n\r\nBODY"
    ])
    func anAnswerIsReadHoweverItsEndIsTold(_ answer: String) async throws {
        let text = answer.replacingOccurrences(of: "BODY", with: String(decoding: Self.described, as: UTF8.self))
        try await withRawPeer({ connection in
            // Closed with something unread, the connection would break
            try await HTTPStream(connection, BodyReading()).nextRequest(remoteIP: "")?.body.drain()
            // In two pieces, the first ending within the head
            try await connection.write(Data(text.utf8.prefix(20)))
            try await Task.sleep(for: .milliseconds(30))
            try await connection.write(Data(text.utf8.dropFirst(20)))
            connection.cancel()
        }) { address, fingerprint in
            let info = try await PeerClient().register(at: address, fingerprint: fingerprint, as: own)
            #expect(info.alias == "A")
        }
    }

    /// The requests of a send go one after the other over the connections there are
    @Test func theFilesOfASendShareTheirConnections() async throws {
        let connections = Gate()
        connections.open()
        let answer = PrepareUploadResponse(sessionId: "s", files: Dictionary(uniqueKeysWithValues: (0..<50).map { ("\($0)", "token") }), resume: [:])
        try await withRawPeer({ connection in
            await connections.pass()
            let stream = HTTPStream(connection, BodyReading())
            while let request = try await stream.nextRequest(remoteIP: "") {
                try await request.body.drain()
                try await stream.send(request.path == LocalSend.prepareUpload ? .json(answer) : HTTPResponse(status: 200))
            }
        }) { address, fingerprint in
            let files = try (0..<50).map { OutgoingFile(id: "\($0)", url: try OutgoingFiles.create(named: "f", Data(count: 1000 * $0))) }
            let result = try await PeerClient().sendFiles(files, to: address, fingerprint: fingerprint, as: own) { _, _ in }
            #expect(result == .done)
            // 52 requests; one whose answer is there before its body is known to be out leaves no connection to the next
            #expect((1...25).contains(connections.came))
        }
    }

    /// A peer may close a connection between two requests without having said so; one that refuses a file may do so even as
    /// the next one goes out
    @Test(arguments: [LocalSend.prepareUpload, LocalSend.upload])
    func aConnectionThePeerClosesTakesNoOtherFileWithIt(after last: String) async throws {
        let isUpload = last == LocalSend.upload
        let answer = PrepareUploadResponse(sessionId: "s", files: Dictionary(uniqueKeysWithValues: (0..<12).map { ("\($0)", "token") }))
        try await withRawPeer({ connection in
            let stream = HTTPStream(connection, BodyReading())
            while let request = try await stream.nextRequest(remoteIP: "") {
                try await request.body.drain()
                let refuses = isUpload && request.query["fileId"] == "0"
                try await stream.send(
                    request.path == LocalSend.prepareUpload ? .json(answer) : HTTPResponse(status: refuses ? 500 : 200)
                )
                if refuses { _ = try await stream.nextRequest(remoteIP: "") }
                if refuses || !isUpload && request.path == last { return connection.cancel() }
            }
        }) { address, fingerprint in
            let files = try (0..<12).map { OutgoingFile(id: "\($0)", url: try OutgoingFiles.create(named: "f", Data(count: 1000))) }
            let result = try await PeerClient().sendFiles(
                files, to: address, fingerprint: fingerprint, as: own, accepted: { _ in try? await Task.sleep(for: .milliseconds(200)) }
            ) { _, _ in }
            var failed: [String: FileOutcome] = [:]
            if case .stopped(_, let ends) = result { failed = ends.mapValues(\.outcome).filter { $0.value != .done } }
            #expect(failed == (isUpload ? ["0": .failed(.peerError)] : [:]))
        }
    }

    /// The certificate is looked at on every connection, also on one to a peer that was the right one before
    @Test func anotherPeerAtTheSameAddressIsRefused() async throws {
        for expected in [true, false] {
            let other = try Identity.loadOrCreate(tag: Data("com.aloongplanet.transfer.ios.tests.other".utf8), label: "Transfer test other")
            let own = try Identity.loadOrCreate()
            let server = HTTPServer(identity: (expected ? own : other).secIdentity) { _ in HTTPResponse(status: 200, body: Self.described) }
            let port = try await server.start(port: 54_817)
            defer { server.stop() }
            let address = PeerAddress(host: "127.0.0.1", port: port)
            let outcome = await Task { try await PeerClient().register(at: address, fingerprint: own.fingerprint, as: self.own) }.result
            switch outcome {
            case .success: #expect(expected)
            case .failure(let error): #expect(!expected && error as? SendFailure == .certificate)
            }
        }
    }

    // ios-client::REQ-001/AC-04: a device whose answer never ends keeps the phone no longer than one that does not answer,
    // also when it leaves open where that end is
    @Test(arguments: ["Content-Length: 60000\r\n", ""])
    func aDeviceThatAnswersBitByBitCountsAsNotThere(_ length: String) async throws {
        try await withRawPeer({ connection in
            try await connection.write(Data("HTTP/1.1 200 OK\r\n\(length)\r\n".utf8) + Self.described)
            for _ in 0..<50 {
                try await connection.write(Data(" ".utf8))
                try await Task.sleep(for: .milliseconds(200))
            }
        }) { address, fingerprint in
            let start = ContinuousClock.now
            await #expect(throws: SendFailure.timeout) { try await PeerClient().register(at: address, fingerprint: fingerprint, as: own) }
            #expect(start.duration(to: .now) < .seconds(LocalSend.registerTimeout + 3))
        }
    }

    /// A peer that refuses a file answers before the file is over, and need not read it
    @Test func anAnswerThatComesWhileTheFileStillGoesOutIsTheAnswer() async throws {
        let url = try OutgoingFiles.create(named: "large", Data(count: 60_000_000))
        try await withRawPeer({ try await $0.write(Data("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n".utf8)) }) { address, fingerprint in
            let connection = HTTPConnection(to: address, expecting: fingerprint)
            let answer = try await connection.run("POST", "/", .file(url, from: 0, count: 60_000_000), within: .silence(5))
            #expect(answer.status == 403)
        }
    }

    // ADR-0020: the limit is on the time without a byte, however long the whole file takes
    @Test func aFileThePeerTakesInPartsArrives() async throws {
        // More than the 15 MB or so that are on their way on this machine while the peer takes none
        let part = 1 << 24, count = Int64(4 * part - 1)
        let url = try OutgoingFiles.create(named: "large") {
            try Data().write(to: $0)
            let file = try FileHandle(forWritingTo: $0)
            try file.truncate(atOffset: UInt64(count))
            try file.close()
        }
        try await withRawPeer({ connection in
            let stream = HTTPStream(connection, BodyReading())
            let body = try await stream.nextRequest(remoteIP: "")?.body
            var taken = 0
            while let piece = try await body?.next() {
                taken += piece.count
                if taken / part > (taken - piece.count) / part { try await Task.sleep(for: .seconds(1)) }
            }
            try await stream.send(HTTPResponse(status: 200))
        }) { address, fingerprint in
            let connection = HTTPConnection(to: address, expecting: fingerprint), start = ContinuousClock.now
            let answer = try await connection.run("POST", "/", .file(url, from: 0, count: count), within: .silence(2))
            #expect(answer.status == 200)
            #expect(start.duration(to: .now) > .seconds(3))
            connection.close()
        }
    }

    // ADR-0020
    @Test func aFileThePeerTakesNoMoreOfTimesOut() async throws {
        let url = try OutgoingFiles.create(named: "large", Data(count: 60_000_000))
        try await withRawPeer({ _ in }) { address, fingerprint in
            let connection = HTTPConnection(to: address, expecting: fingerprint)
            await #expect(throws: SendFailure.timeout) {
                try await connection.run("POST", "/", .file(url, from: 0, count: 60_000_000), within: .silence(0.5))
            }
        }
    }

    /// The phone can leave the network between the two requests of a text, or before a request has begun
    @Test func leavingTheNetworkEndsWhatIsOnItsWay() async throws {
        let gate = Gate()
        try await withServer(answer: { request in
            if request.path == LocalSend.info { await gate.pass() }
            return HTTPResponse(status: request.path == LocalSend.info ? 200 : 204)
        }) { address, fingerprint in
            let client = PeerClient(isOnLAN: { true })
            let text = Task { [own] in try await client.sendText("hi", to: address, fingerprint: fingerprint, as: own) }
            try await until("the first request") { gate.came == 1 }
            client.reset()
            await #expect(throws: SendFailure.network) { try await text.value }
            gate.open()
            // Another one goes
            try await client.sendText("hi", to: address, fingerprint: fingerprint, as: own)
            let ended = HTTPConnection(to: address, expecting: fingerprint)
            ended.end(.network)
            await #expect(throws: SendFailure.network) { try await ended.run("GET", "/", within: .total(5)) }
        }
    }

    // transfer-chat::REQ-018/AC-05
    @Test func filesToAReceiverThatIsGoneEndTogether() async throws {
        let identity = try Identity.loadOrCreate()
        let connections = Gate()
        let server = HTTPServer(identity: identity.secIdentity) { request in
            guard request.path == LocalSend.prepareUpload else { return HTTPResponse(status: 200) }
            let files = Dictionary(uniqueKeysWithValues: (0..<20).map { ("\($0)", "token") })
            return .json(PrepareUploadResponse(sessionId: "s", files: files, resume: [:]))
        }
        let port = try await server.start(port: 54_617)
        let files = try (0..<20).map { OutgoingFile(id: "\($0)", url: try OutgoingFiles.create(named: "f", Data(count: 10))) }
        let result = try await PeerClient().sendFiles(
            files, to: PeerAddress(host: "127.0.0.1", port: port), fingerprint: identity.fingerprint, as: own,
            // Something that is no peer has its place by the time the files go out
            accepted: { _ in
                server.stop()
                try? await self.takePlace(of: port) { Task { @MainActor in await connections.pass() } }
            }
        ) { _, _ in }
        connections.open()
        guard case .stopped(_, let ends) = result else {
            Issue.record("not stopped: \(result)")
            return
        }
        #expect(ends.count == 20)
        #expect(ends.values.allSatisfy { $0.outcome == .waiting })
        // Others begin as the first ones end
        #expect((1..<2 * PeerClient.filesAtATime).contains(connections.came))
    }

    /// Listens on `port` once the listener that is closing has let go of it, and closes every connection that comes
    private nonisolated func takePlace(of port: Int, _ came: @escaping @Sendable () -> Void) async throws {
        while true {
            let listener = try NWListener(using: .tcp, on: .init(rawValue: UInt16(port))!)
            listener.newConnectionHandler = { connection in
                came()
                connection.cancel()
            }
            listener.start(queue: .global())
            while listener.state == .setup { try await Task.sleep(for: .milliseconds(5)) }
            if listener.state == .ready { return }
            listener.cancel()
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    // discovery::REQ-005/AC-04
    @Test func aLargerAnswerThanThereIsFailsTheRequest() async throws {
        try await withServer(answer: { request in
            // The question whether the peer is there is answered as it should be
            if request.path == LocalSend.info { return HTTPResponse(status: 200) }
            let most = request.path == LocalSend.prepareUpload ? LocalSend.maxFileList : LocalSend.maxSmallBody
            return HTTPResponse(status: 200, body: Data(count: most + 1_000_000))
        }) { address, fingerprint in
            let client = PeerClient()
            await #expect(throws: SendFailure.network) { try await client.register(at: address, fingerprint: fingerprint, as: own) }
            let file = OutgoingFile(id: "f", url: try OutgoingFiles.create(named: "f", Data(count: 10)))
            await #expect(throws: SendFailure.network) {
                try await client.sendFiles([file], to: address, fingerprint: fingerprint, as: own) { _, _ in }
            }
            let outcome = await client.linked(to: address, fingerprint) {
                await client.sendRest(of: file.url, .init(link: $0, session: "s"), fileId: "f", token: "t", from: 0) { _ in }
            }
            #expect(outcome == .waiting)
        }
    }
}
