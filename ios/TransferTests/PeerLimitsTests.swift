import Foundation
import Network
import Testing
@testable import Transfer

/// What any device on the network can make the phone read, keep and do (discovery::REQ-005, discovery::REQ-006,
/// ios-client::REQ-001/AC-09).
///
/// Not covered: the limits on the devices looked for and on the announcements answered at the same time, which nothing
/// shows from outside, and that the app goes on answering the user while a request of 30,000 files comes in: a time that
/// depends on the machine. Measure that again when the way messages are held changes.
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
    @Test func oneConnectionTooManyIsClosedUnanswered() async throws {
        try await withServer(maxConnections: 2) { address, _ in
            let ask = "GET / HTTP/1.1\r\n\r\n"
            let (one, two) = (rawConnection(to: address.port), rawConnection(to: address.port))
            #expect(await reply(on: one, to: ask) != nil)
            #expect(await reply(on: two, to: ask) != nil)
            #expect(await reply(on: rawConnection(to: address.port), to: ask) == nil)
            // The ones that are open go on, and one that closes makes room
            #expect(await reply(on: two, to: ask) != nil)
            one.cancel()
            var tries = 0
            while await reply(on: rawConnection(to: address.port), to: ask) == nil, tries < 100 {
                tries += 1
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(tries < 100)
            two.cancel()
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

    // discovery::REQ-005/AC-04
    @Test func aLargerAnswerThanThereIsFailsTheRequest() async throws {
        try await withServer(answer: { request in
            // The question whether the peer is there is answered as it should be
            if request.path == LocalSend.info { return HTTPResponse(status: 200) }
            let most = request.path == LocalSend.prepareUpload ? LocalSend.maxFileList : LocalSend.maxSmallBody
            return HTTPResponse(status: 200, body: Data(count: most + 1_000_000))
        }) { address, fingerprint in
            let client = PeerClient(), own = DeviceInfo(alias: "Client", fingerprint: "AA:BB", port: 2, protocol: "https")
            await #expect(throws: SendFailure.network) { try await client.register(at: address, fingerprint: fingerprint, as: own) }
            let file = OutgoingFile(id: "f", url: try OutgoingFiles.create(named: "f", Data(count: 10)))
            await #expect(throws: SendFailure.network) {
                try await client.sendFiles([file], to: address, fingerprint: fingerprint, as: own) { _, _ in }
            }
            let target = PeerClient.Target(address: address, fingerprint: fingerprint, session: "s")
            #expect(await client.sendRest(of: file.url, target, fileId: "f", token: "t", from: 0) { _ in } == .waiting)
        }
    }
}
