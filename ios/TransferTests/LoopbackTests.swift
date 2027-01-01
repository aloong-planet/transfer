import CryptoKit
import Foundation
import Testing
@testable import Transfer

/// The server and the client against each other over real TLS on this machine.
///
/// Not covered: that a file going on from the bytes held does no work in proportion to them before it reads the body,
/// which for a large file took the session's idle time (ADR-0020). Seen only with a held part of a gigabyte or more and
/// the clock moved during that work, too heavy to run each time; check it again that way when the upload path changes.
/// Nor a write that fails, as on a full disk (transfer-chat section C): the file is to fail alone and its bytes go, but
/// a write to the app's own data does not fail on demand here. Nor that a large file is written as it arrives, never
/// gathered in memory (section C): that needs a body of gigabytes and the app's memory measured, checked on a device.
/// Nor, likewise, that the kept bytes a resend continues from are read a megabyte at a time without gathering them: a
/// gigabyte read by the same loop measured a peak footprint of 1 GB before each part was let go, and 4 MB after; measure
/// it so again when that read changes.
@MainActor
@Suite(.serialized)
final class LoopbackTests: PeerServerDelegate {
    var selfInfo = DeviceInfo(alias: "Server", version: "2.0", fingerprint: "", port: 1, protocol: "https", textsAlongsideFiles: true)
    var accepts = true
    /// Requests wait in `asking` for the test to answer them
    var answersLater = false
    var asking: [CheckedContinuation<Bool, Never>] = []
    /// Uploads wait in `uploading` until the test lets them go on
    var holdsUploads = false
    /// The id of a file whose uploads wait in `uploading` while the others go on
    var holdsFile: String?
    var uploading: [CheckedContinuation<Void, Never>] = []
    /// The senders are in the device list, or have room there
    var isListed = true
    /// Whether each file request was to be asked about even where files are accepted automatically
    var askedAnyway: [Bool] = []
    /// The files of the last request asked about
    var offered: [String: FileMeta] = [:]
    var texts: [String] = []
    var received: [String: URL] = [:]
    var failures: [String: ReceiveFailure] = [:]
    var partials: [String: URL] = [:]
    var waiting: [String] = []
    var resumed: [String] = []
    /// The bytes held of a file, as the server reports them while it arrives
    var progress: [Int64] = []
    /// The server under test, to move its time on
    var routes: PeerServer?
    /// Leaves `resume` out of the answer to prepare-upload, as a receiver does that does not resume
    var dropsResume = false
    /// The uploads the server has answered, a cut one included
    var uploadsAnswered = 0

    private let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let partialFolder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let client = PeerClient()
    private let own = DeviceInfo(alias: "Client", fingerprint: "AA:BB", port: 2, protocol: "https")
    private let another = DeviceInfo(alias: "Another", fingerprint: "CC:DD", port: 3, protocol: "https")

    func peerRegistered(_ info: DeviceInfo, address: String) { texts.append("\(info.alias)@\(address)") }
    var hasRoom = true
    /// The room there was is gone once the text comes
    var losesText = false, losesFiles = false
    func textReceived(_ text: String, from info: DeviceInfo) -> Bool {
        if !losesText { texts.append(text) }
        return !losesText
    }
    func lists(_ info: DeviceInfo, address: String) -> Bool { isListed }
    func shouldAccept(_ files: [String: FileMeta], from info: DeviceInfo, session: String, asks: Bool) async -> Acceptance {
        if losesFiles { return .noRoom }
        askedAnyway.append(asks)
        offered = files
        self.session = session
        let isAccepted = answersLater ? await withCheckedContinuation { asking.append($0) } : accepts
        return isAccepted ? .accepted : .declined
    }

    func beforeUpload(of fileId: String?) async {
        guard holdsUploads || (fileId != nil && fileId == holdsFile) else { return }
        await withCheckedContinuation { uploading.append($0) }
    }
    private func uploadAnswered() { uploadsAnswered += 1 }
    /// What happens once the last bytes of a file have come, before the server has completed it
    var whenWhole: (() -> Void)?
    func fileProgress(session: String, fileId: String, received: Int64, total: Int64) {
        progress.append(received)
        if received == total { whenWhole?() }
    }
    func fileReceived(session: String, fileId: String, at url: URL) { received[fileId] = url }
    func filesFailed(session: String, fileIds: [String], _ failure: ReceiveFailure) { fileIds.forEach { failures[$0] = failure } }
    func partialKept(session: String, fileId: String, at url: URL) { partials[fileId] = url }
    func filesWaiting(session: String, fileIds: [String], since: Date) { waiting += fileIds }
    func filesResumed(session: String, fileIds: [String]) { resumed += fileIds }
    func filesTakenOver(_ files: [(session: String, fileId: String)]) {}
    func receiptsChanged(_ kept: [KeptReceipt], gone: [KeptReceipt]) {}
    /// Kept bytes the next resend claims, and the time the server reads them until, as a long read of them takes
    var claim: (url: URL, readUntil: Date)?
    /// What happens once the first part of them has been read
    var whileReading: (() -> Void)?
    /// The parts of them that have been read
    var partsRead = 0
    /// The session of the last request accepted
    var session = ""

    func keptFiles(fingerprint: String, _ files: [String: FileMeta]) -> [String: Message.ID] {
        claim == nil ? [:] : files.mapValues { _ in UUID() }
    }

    func claimKept(_ file: Message.ID) -> URL? {
        guard let claim else { return nil }
        self.claim = nil
        // The server asks for the time at each part it has read
        routes?.now = { [self] in
            partRead()
            return claim.readUntil
        }
        return claim.url
    }

    private func partRead() {
        partsRead += 1
        guard let happens = whileReading else { return }
        whileReading = nil
        // What happens may ask for the time as well
        let parts = partsRead
        happens()
        partsRead = parts
    }

