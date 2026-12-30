import CryptoKit
import Foundation
import Network
import Testing
@testable import Transfer

/// The suites that make an AppModel, one test at a time: every model takes the app's port, and at its start clears
/// the app's folder of kept bytes
@Suite(.serialized) enum WholeApp {}

/// A receiver in this process for the whole app to send to: a PeerServer with its own identity that records what
/// arrives. In `holds` mode each request waits for the test to answer it; otherwise it is answered once a text came or
/// after a second, and uploads wait for a text (at most three seconds), so the order of `events` shows whether the text
/// went out during the ask, after the answer, or after the upload.
@MainActor
final class StubReceiver: PeerServerDelegate {
    var selfInfo: DeviceInfo
    var holds = true
    /// Uploads wait in `heldUploads` until the test lets them go on
    var holdsUploads = false
    /// The id of a file whose uploads wait in `heldUploads` while the others go on
    var holdsFile: String?
    /// The id of a file the answer to a request leaves out, as a receiver that accepts only some files does
    var declinesFile: String?
    /// The id of a file whose upload has its connection dropped as it comes, which makes it wait at a sender that resumes
    var cutsFile: String?
    private(set) var heldUploads: [CheckedContinuation<Void, Never>] = []
    private(set) var received: [URL] = []
    private(set) var asks: [[String]] = []
    /// The resumeKey of each file asked about, by ask
    private(set) var resumeKeys: [[String?]] = []
    /// The `Upload-Offset` of each upload that came, nil for one from the first byte
    private(set) var uploadOffsets: [String?] = []
    /// The uploads that were answered
    private(set) var uploadsEnded = 0
    private(set) var answers: [CheckedContinuation<Bool, Never>] = []
    private(set) var texts: [String] = []
    private(set) var events: [String] = []
    /// How the files that failed here failed, in order
    private(set) var failures: [ReceiveFailure] = []
    /// The times a device registered with it
    private(set) var registrations = 0
    /// The cancels of waiting files that reached it (DELETE upload)
    private(set) var deletes = 0
    private var textWaiters: [() -> Void] = []
    private var server: HTTPServer?
    private let routes: PeerServer
    private let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

    init(statesMarker: Bool) throws {
        let identity = try Identity.loadOrCreate(
            tag: Data("com.aloongplanet.transfer.ios.tests.stub-receiver".utf8), label: "Transfer test stub receiver"
        )
        selfInfo = DeviceInfo(
            alias: "Stub", version: "2.0", deviceModel: "Mac", deviceType: "desktop", fingerprint: identity.fingerprint,
            port: nil, protocol: "https", download: false, textsAlongsideFiles: statesMarker ? true : nil
        )
        try FileManager.default.createDirectory(at: folder.appendingPathComponent("partial"), withIntermediateDirectories: true)
        let routes = PeerServer(receiveDirectory: folder, partialDirectory: folder.appendingPathComponent("partial"))
        self.routes = routes
        routes.delegate = self
        server = HTTPServer(identity: identity.secIdentity) { [weak self] request in
            if request.path == LocalSend.upload, request.method == "DELETE" { await self?.countDelete() }
            if request.path == LocalSend.upload, request.method == "POST" { await self?.uploadCame(request.headers["upload-offset"]) }
            if request.path == LocalSend.upload, request.method == "POST", let cut = await self?.cutsFile,
               request.query["fileId"] == cut {
                request.abort()
                return HTTPResponse(status: 500, closes: true)
            }
            if request.path == LocalSend.upload { await self?.beforeUpload(of: request.query["fileId"]) }
            let response = await routes.handle(request)
            if request.path == LocalSend.upload, request.method == "POST" { await self?.uploadEnded() }
            if request.path == LocalSend.prepareUpload, let declined = await self?.declinesFile,
               var answer = try? JSONDecoder().decode(PrepareUploadResponse.self, from: response.body) {
                answer.files[declined] = nil
                return .json(answer)
            }
            return response
        }
    }

    func start() async throws -> Int {
        let port = try await server!.start(port: 54_517)
        selfInfo.port = port
        return port
    }

