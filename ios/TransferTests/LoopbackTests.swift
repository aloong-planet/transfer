import CryptoKit
import Foundation
import Network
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
/// it so again when that read changes. Nor that this read refreshes the transfer's idle time after each megabyte and not
/// only once it is over: that shows only with a sweep between two parts of the read, which a test here cannot place;
/// `readingKeptBytesKeepsAResendFromGoingIdle` sees the time the read took as a whole.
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
    func textReceived(_ text: String, from info: DeviceInfo) { texts.append(text) }
    func shouldAccept(_ files: [String: FileMeta], from info: DeviceInfo, session: String) async -> Bool {
        guard answersLater else { return accepts }
        return await withCheckedContinuation { asking.append($0) }
    }

    func beforeUpload(of fileId: String?) async {
        guard holdsUploads || (fileId != nil && fileId == holdsFile) else { return }
        await withCheckedContinuation { uploading.append($0) }
    }
    private func uploadAnswered() { uploadsAnswered += 1 }
    func fileProgress(session: String, fileId: String, received: Int64, total: Int64) { progress.append(received) }
    func fileReceived(session: String, fileId: String, at url: URL) { received[fileId] = url }
    func fileFailed(session: String, fileId: String, _ failure: ReceiveFailure) { failures[fileId] = failure }
    func partialKept(session: String, fileId: String, at url: URL) { partials[fileId] = url }
    func filesWaiting(session: String, fileIds: [String], since: Date) { waiting += fileIds }
    func filesResumed(session: String, fileIds: [String]) { resumed += fileIds }
    func fileTakenOver(session: String, fileId: String) {}
    func receiptsChanged(_ receipts: [KeptReceipt]) {}
    /// Kept bytes the next resend claims, and the time the server reads them until, as a long read of them takes
    var claim: (url: URL, readUntil: Date)?

    func claimKept(fingerprint: String, meta: FileMeta) -> URL? {
        guard let claim else { return nil }
        self.claim = nil
        routes?.now = { claim.readUntil }
        return claim.url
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
            let tls = NWProtocolTLS.Options()
            sec_protocol_options_set_verify_block(tls.securityProtocolOptions, { _, _, done in done(true) }, .global())
            let connection = NWConnection(
                host: "127.0.0.1", port: .init(rawValue: UInt16(address.port))!, using: NWParameters(tls: tls, tcp: .init())
            )
            defer { connection.cancel() }
            connection.start(queue: .global())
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
    // as idle: after a read that took the whole idle timeout the transfer is still under way
    @Test func readingKeptBytesKeepsAResendFromGoingIdle() async throws {
        try await withServer { address, _ in
            let data = Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0 &* 13) })
            let kept = partialFolder.appendingPathComponent("kept")
            try data.prefix(2_000_000).write(to: kept)
            // Set before the request is accepted, so a second more makes it the whole idle timeout after the accept
            claim = (kept, Date() + LocalSend.sessionIdle + 1)
            defer { routes?.now = Date.init }
            let answer = try await prepare(address, data)
            routes?.sweepNow()
            #expect(answer.resume?["f"] == 2_000_000)
            #expect(waiting.isEmpty)
            let rest = try await sender(address).send(uploadRequest(address, answer, "POST", offset: 2_000_000), data.suffix(from: 2_000_000))
            #expect(rest.statusCode == 200)
            #expect(try Data(contentsOf: #require(received["f"])) == data)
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
            let target = PeerClient.Target(address: address, fingerprint: fingerprint, session: session)
            let held = await client.heldBytes(target, fileId: "waits.bin", token: stopped.token)
            guard case .held(let offset) = held else {
                Issue.record("not held: \(held)")
                return
            }
            try #require(offset > 0)
            progress = []
            let fractions = Fractions()
            let outcome = await client.sendRest(of: outgoing.url, target, fileId: "waits.bin", token: stopped.token, from: offset) {
                fractions.add($0)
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
            let target = PeerClient.Target(address: address, fingerprint: fingerprint, session: "unknown")
            #expect(await client.heldBytes(target, fileId: "f", token: "t") == .status(404))
            let away = PeerClient.Target(address: PeerAddress(host: "127.0.0.1", port: 1), fingerprint: fingerprint, session: "s")
            #expect(await client.heldBytes(away, fileId: "f", token: "t") == .unreachable)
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
