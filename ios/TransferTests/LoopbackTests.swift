import Foundation
import Testing
@testable import Transfer

/// The server and the client against each other over real TLS on this machine.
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
    var uploading: [CheckedContinuation<Void, Never>] = []
    var texts: [String] = []
    var received: [String: URL] = [:]
    var failures: [String: ReceiveFailure] = [:]

    private let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let client = PeerClient()
    private let own = DeviceInfo(alias: "Client", fingerprint: "AA:BB", port: 2, protocol: "https")
    private let another = DeviceInfo(alias: "Another", fingerprint: "CC:DD", port: 3, protocol: "https")

    func peerRegistered(_ info: DeviceInfo, address: String) { texts.append("\(info.alias)@\(address)") }
    func textReceived(_ text: String, from info: DeviceInfo) { texts.append(text) }
    func shouldAccept(_ files: [String: FileMeta], from info: DeviceInfo, session: String) async -> Bool {
        guard answersLater else { return accepts }
        return await withCheckedContinuation { asking.append($0) }
    }

    func beforeUpload() async {
        guard holdsUploads else { return }
        await withCheckedContinuation { uploading.append($0) }
    }
    func fileProgress(session: String, fileId: String, received: Int64, total: Int64) {}
    func fileReceived(session: String, fileId: String, at url: URL) { received[fileId] = url }
    func fileFailed(session: String, fileId: String, _ failure: ReceiveFailure) { failures[fileId] = failure }

    private func withServer(_ body: (PeerAddress, String) async throws -> Void) async throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let identity = try Identity.loadOrCreate()
        selfInfo.fingerprint = identity.fingerprint
        let routes = PeerServer(receiveDirectory: folder)
        routes.delegate = self
        let server = HTTPServer(identity: identity.secIdentity) { [weak self] request in
            if request.path == LocalSend.upload { await self?.beforeUpload() }
            return await routes.handle(request)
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
}

private final class TrustAll: NSObject, URLSessionDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession, didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        (.useCredential, challenge.protectionSpace.serverTrust.map(URLCredential.init(trust:)))
    }
}