    /// Starts on exactly `port`, as a receiver started again at the same address, waiting while a listener that is
    /// closing still has it
    func start(exactly port: Int) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while true {
            do {
                selfInfo.port = try await server!.start(port: port, attempts: 1)
                return
            } catch where ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(50))
            }
        }
    }

    func stop() {
        server?.stop()
        try? FileManager.default.removeItem(at: folder)
    }

    func answer(_ index: Int, _ accept: Bool) { answers[index].resume(returning: accept) }

    private func textCame(within seconds: Double) async {
        guard texts.isEmpty else { return }
        await withCheckedContinuation { (resume: CheckedContinuation<Void, Never>) in
            var resumed = false
            let once = { if !resumed { resumed = true; resume.resume() } }
            textWaiters.append(once)
            Task { try? await Task.sleep(for: .seconds(seconds)); once() }
        }
    }

    func releaseUploads() {
        holdsUploads = false
        holdsFile = nil
        heldUploads.forEach { $0.resume() }
        heldUploads = []
    }

    private func countDelete() { deletes += 1 }
    private func uploadCame(_ offset: String?) { uploadOffsets.append(offset) }
    private func uploadEnded() { uploadsEnded += 1 }

    /// The receiver's time moves past its idle timeout: a transfer under way from a sender that resumes waits
    func goIdle() {
        routes.now = { Date() + LocalSend.sessionIdle }
        routes.sweepNow()
    }

    /// The size of the bytes kept for files under way, by file
    func keptSizes() -> [Int] {
        let partial = folder.appendingPathComponent("partial")
        let names = (try? FileManager.default.contentsOfDirectory(atPath: partial.path)) ?? []
        return names.compactMap { try? FileManager.default.attributesOfItem(atPath: partial.appendingPathComponent($0).path)[.size] as? Int }
    }

    private func beforeUpload(of fileId: String?) async {
        if holdsUploads || (fileId != nil && fileId == holdsFile) { await withCheckedContinuation { heldUploads.append($0) } }
        guard !holds else { return }
        await textCame(within: 3)
        events.append("upload")
    }

    func peerRegistered(_ info: DeviceInfo, address: String) { registrations += 1 }
    let hasRoom = true
    func textReceived(_ text: String, from info: DeviceInfo) -> Bool {
        texts.append(text)
        events.append("text")
        textWaiters.forEach { $0() }
        textWaiters = []
        return true
    }
    func lists(_ info: DeviceInfo, address: String) -> Bool { true }
    func shouldAccept(_ files: [String: FileMeta], from info: DeviceInfo, session: String, asks: Bool) async -> Acceptance {
        self.asks.append(files.values.map(\.fileName))
        resumeKeys.append(files.values.map(\.resumeKey))
        guard holds else {
            await textCame(within: 1)
            events.append("answer")
            return .accepted
        }
        return await withCheckedContinuation { answers.append($0) } ? .accepted : .declined
    }
    func fileProgress(session: String, fileId: String, received: Int64, total: Int64) {}
    func fileReceived(session: String, fileId: String, at url: URL) { received.append(url) }
    func filesFailed(session: String, fileIds: [String], _ failure: ReceiveFailure) { failures += fileIds.map { _ in failure } }
    func partialKept(session: String, fileId: String, at url: URL) {}
    func filesWaiting(session: String, fileIds: [String], since: Date) {}
    func filesResumed(session: String, fileIds: [String]) {}
    func filesTakenOver(_ files: [(session: String, fileId: String)]) {}
    func keptFiles(fingerprint: String, _ files: [String: FileMeta]) -> [String: Message.ID] { [:] }
    func claimKept(_ file: Message.ID) -> URL? { nil }
    func receiptsChanged(_ kept: [KeptReceipt], gone: [KeptReceipt]) {}
}

/// A folder of its own for the app's saved data, so that a test can start the app again on what it saved
func withStorage(_ body: (Storage) async throws -> Void) async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try await body(Storage(folder: folder, retriesAfter: .zero))
}

extension Storage {
    /// Storage of its own for an app that is not started again
    static func temporary() -> Storage {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return Storage(folder: folder)
    }