    private func withServer(_ body: (PeerAddress, String) async throws -> Void) async throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: partialFolder, withIntermediateDirectories: true)
        let identity = try Identity.loadOrCreate()
        selfInfo.fingerprint = identity.fingerprint
        let routes = PeerServer(receiveDirectory: folder, partialDirectory: partialFolder)
        routes.delegate = self
        self.routes = routes
        let server = HTTPServer(identity: identity.secIdentity) { [weak self] request in
            if request.path == LocalSend.upload { await self?.beforeUpload(of: request.query["fileId"]) }
            let response = await routes.handle(request)
            if request.path == LocalSend.upload, request.method == "POST" { await self?.uploadAnswered() }
            guard request.path == LocalSend.prepareUpload, await self?.dropsResume == true,
                  var answer = try? JSONDecoder().decode(PrepareUploadResponse.self, from: response.body) else { return response }
            answer.resume = nil
            return .json(answer)
        }
        let port = try await server.start(port: 54_417)
        defer { server.stop() }
        try await body(PeerAddress(host: "127.0.0.1", port: port), identity.fingerprint)
    }

    private func file(_ name: String, _ data: Data) throws -> OutgoingFile {
        OutgoingFile(id: name, url: try OutgoingFiles.create(named: name, data))
    }

    @Test func registersAndLeavesThePortOutOfTheAnswer() async throws {
        try await withServer { address, fingerprint in
            let info = try await client.discover(at: address, as: own)
            #expect(info.fingerprint == fingerprint)
            #expect(info.port == nil)
            // transfer-chat::REQ-016/AC-05, discovery::REQ-001/AC-02
            #expect(info.textsAlongsideFiles == true)
            #expect(texts == ["Client@127.0.0.1"])
        }
    }

    @Test func deliversTextAndFiles() async throws {
        try await withServer { address, fingerprint in
            try await client.sendText("你好 👋\n2", to: address, fingerprint: fingerprint, as: own)
            #expect(texts == ["你好 👋\n2"])
            let big = Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0 &* 31) })
            let files = [try file("big.bin", big), try file("空.txt", Data()), try file("c.txt", Data("c".utf8))]
            try await client.sendFiles(files, to: address, fingerprint: fingerprint, as: own) { _, _ in }
            #expect(try Data(contentsOf: #require(received["big.bin"])) == big)
            #expect(try Data(contentsOf: #require(received["空.txt"])).isEmpty)
            #expect(try Data(contentsOf: #require(received["c.txt"])) == Data("c".utf8))
            #expect(failures.isEmpty)
        }
    }

    // transfer-chat section E: LocalSend offers a .txt file under the type of a text message, without its text
    @Test func aTextFileWithoutItsTextIsAFile() async throws {
        try await withServer { address, _ in
            let sender = sender(address), data = Data("Some notes".utf8)
            let answer = try await sender.prepare(data, resumes: false, type: "text/plain")
            #expect(try await sender.send(sender.request(answer, "POST"), data).statusCode == 200)
            #expect(try Data(contentsOf: #require(received["f"])) == data)
            #expect(texts.isEmpty)
        }
    }

    // transfer-chat section E: as LocalSend sends one; over 64 KiB it is cut
    @Test(arguments: [(5, 5), (0, 0), (65_537, 65_536)])
    func aPlainTextFileWithItsTextIsAText(sent: Int, kept: Int) async throws {
        try await withServer { address, _ in
            let text = String(repeating: "a", count: sent)
            let meta = FileMeta(id: "f", fileName: "f.txt", size: Int64(sent), fileType: "text/plain", preview: text)
            let answer = try await sender(address).offer(meta)
            #expect(answer.status == 204)
            #expect(texts.map(\.utf8.count) == [kept])
        }
    }

    @Test func refusesAnotherCertificateAndADecline() async throws {
        try await withServer { address, fingerprint in
            await #expect(throws: SendFailure.certificate) {
                try await client.sendText("x", to: address, fingerprint: "AA:BB", as: own)
            }
            #expect(texts.isEmpty)
            accepts = false
            let files = [try file("a.txt", Data("a".utf8))]
            await #expect(throws: SendFailure.rejected) {
                try await client.sendFiles(files, to: address, fingerprint: fingerprint, as: own) { _, _ in }
            }
            #expect(received.isEmpty)
        }
    }

    // transfer-chat::REQ-016/AC-03, ios-client::REQ-003/AC-01: while a file request is asked about, texts from its own
    // device and from another are taken, another device's file request is busy, and the request still accepts afterwards
    @Test func takesTextsWhileAFileRequestIsAskedAboutAndKeepsTheRequest() async throws {
        try await withServer { address, fingerprint in
            answersLater = true
            let files = [try file("asked.txt", Data("asked".utf8))]
            let sending = Task { try await client.sendFiles(files, to: address, fingerprint: fingerprint, as: own) { _, _ in } }
            try await until("the request") { asking.count == 1 }

            try await client.sendText("from the same device", to: address, fingerprint: fingerprint, as: own)
            try await client.sendText("from another device", to: address, fingerprint: fingerprint, as: another)
            let other = [try file("other.txt", Data("other".utf8))]
            await #expect(throws: SendFailure.busy) {
                try await client.sendFiles(other, to: address, fingerprint: fingerprint, as: another) { _, _ in }
            }
            #expect(texts == ["from the same device", "from another device"])

            asking[0].resume(returning: true)
            try await sending.value
            #expect(try Data(contentsOf: #require(received["asked.txt"])) == Data("asked".utf8))
        }
    }

    // transfer-chat::REQ-016/AC-03, ios-client::REQ-003/AC-01: while files are received, texts from the sending device and
    // from another are taken and the transfer goes on
    @Test func takesTextsWhileFilesAreReceived() async throws {
        try await withServer { address, fingerprint in
            holdsUploads = true
            let files = [try file("arriving.txt", Data("arriving".utf8))]
            let sending = Task { try await client.sendFiles(files, to: address, fingerprint: fingerprint, as: own) { _, _ in } }
            try await until("the upload") { uploading.count == 1 }

            try await client.sendText("from the same device", to: address, fingerprint: fingerprint, as: own)
            try await client.sendText("from another device", to: address, fingerprint: fingerprint, as: another)
            #expect(texts == ["from the same device", "from another device"])

            uploading[0].resume()
            try await sending.value
            #expect(try Data(contentsOf: #require(received["arriving.txt"])) == Data("arriving".utf8))
            #expect(failures.isEmpty)
        }
    }

    /// A chunked upload, as a peer sends that does not know the length, and a body that fails its checksum
    @Test func chunkedBodiesAndChecksums() async throws {
        try await withServer { address, fingerprint in
            let session = URLSession(configuration: .ephemeral, delegate: TrustAll(), delegateQueue: nil)
            for (sha256, status) in [(nil, 200), (String(repeating: "0", count: 64), 500)] as [(String?, Int)] {
                let meta = FileMeta(id: "f", fileName: "chunked.txt", size: 5, fileType: "x", sha256: sha256)
                var prepare = URLRequest(url: URL(string: "https://127.0.0.1:\(address.port)\(LocalSend.prepareUpload)")!)
                prepare.httpMethod = "POST"
                let body = try JSONEncoder().encode(PrepareUploadRequest(info: own, files: ["f": meta]))
                let answer = try JSONDecoder().decode(PrepareUploadResponse.self, from: await session.upload(for: prepare, from: body).0)
                let query = "sessionId=\(answer.sessionId)&fileId=f&token=\(answer.files["f"]!)"
                var upload = URLRequest(url: URL(string: "https://127.0.0.1:\(address.port)\(LocalSend.upload)?\(query)")!)
                upload.httpMethod = "POST"
                upload.httpBodyStream = InputStream(data: Data("hello".utf8)) // no length, so URLSession sends it chunked
                let (_, response) = try await session.data(for: upload)
                #expect((response as? HTTPURLResponse)?.statusCode == status)
            }
            #expect(try Data(contentsOf: #require(received["f"])) == Data("hello".utf8))
            #expect(failures["f"] == .checksum)
            #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["chunked.txt"])
        }
    }

    // transfer-chat::REQ-008/AC-05: a file that comes with more bytes than stated ends there, whether its upload announces
    // them or not, and nothing of it stays; one of exactly the stated size arrives
    @Test(arguments: [true, false]) func aFileOfMoreBytesThanStatedEnds(announced: Bool) async throws {
        try await withServer { address, _ in
            for (stated, sent) in [(5, 6), (0, 1), (100_000, 3_000_000), (100_000, 100_000)] {
                (failures, progress) = ([:], [])
                let meta = FileMeta(id: "f", fileName: "\(stated).bin", size: Int64(stated), fileType: "x", resumeKey: "k\(sent)")
                let sender = sender(address)
                let answer = try JSONDecoder().decode(PrepareUploadResponse.self, from: await sender.offer(meta).body)
                var upload = uploadRequest(address, answer, "POST")
                // Given as a stream it has no length, so URLSession sends it chunked
                if !announced { upload.httpBodyStream = InputStream(data: Data(count: sent)) }
                let status = try await sender.send(upload, announced ? Data(count: sent) : nil).statusCode
                if sent > stated {
                    #expect(status == 500)
                    #expect(failures["f"] == .larger)
                    #expect(progress.allSatisfy { $0 <= stated })
                    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
                } else {
                    #expect(status == 200)
                    #expect(failures.isEmpty)
                }
                #expect(try FileManager.default.contentsOfDirectory(atPath: partialFolder.path).isEmpty)
            }
        }
    }

    // transfer-chat::REQ-008/AC-05: what a refused upload still sends is read only for a moment, so one that never ends is
    // cut off
    @Test(arguments: ["Content-Length: 10\r\n\r\n1", "Transfer-Encoding: chunked\r\n\r\n6\r\n123456\r\n"])
    func aRefusedUploadThatNeverEndsIsCutOff(_ rest: String) async throws {
        try await withServer { address, _ in
            let answer = try await prepare(address, Data(count: 5))
            let query = try #require(uploadRequest(address, answer, "POST").url?.query)
            let connection = rawConnection(to: address.port)
            defer { connection.cancel() }
            let start = ContinuousClock.now
            let request = "POST \(LocalSend.upload)?\(query) HTTP/1.1\r\n\(rest)"
            connection.send(content: Data(request.utf8), completion: .idempotent)
            var received = Data()
            var ended = false
            while !ended {
                let (data, last) = await withCheckedContinuation { reply in
                    connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { data, _, last, error in
                        reply.resume(returning: (data, last || error != nil))
                    }
                }
                received += data ?? Data()
                ended = last
            }
            #expect(String(decoding: received, as: UTF8.self).hasPrefix("HTTP/1.1 500"))
            // Left alone, it would last 30 seconds
            #expect(start.duration(to: .now) < .seconds(15))
        }
    }

    // transfer-chat::REQ-008/AC-05: what an upload announces is judged before it sends a byte
    @Test func anUploadThatAnnouncesMoreThanStatedIsRefusedBeforeItSendsAByte() async throws {
        try await withServer { address, _ in
            let answer = try await prepare(address, Data(count: 5))
            var upload = uploadRequest(address, answer, "POST")
            upload.setValue("6", forHTTPHeaderField: "Content-Length")
            var streams: (InputStream?, OutputStream?) = (nil, nil)
            Stream.getBoundStreams(withBufferSize: 1024, inputStream: &streams.0, outputStream: &streams.1)
            streams.1?.open()
            defer { streams.1?.close() }
            upload.httpBodyStream = streams.0
            let sending = Task { [upload] in try? await send(upload) }
            defer { sending.cancel() }
            try await until("the file to fail") { failures["f"] != nil }
            #expect(failures["f"] == .larger)
            #expect(partials.isEmpty || !FileManager.default.fileExists(atPath: partials["f"]!.path))
        }
    }

    // MARK: What a request may take

    private func post(_ path: String, _ body: Data, to address: PeerAddress, announced: Bool = true) async throws -> Int {
        var request = URLRequest(url: URL(string: "https://127.0.0.1:\(address.port)\(path)")!)
        request.httpMethod = "POST"
        // Given as a stream it has no length, so URLSession sends it chunked
        if !announced { request.httpBodyStream = InputStream(data: body) }
        return try await sender(address).send(request, announced ? body : nil).statusCode
    }

    // discovery::REQ-005/AC-01: a body over its limit is refused before anything in it is looked at
    @Test(arguments: [true, false]) func aBodyOverItsLimitIsRefused(announced: Bool) async throws {
        try await withServer { address, _ in
            let info = String(decoding: try JSONEncoder().encode(own), as: UTF8.self)
            for (path, body, limit) in [
                (LocalSend.register, info, LocalSend.maxSmallBody),
                (LocalSend.prepareUpload, #"{"info":\#(info),"files":{"f":{"fileName":"a","size":1,"fileType":"text","preview":"hi"}}}"#, LocalSend.maxFileList)
            ] {
                let body = Data(body.utf8)
                // JSON may end in spaces
                #expect(try await post(path, body + Data(repeating: 32, count: limit - body.count), to: address, announced: announced) < 300)
                #expect(texts.count == 1)
                let status = try await post(path, body + Data(repeating: 32, count: limit - body.count + 1), to: address, announced: announced)
                #expect(status == 413)
                #expect(texts.count == 1)
                texts = []
            }
        }
    }

    private func names(_ count: Int, _ prefix: String = "f") -> [String: FileMeta] {
        Dictionary(uniqueKeysWithValues: (0..<count).map { index in
            ("\(prefix)\(index)", FileMeta(id: "", fileName: "a", size: 1, fileType: "x", resumeKey: "\(prefix)\(index)"))
        })
    }

    private func offer(_ files: [String: FileMeta], to address: PeerAddress) async throws -> Int {
        try await post(LocalSend.prepareUpload, JSONEncoder().encode(PrepareUploadRequest(info: own, files: files)), to: address)
    }

    // discovery::REQ-006/AC-05, AC-07: a request names 30,000 files at most, and is asked about once more than that would
    // wait together
    @Test func aRequestNamesSoManyFilesAtMostAndMoreThanThatDoNotWaitUnasked() async throws {
        try await withServer { address, _ in
            let tooMany = try await offer(names(30_001), to: address)
            #expect(tooMany == 413)
            #expect(askedAnyway.isEmpty)
            for (count, prefix, isAsked) in [(20_000, "f", false), (10_000, "g", false), (1, "h", true)] {
                let status = try await offer(names(count, prefix), to: address)
                #expect(status == 200)
                #expect(askedAnyway.last == isAsked)
                idleOut()
            }
            #expect(waiting.count == 30_001)
        }
    }

    // discovery::REQ-006/AC-08: a text that comes with a file is not kept with it
    @Test func aTextThatComesWithAFileIsNotKept() async throws {
        try await withServer { address, _ in
            let file = FileMeta(id: "f", fileName: "a.txt", size: 100_000, fileType: "x", sha256: "s", preview: "a text", resumeKey: "k")
            let answer = try await sender(address).offer(file)
            #expect(answer.status == 200)
            #expect(offered["f"]?.fileName == "a.txt")
            #expect(offered["f"]?.preview == nil)
        }
    }

    // ios-client::REQ-001/AC-09: what a device sends that the list has no room for is refused
    @Test func whatComesFromADeviceThatIsNotListedIsRefused() async throws {
        try await withServer { address, fingerprint in
            isListed = false
            await #expect(throws: SendFailure.rejected) {
                try await client.sendText("x", to: address, fingerprint: fingerprint, as: own)
            }
            let files = [try file("a.txt", Data("a".utf8))]
            await #expect(throws: SendFailure.rejected) {
                try await client.sendFiles(files, to: address, fingerprint: fingerprint, as: own) { _, _ in }
            }
            #expect(texts.isEmpty)
            #expect(askedAnyway.isEmpty)
        }
    }

    // ios-client::REQ-006/AC-05: what the phone has no room for fails at its sender
    @Test func whatThePhoneHasNoRoomForFails() async throws {
        try await withServer { address, fingerprint in
            for full in [true, false] {
                (hasRoom, losesText) = (!full, !full)
                await #expect(throws: SendFailure.peerError) {
                    try await client.sendText("x", to: address, fingerprint: fingerprint, as: own)
                }
            }
            for full in [true, false] {
                (hasRoom, losesFiles) = (!full, !full)
                let files = [try file("a.txt", Data("a".utf8))]
                await #expect(throws: SendFailure.peerError) {
                    try await client.sendFiles(files, to: address, fingerprint: fingerprint, as: own) { _, _ in }
                }
            }
            #expect(texts.isEmpty)
            #expect(askedAnyway.isEmpty)
        }
    }

    // transfer-chat::REQ-018/AC-06: a file whose upload starts when the receiver already waits is refused with 403, and
    // waits too
    @Test func aFileThatStartsWhenItsReceiverWaitsWaitsToo() async throws {
        try await withServer { address, fingerprint in
            holdsUploads = true
            let files = [try file("late.bin", Data(count: 10))]
            let sending = Task { try await client.sendFiles(files, to: address, fingerprint: fingerprint, as: own) { _, _ in } }
            try await until("the upload") { uploading.count == 1 }
            idleOut()
            #expect(waiting == ["late.bin"])
            uploading[0].resume()
            guard case .stopped(_, let ended) = try await sending.value else { return #expect(Bool(false), "the send ended") }
            #expect(ended["late.bin"]?.outcome == .waiting)
        }
    }

    // MARK: Resuming (ADR-0028)

    private func sender(_ address: PeerAddress) -> RawSender { RawSender(port: address.port, as: own) }

    /// Asks the server to take one file "f" of `data`, as a sender that resumes when `resumes`
    private func prepare(_ address: PeerAddress, _ data: Data, resumes: Bool = true) async throws -> PrepareUploadResponse {
        try await sender(address).prepare(data, resumes: resumes)
    }

    private func uploadRequest(_ address: PeerAddress, _ answer: PrepareUploadResponse, _ method: String, offset: Int64? = nil) -> URLRequest {
        sender(address).request(answer, method, offset: offset)
    }

    private func send(_ request: URLRequest, _ body: Data? = nil) async throws -> HTTPURLResponse {
        try await RawSender(port: 0, as: own).send(request, body)
    }

    /// Sends the first `cut` bytes of the file and breaks the connection once the server holds them; returns where it
    /// keeps them. A second request for the file while the first is in flight is refused.
    private func cutUpload(
        _ address: PeerAddress, _ answer: PrepareUploadResponse, _ data: Data, from start: Int = 0, at cut: Int
    ) async throws -> (URL, Int) {
        let upload = try sender(address).startCut(answer, data, from: start, at: cut)
        try await until("the kept bytes") {
            partials["f"].map { (try? FileManager.default.attributesOfItem(atPath: $0.path)[.size] as? Int) == cut } ?? false
        }
        let second = try await send(uploadRequest(address, answer, "POST"), Data("x".utf8)).statusCode
        await upload.end()
        return (try #require(partials["f"]), second)
    }

    // ADR-0020: bytes that keep arriving keep a transfer from going idle, however long it takes as a whole
    @Test func bytesArrivingKeepATransferFromGoingIdle() async throws {
        try await withServer { address, _ in
            let data = Data(count: 300_000)
            let answer = try await prepare(address, data)
            let start = Date()
            routes?.now = { start }
            defer { routes?.now = Date.init }
            let upload = try sender(address).startCut(answer, data, at: 100_000)
            try await until("the first bytes") {
                partials["f"].map { (try? FileManager.default.attributesOfItem(atPath: $0.path)[.size] as? Int) == 100_000 } ?? false
            }
            // More bytes 20 s on, past the time between progress reports
            try await Task.sleep(for: .milliseconds(150))
            routes?.now = { start + 20 }
            upload.write(data[100_000..<200_000])
            try await until("the later bytes") { progress.contains { $0 > 100_000 } }
            // 40 s after the transfer began, 20 s after bytes last came
            routes?.now = { start + 40 }
            routes?.sweepNow()
            #expect(waiting.isEmpty)
            await upload.end()
        }
    }

    // transfer-chat::REQ-014/AC-04, ADR-0020: the time spent reading kept bytes a resend continues from does not count
    // as idle, each part of them read by itself: two parts come 20 s and 40 s after the start, and the transfer is under way
    // when it is judged just before the second, and 20 s after it
    @Test func readingKeptBytesKeepsAResendFromGoingIdle() async throws {
        try await withServer { address, _ in
            let data = Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0 &* 13) })
            let kept = partialFolder.appendingPathComponent("kept")
            try data.prefix(2_000_000).write(to: kept)
            let start = Date()
            routes?.now = { start }
            claim = (kept, start + 20)
            var isJudgedBetween = false
            whileReading = { [self] in
                routes?.now = { [self] in
                    routes?.now = { start + 40 }
                    routes?.sweepNow()
                    isJudgedBetween = true
                    return start + 40
                }
            }
            defer { routes?.now = Date.init }
            let answer = try await prepare(address, data)
            #expect(isJudgedBetween)
            routes?.now = { start + 60 }
            routes?.sweepNow()
            #expect(answer.resume?["f"] == 2_000_000)
            #expect(waiting.isEmpty)
            let rest = try await sender(address).send(uploadRequest(address, answer, "POST", offset: 2_000_000), data.suffix(from: 2_000_000))
            #expect(rest.statusCode == 200)
            #expect(try Data(contentsOf: #require(received["f"])) == data)
        }
    }

    /// Asks the server to take `data`, of which it kept the first 2 000 000 bytes, two parts to read; `happens` once the
    /// first has been read
    private func resend(
        _ address: PeerAddress, _ data: Data, whileReading happens: @escaping () -> Void
    ) async throws -> (answer: PrepareUploadResponse, kept: URL) {
        let kept = partialFolder.appendingPathComponent("kept")
        try data.prefix(2_000_000).write(to: kept)
        claim = (kept, Date())
        whileReading = happens
        defer { routes?.now = Date.init }
        return (try await prepare(address, data), kept)
    }

    // ios-client::REQ-011/AC-02, transfer-chat::REQ-013/AC-01: the app leaves the network while it reads the bytes kept
    // for a resend. The transfer waits with them, and goes on from them.
    @Test func keptBytesBeingReadWhenTheAppLeavesTheNetworkAreKept() async throws {
        try await withServer { address, _ in
            let data = Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0 &* 13) })
            let (answer, kept) = try await resend(address, data) { [self] in routes?.stop() }
            #expect(waiting == ["f"])
            #expect(FileManager.default.fileExists(atPath: kept.path))
            let held = try await send(uploadRequest(address, answer, "HEAD"))
            #expect(held.value(forHTTPHeaderField: "Upload-Offset") == "2000000")
            let rest = try await send(uploadRequest(address, answer, "POST", offset: 2_000_000), data.suffix(from: 2_000_000))
            #expect(rest.statusCode == 200)
            #expect(try Data(contentsOf: #require(received["f"])) == data)
        }
    }

    // transfer-chat::REQ-013/AC-01: where the kept bytes are is told before they are read, so that an app closed meanwhile
    // finds them at its next start
    @Test func whereKeptBytesAreIsToldBeforeTheyAreRead() async throws {
        try await withServer { address, _ in
            var told: URL?
            let (_, kept) = try await resend(address, Data(count: 3_000_000)) { [self] in told = partials["f"] }
            #expect(told == kept)
        }
    }

    // transfer-chat::REQ-013/AC-02: the file is cancelled while the bytes kept for it are read
    @Test func keptBytesOfAFileCancelledMeanwhileAreReadNoFurtherAndGo() async throws {
        try await withServer { address, _ in
            let (answer, kept) = try await resend(address, Data(count: 3_000_000)) { [self] in
                routes?.stop()
                _ = routes?.cancelWaiting(session: session, fileId: "f")
            }
            #expect(partsRead == 1)
            #expect(answer.resume?["f"] == 0)
            #expect(!FileManager.default.fileExists(atPath: kept.path))
        }
    }

    /// Moves the server's time past its idle timeout
    private func idleOut() {
        let later = Date() + LocalSend.sessionIdle + 1
        routes?.now = { later }
        routes?.sweepNow()
        routes?.now = Date.init
    }

    // transfer-chat::REQ-015: only a sender that resumes gets `resume`
    @Test func theAnswerCarriesResumeOnlyForASenderThatResumes() async throws {
        try await withServer { address, _ in
            let resumable = try await prepare(address, Data("abc".utf8))
            _ = try await send(uploadRequest(address, resumable, "POST"), Data("abc".utf8))
            let plain = try await prepare(address, Data("abc".utf8), resumes: false)
            #expect(resumable.resume == ["f": 0])
            #expect(plain.resume == nil)
        }
    }

    // transfer-chat::REQ-012/AC-01, AC-02, REQ-013/AC-01: a cut file waits with its bytes kept in the app's own data, and
    // continues from them; without `Upload-Offset` it starts again from zero. One request per file at a time; an offset
    // other than the bytes held is refused with the bytes held.
    @Test(arguments: [true, false]) func aCutFileWaitsAndContinues(fromItsBytes: Bool) async throws {
        try await withServer { address, _ in
            let data = Data((0..<300_000).map { UInt8(truncatingIfNeeded: $0 &* 7) })
            let answer = try await prepare(address, data)
            let (kept, second) = try await cutUpload(address, answer, data, at: 100_000)
            #expect(second == 409)
            #expect(kept.deletingLastPathComponent().standardizedFileURL == partialFolder.standardizedFileURL)
            try await until("the request's end") { (try? FileManager.default.contentsOfDirectory(atPath: folder.path))?.isEmpty == true }
            idleOut()
            #expect(waiting == ["f"])
            #expect(failures.isEmpty)
            #expect(FileManager.default.fileExists(atPath: kept.path))

            let held = try await send(uploadRequest(address, answer, "HEAD"))
            #expect(held.statusCode == 204)
            #expect(held.value(forHTTPHeaderField: "Upload-Offset") == "100000")
            #expect(resumed == ["f"])
            let wrong = try await send(uploadRequest(address, answer, "POST", offset: 5), data.suffix(from: 5))
            #expect(wrong.statusCode == 409)
            #expect(wrong.value(forHTTPHeaderField: "Upload-Offset") == "100000")

            let rest = fromItsBytes
                ? try await send(uploadRequest(address, answer, "POST", offset: 100_000), data.suffix(from: 100_000))
                : try await send(uploadRequest(address, answer, "POST"), data)
            #expect(rest.statusCode == 200)
            #expect(try Data(contentsOf: #require(received["f"])) == data)
            #expect(!FileManager.default.fileExists(atPath: kept.path))
        }
    }

    // transfer-chat::REQ-012/AC-02: a file cut again after it went on continues from all the bytes held, its checksum
    // carried over both cuts
    @Test func aFileCutTwiceContinuesFromAllItsBytes() async throws {
        try await withServer { address, _ in
            let data = Data((0..<300_000).map { UInt8(truncatingIfNeeded: $0 &* 11) })
            let answer = try await prepare(address, data)
            _ = try await cutUpload(address, answer, data, at: 100_000)
            idleOut()
            #expect(try await send(uploadRequest(address, answer, "HEAD")).value(forHTTPHeaderField: "Upload-Offset") == "100000")
            let (kept, _) = try await cutUpload(address, answer, data, from: 100_000, at: 200_000)
            idleOut()
            let held = try await send(uploadRequest(address, answer, "HEAD"))
            #expect(held.value(forHTTPHeaderField: "Upload-Offset") == "200000")
            let rest = try await send(uploadRequest(address, answer, "POST", offset: 200_000), data.suffix(from: 200_000))
            #expect(rest.statusCode == 200)
            #expect(try Data(contentsOf: #require(received["f"])) == data)
            #expect(!FileManager.default.fileExists(atPath: kept.path))
            #expect(failures.isEmpty)
        }
    }

    // ios-client::REQ-011/AC-03: the app leaves the network when the last bytes of a file that
    // had been cut have come, and its sender's connection breaks before the answer. The file is received, and its sender,
    // going on as with any file that waits, learns so.
    @Test func aFileThatIsWholeWhenTheAppLeavesTheNetworkIsReceived() async throws {
        try await withServer { address, _ in
            let data = Data((0..<300_000).map { UInt8(truncatingIfNeeded: $0 &* 17 &+ 1) })
            let answer = try await prepare(address, data)
            _ = try await cutUpload(address, answer, data, at: 100_000)
            idleOut()
            #expect(try await send(uploadRequest(address, answer, "HEAD")).value(forHTTPHeaderField: "Upload-Offset") == "100000")
            whenWhole = { [weak self] in self?.routes?.stop() }
            _ = try? await send(uploadRequest(address, answer, "POST", offset: 100_000), data.suffix(from: 100_000))
            // After the cut one and the one refused beside it
            try await until("the upload's end") { uploadsAnswered == 3 }
            whenWhole = nil
            let held = try await send(uploadRequest(address, answer, "HEAD")).value(forHTTPHeaderField: "Upload-Offset")
            let offset = try #require(held.flatMap { Int($0) })
            let rest = try await send(uploadRequest(address, answer, "POST", offset: Int64(offset)), data.suffix(from: offset))
            #expect(rest.statusCode == 200)
            #expect(try Data(contentsOf: #require(received["f"])) == data)
            #expect(offset == 300_000)
            #expect(failures.isEmpty)
            #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).count == 1)
        }
    }

    // ios-client::REQ-011/AC-02: the same moment, but the storage does not take the file. Its bytes are gone, and its sender
    // sends it from the beginning: gone on from the bytes once held, it would come out with nothing in their place.
    @Test func aFileThatCannotBeStoredWhenTheAppLeavesTheNetworkStartsFromZero() async throws {
        try await withServer { address, _ in
            let data = Data((0..<300_000).map { UInt8(truncatingIfNeeded: $0 &* 17 &+ 1) })
            let answer = try await prepare(address, data)
            _ = try await cutUpload(address, answer, data, at: 100_000)
            idleOut()
            #expect(try await send(uploadRequest(address, answer, "HEAD")).value(forHTTPHeaderField: "Upload-Offset") == "100000")
            let files = FileManager.default
            whenWhole = { [weak self] in
                self?.routes?.stop()
                try? files.setAttributes([.posixPermissions: 0o500], ofItemAtPath: self?.folder.path ?? "")
            }
            _ = try? await send(uploadRequest(address, answer, "POST", offset: 100_000), data.suffix(from: 100_000))
            try await until("the upload's end") { uploadsAnswered == 3 }
            whenWhole = nil
            try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
            #expect(received.isEmpty)
            #expect(try await send(uploadRequest(address, answer, "HEAD")).value(forHTTPHeaderField: "Upload-Offset") == "0")
            #expect(try await send(uploadRequest(address, answer, "POST", offset: 0), data).statusCode == 200)
            #expect(try Data(contentsOf: #require(received["f"])) == data)
        }
    }

    // transfer-chat::REQ-012/AC-05, REQ-013/AC-01: a waiting file past its 24 hours fails as interrupted while the app
    // runs, and its kept bytes go
    @Test func aWaitingFilePastItsWaitLimitFailsAndItsBytesGo() async throws {
        try await withServer { address, _ in
            let data = Data(count: 200_000)
            let answer = try await prepare(address, data)
            let (kept, _) = try await cutUpload(address, answer, data, at: 50_000)
            idleOut()
            #expect(failures.isEmpty)
            let later = Date() + LocalSend.sessionIdle + LocalSend.waitLimit + 2
            routes?.now = { later }
            routes?.sweepNow()
            routes?.now = Date.init
            let held = try await send(uploadRequest(address, answer, "HEAD"))
            #expect(failures["f"] == .interrupted)
            #expect(!FileManager.default.fileExists(atPath: kept.path))
            #expect(held.statusCode == 404)
        }
    }

    // transfer-chat::REQ-012/AC-06, REQ-013/AC-02: the sender cancels a waiting file; its kept bytes go at once
    @Test func theSenderCancelsAWaitingFile() async throws {
        try await withServer { address, _ in
            let data = Data(count: 200_000)
            let answer = try await prepare(address, data)
            let (kept, _) = try await cutUpload(address, answer, data, at: 50_000)
            idleOut()
            let cancelled = try await send(uploadRequest(address, answer, "DELETE"))
            let again = try await send(uploadRequest(address, answer, "DELETE"))
            let held = try await send(uploadRequest(address, answer, "HEAD"))
            #expect(cancelled.statusCode == 204)
            #expect(failures["f"] == .cancelled)
            #expect(!FileManager.default.fileExists(atPath: kept.path))
            #expect(again.statusCode == 404)
            #expect(held.statusCode == 404)
        }
    }

    // transfer-chat::REQ-013/AC-02, section B: a resumed file whose source changed fails its checksum, and its bytes go
    @Test func aResumedFileWhoseSourceChangedFailsItsChecksum() async throws {
        try await withServer { address, _ in
            let data = Data(count: 200_000)
            let answer = try await prepare(address, data)
            let (kept, _) = try await cutUpload(address, answer, data, at: 50_000)
            idleOut()
            _ = try await send(uploadRequest(address, answer, "HEAD"))
            let changed = try await send(uploadRequest(address, answer, "POST", offset: 50_000), Data(repeating: 1, count: 150_000))
            #expect(changed.statusCode == 500)
            #expect(failures["f"] == .checksum)
            #expect(!FileManager.default.fileExists(atPath: kept.path))
            #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
        }
    }

    // transfer-chat::REQ-008/AC-05: the bytes held count
    @Test func aWaitingFileThatGrewFailsAsItContinues() async throws {
        try await withServer { address, _ in
            let data = Data(count: 300_000)
            let answer = try await prepare(address, data)
            _ = try await cutUpload(address, answer, data, at: 100_000)
            let rest = try await send(uploadRequest(address, answer, "POST", offset: 100_000), Data(count: 200_001)).statusCode
            #expect(rest == 500)
            #expect(failures["f"] == .larger)
            #expect(try FileManager.default.contentsOfDirectory(atPath: partialFolder.path).isEmpty)
        }
    }

    // transfer-chat::REQ-015: from a sender that does not resume, a cut file fails once the session goes idle and keeps
    // nothing
    @Test func aCutFileFromAPlainSenderFails() async throws {
        try await withServer { address, _ in
            let data = Data(count: 200_000)
            let answer = try await prepare(address, data, resumes: false)
            let upload = try sender(address).startCut(answer, data, at: 100_000)
            try await until("the upload") { (try? FileManager.default.contentsOfDirectory(atPath: folder.path))?.isEmpty == false }
            await upload.end()
            try await until("the failure") { failures["f"] == .interrupted }
            idleOut()
            let held = try await send(uploadRequest(address, answer, "HEAD"))
            #expect(waiting.isEmpty)
            #expect(partials.isEmpty)
            #expect(held.statusCode == 404)
        }
    }

    // transfer-chat::REQ-012/AC-01, AC-02 on the phone as sender: a send cut while the receiver holds part of the file
    // ends with the file waiting; asking how much is held and sending the rest completes it, its progress going on from
    // there on both sides
    @Test func thePhoneContinuesAWaitingFileFromTheBytesTheReceiverHolds() async throws {
        try await withServer { address, fingerprint in
            // Large enough that the cut comes while the file is still arriving
            let data = (0..<64).reduce(into: Data()) { data, part in data.append(Data(repeating: UInt8(part), count: 1 << 20)) }
            let outgoing = try file("waits.bin", data)
            let sending = Task { try await client.sendFiles([outgoing], to: address, fingerprint: fingerprint, as: own) { _, _ in } }
            try await until("part of the file held") {
                partials["waits.bin"].map { (try? FileManager.default.attributesOfItem(atPath: $0.path)[.size] as? Int) ?? 0 >= 1 << 20 } ?? false
            }
            client.reset()
            let result = try await sending.value
            guard case .stopped(let session, let files) = result, let stopped = files["waits.bin"] else {
                Issue.record("not stopped: \(result)")
                return
            }
            #expect(stopped.outcome == .waiting)
            // The receiver counts the bytes it holds once it finds the connection cut, which can come after the sender's
            // end of it
            try await until("the receiver's end of the cut upload") { uploadsAnswered == 1 }
            idleOut()
            let held = await client.linked(to: address, fingerprint) {
                await client.heldBytes(.init(link: $0, session: session), fileId: "waits.bin", token: stopped.token)
            }
            guard case .held(let offset) = held else {
                Issue.record("not held: \(held)")
                return
            }
            try #require(offset > 0)
            progress = []
            let fractions = Fractions()
            let outcome = await client.linked(to: address, fingerprint) {
                await client.sendRest(
                    of: outgoing.url, .init(link: $0, session: session), fileId: "waits.bin", token: stopped.token, from: offset
                ) { fractions.add($0) }
            }
            #expect(outcome == .done)
            #expect(try Data(contentsOf: #require(received["waits.bin"])) == data)
            #expect(fractions.all.allSatisfy { $0 >= Double(offset) / Double(data.count) })
            #expect(fractions.all.last == 1)
            #expect(!progress.isEmpty)
            #expect(progress.allSatisfy { $0 > offset })
            #expect(progress.last == Int64(data.count))
        }
    }

    // transfer-chat::REQ-012/AC-06, AC-07 on the phone as sender: the receiver's answers end a waiting file
    @Test func theReceiversAnswerAboutAWaitingFile() async throws {
        try await withServer { address, fingerprint in
            for (place, answer) in [(address, HeldAnswer.status(404)), (PeerAddress(host: "127.0.0.1", port: 1), .unreachable)] {
                let held = await client.linked(to: place, fingerprint) {
                    await client.heldBytes(.init(link: $0, session: "unknown"), fileId: "f", token: "t")
                }
                #expect(held == answer)
            }
        }
    }

    // transfer-chat::REQ-015: toward a receiver that does not answer `resume`, a cut file fails rather than waits
    @Test func toAReceiverThatDoesNotResumeACutFileFails() async throws {
        try await withServer { address, fingerprint in
            dropsResume = true
            holdsUploads = true
            let outgoing = try file("plain.bin", Data(count: 2_000_000))
            let sending = Task { try await client.sendFiles([outgoing], to: address, fingerprint: fingerprint, as: own) { _, _ in } }
            try await until("the upload") { uploading.count == 1 }
            client.reset()
            holdsUploads = false
            uploading[0].resume()
            guard case .stopped(_, let files) = try await sending.value, case .failed = files["plain.bin"]?.outcome else {
                Issue.record("the cut file did not fail")
                return
            }
        }
    }

    // transfer-chat::REQ-018/AC-02: toward a receiver that does not resume, a file that fails neither fails nor stops
    // the others
    @Test func toAReceiverThatDoesNotResumeAFailedFileLeavesTheOthers() async throws {
        try await withServer { address, fingerprint in
            dropsResume = true
            let keep = try file("keep.bin", Data(count: 500_000))
            let gone = try file("gone.bin", Data(count: 10))
            let ends = Ends()
            let result = try await client.sendFiles(
                [keep, gone], to: address, fingerprint: fingerprint, as: own,
                // its original goes after its hash was read, before the files go out (section D, local file)
                accepted: { _ in try? FileManager.default.removeItem(at: gone.url) },
                ended: { _, id, file in ends.add(id, file.outcome) }
            ) { _, _ in }
            #expect(ends.all == ["gone.bin": .failed(.fileMissing), "keep.bin": .done])
            #expect(ends.order.first == "gone.bin")
            guard case .stopped(_, let files) = result else {
                Issue.record("not stopped: \(result)")
                return
            }
            #expect(files.mapValues(\.outcome) == ["gone.bin": .failed(.fileMissing), "keep.bin": .done])
            #expect(received["keep.bin"] != nil)
        }
    }

    // transfer-chat::REQ-018/AC-01, AC-03: each accepted file's end is reported while the others still go out, and the
    // files accepted are reported at the answer
    @Test func aFilesEndIsReportedWhileAnotherStillGoesOut() async throws {
        try await withServer { address, fingerprint in
            holdsFile = "second.bin"
            let ends = Ends()
            let accepted = Ends()
            let first = try file("first.bin", Data(count: 1000))
            let second = try file("second.bin", Data(count: 1000))
            let sending = Task {
                try await client.sendFiles(
                    [first, second], to: address, fingerprint: fingerprint, as: own,
                    accepted: { ids in for id in ids { accepted.add(id, .done) } },
                    ended: { _, id, file in ends.add(id, file.outcome) }
                ) { _, _ in }
            }
            try await until("the first file's end") { ends.all["first.bin"] == .done }
            #expect(Set(accepted.all.keys) == ["first.bin", "second.bin"])
            #expect(ends.all["second.bin"] == nil)
            try await until("the second upload held") { uploading.count == 1 }
            holdsFile = nil
            uploading[0].resume()
            #expect(try await sending.value == .done)
            #expect(ends.all == ["first.bin": .done, "second.bin": .done])
        }
    }
}

/// Ends reported by the client, as they come from its tasks
private final class Ends: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: FileOutcome] = [:]
    private var ids: [String] = []
    func add(_ id: String, _ outcome: FileOutcome) { lock.withLock { values[id] = outcome; ids.append(id) } }
    var all: [String: FileOutcome] { lock.withLock { values } }
    var order: [String] { lock.withLock { ids } }
}

/// Progress reports, as they come from URLSession's queue
private final class Fractions: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [Double] = []
    func add(_ value: Double) { lock.withLock { values.append(value) } }
    var all: [Double] { lock.withLock { values } }
}