    /// What an earlier run saved
    func save(messages: [Message] = [], receipts: [KeptReceipt] = []) {
        let store = openMessages()
        for message in messages { store.save(message) }
        receipts.forEach(store.keep)
        store.commit()
    }

    /// Every message, in the order they came
    func loadMessages(of peers: String...) -> [Message] {
        let store = openMessages()
        return peers.flatMap(store.messages)
    }
}

extension MessageStore {
    /// The messages of a conversation, in their order
    func messages(of peer: String) -> [Message] { places(of: peer).compactMap(message) }
}

extension AppModel {
    /// The messages of a conversation as it shows them
    func conversation(_ peer: String) -> [Message] {
        let conversation = conversation(with: peer)
        return conversation.places.compactMap { row($0, in: conversation)?.message }
    }
}

/// Stands in for the activity that keeps the app running in the background, which iOS grants as soon as it begins
@MainActor
final class FakeActivity: BackgroundActivity {
    var onExpired: (() -> Void)?
    private(set) var isRunning = false
    /// The files it covers, as they stand
    var state: () -> TransferBatch = { TransferBatch(files: [:], progress: [:]) }

    func begin() { isRunning = true }
    func end() { isRunning = false }
}

/// The whole app, in front, with a stand-in receiver added as a device
@MainActor
func withApp(
    statesMarker: Bool = true, storage: Storage = .temporary(), library: PhotoLibrary = PhotoKitLibrary(),
    activity: FakeActivity? = nil, _ body: (AppModel, StubReceiver, String) async throws -> Void
) async throws {
    let stub = try StubReceiver(statesMarker: statesMarker)
    let port = try await stub.start()
    defer { stub.stop() }
    let model = activity.map { fake in
        AppModel(usesMulticast: false, storage: storage, library: library) { state in
            fake.state = state
            return fake
        }
    } ?? AppModel(usesMulticast: false, storage: storage, library: library)
    model.enterForeground()
    defer { model.enterBackground() }
    try await until("the phone's server") { model.isRunning }
    let peer = try await model.addDevice(#require(HostInput("127.0.0.1:\(port)")))
    defer { if let device = model.device(peer) { model.removeDevice(device) } }
    try await body(model, stub, peer)
}

/// A peer that answers every connection with what a test writes on it, as no server of this app would. Its certificate is
/// that of the stand-in receiver, not the app's own.
@MainActor
func withRawPeer(
    _ answer: @escaping @Sendable (NWConnection) async throws -> Void, _ body: (PeerAddress, String) async throws -> Void
) async throws {
    let identity = try Identity.loadOrCreate(
        tag: Data("com.aloongplanet.transfer.ios.tests.stub-receiver".utf8), label: "Transfer test stub receiver"
    )
    let tls = NWProtocolTLS.Options()
    sec_protocol_options_set_local_identity(tls.securityProtocolOptions, try #require(sec_identity_create(identity.secIdentity)))
    // Any port: that of the test before can still be taken
    let listener = try NWListener(using: NWParameters(tls: tls, tcp: .init()), on: .any)
    listener.newConnectionHandler = { connection in
        connection.start(queue: .global())
        Task { try? await answer(connection) }
    }
    listener.start(queue: .global())
    defer { listener.cancel() }
    try await until("the listener") { listener.state == .ready }
    try await body(PeerAddress(host: "127.0.0.1", port: Int(try #require(listener.port).rawValue)), identity.fingerprint)
}

/// Accepts any certificate, for requests a test makes by hand
final class TrustAll: NSObject, URLSessionDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession, didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        (.useCredential, challenge.protectionSpace.serverTrust.map(URLCredential.init(trust:)))
    }
}

/// A sender made by hand: asks a receiver at `port` to take one file "f", and uploads it, cut or in one piece
struct RawSender {
    let port: Int
    let info: DeviceInfo
    private let session = URLSession(configuration: .ephemeral, delegate: TrustAll(), delegateQueue: nil)

    init(port: Int, as info: DeviceInfo) {
        self.port = port
        self.info = info
    }

    /// Asks to send `data` as "f", stating the resume key `key` when `resumes`
    func prepare(_ data: Data, resumes: Bool = true, key: String = "k", type: String = "x") async throws -> PrepareUploadResponse {
        let sha256 = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        let meta = FileMeta(id: "f", fileName: "cut.bin", size: Int64(data.count), fileType: type, sha256: sha256, resumeKey: resumes ? key : nil)
        return try JSONDecoder().decode(PrepareUploadResponse.self, from: await offer(meta).body)
    }

    /// Asks to send the file `meta` as "f", and returns the answer as it came
    func offer(_ meta: FileMeta) async throws -> (body: Data, status: Int) {
        var prepare = URLRequest(url: URL(string: "https://127.0.0.1:\(port)\(LocalSend.prepareUpload)")!)
        prepare.httpMethod = "POST"
        let body = try JSONEncoder().encode(PrepareUploadRequest(info: info, files: ["f": meta]))
        let (answer, response) = try await session.upload(for: prepare, from: body)
        return (answer, try #require(response as? HTTPURLResponse).statusCode)
    }

    func request(_ answer: PrepareUploadResponse, _ method: String, offset: Int64? = nil) -> URLRequest {
        let query = "sessionId=\(answer.sessionId)&fileId=f&token=\(answer.files["f"]!)"
        var request = URLRequest(url: URL(string: "https://127.0.0.1:\(port)\(LocalSend.upload)?\(query)")!)
        request.httpMethod = method
        if let offset { request.setValue(String(offset), forHTTPHeaderField: "Upload-Offset") }
        return request
    }

    /// The sender's cancel of its whole transfer (POST cancel)
    func cancelRequest(_ answer: PrepareUploadResponse) -> URLRequest {
        var request = URLRequest(url: URL(string: "https://127.0.0.1:\(port)\(LocalSend.cancel)?sessionId=\(answer.sessionId)")!)
        request.httpMethod = "POST"
        return request
    }

    func send(_ request: URLRequest, _ body: Data? = nil) async throws -> HTTPURLResponse {
        let (_, response) = if let body { try await session.upload(for: request, from: body) } else { try await session.data(for: request) }
        return try #require(response as? HTTPURLResponse)
    }

    /// Starts the upload, from byte `start` on, and writes only the bytes before `cut`; the request stays open until
    /// `Cut.end()`
    func startCut(_ answer: PrepareUploadResponse, _ data: Data, from start: Int = 0, at cut: Int) throws -> Cut {
        var streams: (InputStream?, OutputStream?) = (nil, nil)
        Stream.getBoundStreams(withBufferSize: 1 << 20, inputStream: &streams.0, outputStream: &streams.1)
        let output = try #require(streams.1)
        var request = request(answer, "POST", offset: start == 0 ? nil : Int64(start))
        request.httpBodyStream = streams.0
        let task = session.dataTask(with: request)
        task.resume()
        output.open()
        let part = data[start..<cut]
        _ = part.withUnsafeBytes { output.write($0.bindMemory(to: UInt8.self).baseAddress!, maxLength: part.count) }
        return Cut(task: task, output: output)
    }

    struct Cut {
        let task: URLSessionDataTask
        let output: OutputStream
        /// Sends more of the body
        func write(_ part: Data) {
            _ = part.withUnsafeBytes { output.write($0.bindMemory(to: UInt8.self).baseAddress!, maxLength: part.count) }
        }

        /// Breaks the connection. The body stream closes only after: closed first, it would end the body as complete.
        func end() async {
            task.cancel()
            while task.state != .completed { try? await Task.sleep(for: .milliseconds(2)) }
            output.close()
        }
    }
}

/// A TLS connection to a server on this machine, on which a test writes what it likes
func rawConnection(to port: Int) -> NWConnection {
    let tls = NWProtocolTLS.Options()
    sec_protocol_options_set_verify_block(tls.securityProtocolOptions, { _, _, done in done(true) }, .global())
    let connection = NWConnection(host: "127.0.0.1", port: .init(rawValue: UInt16(port))!, using: NWParameters(tls: tls, tcp: .init()))
    connection.start(queue: .global())
    return connection
}
