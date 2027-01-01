import CryptoKit
import Foundation

enum ReceiveFailure: Error {
    case checksum, storage, interrupted
    /// The sender sends more bytes of the file than it stated
    case larger
    /// The sender cancelled the file (transfer-chat::REQ-012/AC-06)
    case cancelled
}

enum Acceptance {
    case accepted, declined
    /// Their messages cannot be kept, as on a full disk
    case noRoom
}

/// What the server asks of the app. Files are named by session and file id, since ids are the sender's choice.
@MainActor
protocol PeerServerDelegate: AnyObject {
    var selfInfo: DeviceInfo { get }
    func peerRegistered(_ info: DeviceInfo, address: String)
    /// Whether the device that sends something is in the list, or can be added to it (ios-client::REQ-001/AC-09): what
    /// comes from one that is not would show nowhere
    func lists(_ info: DeviceInfo, address: String) -> Bool
    /// Whether more messages can be kept. While they cannot, as on a full disk, nothing more is taken.
    var hasRoom: Bool { get }
    /// False when the text could not be kept
    func textReceived(_ text: String, from info: DeviceInfo) -> Bool
    /// Whether the files are wanted. Suspends until the user has answered or the time to answer is over. `asks`: the user
    /// is asked even where files are accepted automatically (discovery::REQ-006/AC-07).
    func shouldAccept(_ files: [String: FileMeta], from info: DeviceInfo, session: String, asks: Bool) async -> Acceptance
    func fileProgress(session: String, fileId: String, received: Int64, total: Int64)
    /// Its sender is told after this that the file arrived
    func fileReceived(session: String, fileId: String, at url: URL)
    func filesFailed(session: String, fileIds: [String], _ failure: ReceiveFailure)
    /// The bytes of a file from a sender that resumes are being kept at `url`, in the app's own data. The file may wait.
    func partialKept(session: String, fileId: String, at url: URL)
    /// The files stopped and wait for their connection (transfer-chat::REQ-012/AC-01)
    func filesWaiting(session: String, fileIds: [String], since: Date)
    /// Waiting files continue (transfer-chat::REQ-012/AC-02)
    func filesResumed(session: String, fileIds: [String])
    /// A resend took waiting files and their kept bytes over (transfer-chat::REQ-014/AC-05)
    func filesTakenOver(_ files: [(session: String, fileId: String)])
    /// The failed files with kept bytes that resends of them continue from (transfer-chat::REQ-014/AC-04), by the id of
    /// the file that resends each: from the same sender, with the same `resumeKey`, size and SHA-256, within their 24
    /// hours. Looked for once for a whole request.
    func keptFiles(fingerprint: String, _ files: [String: FileMeta]) -> [String: Message.ID]
    /// The kept bytes of such a file. They leave it, so they are claimed once; nil when they are gone.
    func claimKept(_ file: Message.ID) -> URL?
    /// The files that arrived whole to keep across a restart changed (transfer-chat::REQ-012/AC-08): these are to be kept
    /// as they are now, and those no longer. One of a file that arrived just now is on disk once `fileReceived` returns.
    func receiptsChanged(_ kept: [KeptReceipt], gone: [KeptReceipt])
}

/// The LocalSend v2 endpoints, answered the way the desktop answers them (src/main/transfer/http-server.ts), with the
/// resume extension (ADR-0028).
@MainActor
final class PeerServer {
    weak var delegate: PeerServerDelegate?
    private var sessions = SessionManager() {
        didSet {
            // The app keeps the receipts across a restart (transfer-chat::REQ-012/AC-08)
            if let changes = sessions.takeReceiptChanges() { delegate?.receiptsChanged(changes.kept, gone: changes.gone) }
        }
    }
    private let receiveDirectory: URL
    private var sweep: Task<Void, Never>?
    /// The time, for tests that move it on
    var now: () -> Date = Date.init

    /// Where the kept bytes of files under way go: the app's own data, out of the user's sight (transfer-chat::REQ-013/AC-01)
    private let partialDirectory: URL

    init(receiveDirectory: URL, partialDirectory: URL = AppFolders.incoming) {
        self.receiveDirectory = receiveDirectory
        self.partialDirectory = partialDirectory
    }

    func startSweeping() {
        sweep?.cancel()
        sweep = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                self?.sweepNow()
            }
        }
    }

    /// Ends idle transfers or makes them wait, and ends waiting ones past the wait limit
    func sweepNow() {
        report(sessions.sweep(now: now()))
    }

    /// Leaves the network: what is under way waits when its sender resumes (ios-client::REQ-011/AC-02). Waiting
    /// transfers stay, for when the app is back.
    func stop() {
        sweep?.cancel()
        sweep = nil
        report(sessions.stop(now: now()))
    }

    private func report(_ result: SessionManager.SweepResult) {
        for stopped in result.waiting {
            delegate?.filesWaiting(session: stopped.sessionId, fileIds: stopped.fileIds, since: stopped.stoppedAt)
        }
        for stopped in result.cleared + result.expired {
            // transfer-chat::REQ-012/AC-05, transfer-chat::REQ-013/AC-01: past the wait limit the kept bytes go
            stopped.partials.forEach { try? FileManager.default.removeItem(at: $0) }
            delegate?.filesFailed(session: stopped.sessionId, fileIds: stopped.fileIds, .interrupted)
        }
    }

    /// The sender cancelled its whole transfer: each file not yet received ends as cancelled, its bytes deleted first
    /// (transfer-chat section B, transfer-chat::REQ-013/AC-02)
    private func senderCancelled(_ id: String) {
        guard let stopped = sessions.cancel(id, now: now()) else { return }
        stopped.partials.forEach { try? FileManager.default.removeItem(at: $0) }
        delegate?.filesFailed(session: id, fileIds: stopped.fileIds, .cancelled)
    }

    func handle(_ request: HTTPRequest) async -> HTTPResponse {
        do { return try await answer(request) } catch {
            // The body was not read, and what is left of it is not either (discovery::REQ-005/AC-01, AC-02)
            let (status, reason) = switch error as? HTTPError {
            case .tooLarge: (413, "The body is too large")
            case .late: (408, "The body took too long")
            case .noRoom: (503, "Too many large requests")
            default: (400, "Invalid body")
            }
            return HTTPResponse(status: status, body: Self.message(reason), closes: true)
        }
    }

    /// Throws when the request's body cannot be read
    private func answer(_ request: HTTPRequest) async throws -> HTTPResponse {
        guard let delegate else { return .message(500, "Not running") }
        switch (request.method, request.path) {
        case ("GET", LocalSend.info):
            return .json(delegate.selfInfo)
        case ("POST", LocalSend.register):
            let info: DeviceInfo = try await Self.read(request, upTo: LocalSend.maxSmallBody)
            guard LocalSend.isPeerFingerprint(info.fingerprint) else { return .message(400, "Invalid body") }
            delegate.peerRegistered(info, address: request.remoteIP)
            var own = delegate.selfInfo
            (own.port, own.protocol) = (nil, nil) // a register response leaves both out
            return .json(own)
        case ("POST", LocalSend.prepareUpload):
            return try await prepareUpload(request, delegate)
        case ("POST", LocalSend.upload):
            return await upload(request, delegate)
        case ("HEAD", LocalSend.upload):
            return heldBytes(request, delegate)
        case ("DELETE", LocalSend.upload):
            return cancelFile(request, delegate)
        case ("POST", LocalSend.cancel):
            if let id = request.query["sessionId"] { senderCancelled(id) }
            return HTTPResponse(status: 200)
        default:
            return .message(404, "Not found")
        }
    }

    /// Off the main actor, on which a list of thousands of files would stop the app
    private nonisolated static func read<T: Decodable & Sendable>(_ request: HTTPRequest, upTo limit: Int) async throws -> T {
        try await request.body.whole(upTo: limit) { data in
            data.count > LocalSend.maxSmallBody ? try await listReader.read(data) : try JSONDecoder().decode(T.self, from: data)
        }
    }

    /// One long list at a time: while it is read it takes many times its size
    private actor ListReader {
        func read<T: Decodable & Sendable>(_ data: Data) throws -> T { try JSONDecoder().decode(T.self, from: data) }
    }
    private static let listReader = ListReader()

    private func prepareUpload(_ request: HTTPRequest, _ delegate: PeerServerDelegate) async throws -> HTTPResponse {
        let body: PrepareUploadRequest = try await Self.read(request, upTo: LocalSend.maxFileList)
        guard LocalSend.isPeerFingerprint(body.info.fingerprint) else { return .message(400, "Invalid body") }
        // discovery::REQ-006/AC-05
        guard body.files.count <= LocalSend.maxFiles else { return .message(413, "Too many files") }
        guard delegate.lists(body.info, address: request.remoteIP) else { return .message(403, "The device list is full") }
        let full = HTTPResponse.message(500, "The storage is full")
        guard delegate.hasRoom else { return full }

        // A text needs no answer from the user and nothing to upload follows it, so it is taken whatever the session
        // is doing, and a pending request from its own device stays as it was (transfer-chat::REQ-016/AC-03)
        if let text = body.textMessage {
            return delegate.textReceived(text, from: body.info) ? HTTPResponse(status: 204) : full
        }

        // Kept for as long as the transfer, a day when it waits: without a text nothing shows (discovery::REQ-006/AC-08)
        let files = body.files.mapValues { file in
            var file = file
            file.preview = nil
            return file
        }
        // The files of the requests that wait stay in memory, so more of them are not taken unasked (discovery::REQ-006/AC-07)
        let asks = files.count + sessions.waitingFiles > LocalSend.maxFiles
        guard let id = sessions.open(
            remoteIP: request.remoteIP, fingerprint: body.info.fingerprint, files: files, now: now()
        ) else { return .message(409, "Blocked by another session") }

        if files.isEmpty {
            _ = sessions.end(id, now: now())
            return HTTPResponse(status: 204)
        }

        let acceptance = await delegate.shouldAccept(files, from: body.info, session: id, asks: asks)
        guard acceptance == .accepted else {
            _ = sessions.end(id, now: now())
            return acceptance == .noRoom ? full : .message(403, "Rejected")
        }
        guard let tokens = sessions.accept(id, now: now()) else { return .message(403, "Rejected") }
        // The resume extension, only for a sender that resumes (ADR-0028)
        let resume = sessions.resumes(id) ? await takeUpKept(id, files, from: body.info.fingerprint, delegate) : nil
        return .json(PrepareUploadResponse(sessionId: id, files: tokens, resume: resume))
    }

    /// The bytes held for each accepted file of a request that resumes: a resend takes over a waiting file of the same
    /// sender (transfer-chat::REQ-014/AC-05), or else the kept bytes of a failed one (transfer-chat::REQ-014/AC-04).
    private func takeUpKept(
        _ id: String, _ files: [String: FileMeta], from fingerprint: String, _ delegate: PeerServerDelegate
    ) async -> [String: Int64] {
        var bytes = files.mapValues { _ in Int64(0) }
        let taken = sessions.takeOverWaiting(fingerprint: fingerprint, files, now: now())
        if !taken.isEmpty { delegate.filesTakenOver(taken.values.map { ($0.sessionId, $0.fileId) }) }
        for (fileId, waiting) in taken {
            guard let held = waiting.held, let meta = files[fileId] else { continue }
            guard held.count <= meta.size, FileManager.default.fileExists(atPath: held.url.path) else {
                try? FileManager.default.removeItem(at: held.url)
                continue
            }
            bytes[fileId] = goOn(id, fileId: fileId, from: held, delegate)
        }
        for (fileId, kept) in delegate.keptFiles(fingerprint: fingerprint, files.filter { taken[$0.key] == nil }) {
            guard let size = files[fileId]?.size, let url = delegate.claimKept(kept) else { continue }
            // Before they are read, so that an app closed meanwhile finds them at its next start (transfer-chat::REQ-013/AC-01)
            delegate.partialKept(session: id, fileId: fileId, at: url)
            // Read off the main actor: a large file takes a while
            let held = await Task.detached {
                await SessionManager.Held.reading(url, upTo: size) { [weak self] in await self?.partRead(id, fileId) == true }
            }.value
            if let held { bytes[fileId] = goOn(id, fileId: fileId, from: held, delegate) } else { try? FileManager.default.removeItem(at: url) }
        }
        return bytes
    }

    /// Lets a file of the transfer go on from bytes held already, and returns how many they are
    private func goOn(_ id: String, fileId: String, from held: SessionManager.Held, _ delegate: PeerServerDelegate) -> Int64 {
        guard sessions.holdPartial(id, fileId: fileId, held) else {
            try? FileManager.default.removeItem(at: held.url)
            return 0
        }
        delegate.partialKept(session: id, fileId: fileId, at: held.url)
        return held.count
    }

    private struct UploadQuery {
        let session: String, file: String, token: String
        init?(_ request: HTTPRequest) {
            guard let session = request.query["sessionId"], let file = request.query["fileId"],
                  let token = request.query["token"] else { return nil }
            (self.session, self.file, self.token) = (session, file, token)
        }
    }

    /// POST upload: the file, or with `Upload-Offset` the file from that byte on (ADR-0028)
    private func upload(_ request: HTTPRequest, _ delegate: PeerServerDelegate) async -> HTTPResponse {
        guard let query = UploadQuery(request) else { return .message(400, "Missing query params") }
        let id = query.session, fileId = query.file
        let decision = sessions.upload(sessionId: id, fileId: fileId, token: query.token, remoteIP: request.remoteIP, now: now())
        if case .confirm = decision {
            // A file that arrived whole in a transfer that ended: its sender confirms it (transfer-chat::REQ-012/AC-08)
            _ = try? await Self.consume(request.body, from: 0, progress: { _ in }) { _ in }
            return HTTPResponse(status: 200)
        }
        guard case .accept(let meta, let alreadyReceived) = decision else { return .message(403, "Invalid token or IP address") }

        // Called for the bytes of a duplicate too: discarding them also keeps the session alive (ADR-0020)
        let progress: @Sendable (Int64) async -> Void = { [weak self] received in
            await self?.bytesArrived(session: id, fileId: fileId, received: received, total: meta.size, report: !alreadyReceived)
        }
        if alreadyReceived {
            _ = try? await Self.consume(request.body, from: 0, progress: progress) { _ in }
            return HTTPResponse(status: 200)
        }

        let wanted: Int64?
        if let text = request.headers["upload-offset"] {
            guard text.allSatisfy(\.isASCII), text.allSatisfy(\.isNumber), let value = Int64(text) else {
                return .message(400, "Invalid Upload-Offset")
            }
            wanted = value
        } else {
            wanted = nil
        }
        // One request per file at a time: a second one would write into the same bytes
        guard sessions.beginUpload(id, fileId: fileId, abort: request.abort) else {
            return HTTPResponse(status: 409, body: Self.message("Upload in progress"), closes: true)
        }
        defer { sessions.endUpload(id, fileId: fileId) }

        var partial = sessions.partial(id, fileId: fileId)
        let held = partial?.count ?? 0
        if let wanted, wanted != held {
            return HTTPResponse(
                status: 409, body: Self.message("Upload-Offset differs from the bytes held"),
                headers: ["Upload-Offset": String(held)], closes: true
            )
        }
        if wanted == nil, let old = partial {
            // Without the header the file starts from zero, and what was held goes
            try? FileManager.default.removeItem(at: old.url)
            sessions.dropPartial(id, fileId: fileId)
            partial = nil
        }
        var bytes: SessionManager.Held
        if let partial {
            bytes = partial
        } else {
            bytes = SessionManager.Held(url: partialDirectory.appendingPathComponent(UUID().uuidString))
            sessions.holdPartial(id, fileId: fileId, bytes.url)
            if sessions.keeps(id, fileId: fileId) { delegate.partialKept(session: id, fileId: fileId, at: bytes.url) }
        }
        let target = bytes.url

        do {
            let url = try await Self.store(request.body, as: meta, into: &bytes, in: receiveDirectory, progress: progress)
            if sessions.markReceived(id, fileId: fileId, now: now()) {
                delegate.fileReceived(session: id, fileId: fileId, at: url)
            } else {
                // The transfer ended while the last bytes came in, or the file was cancelled: it is already shown as failed
                try? FileManager.default.removeItem(at: url)
            }
            return HTTPResponse(status: 200)
        } catch {
            let failure = error as? ReceiveFailure ?? .interrupted
            // A broken connection of a transfer that resumes keeps the bytes: the file waits (transfer-chat::REQ-012/AC-01,
            // transfer-chat::REQ-013/AC-01), also when the transfer went waiting meanwhile
            if failure == .interrupted, sessions.keeps(id, fileId: fileId) {
                sessions.wrote(id, fileId: fileId, bytes)
                return .message(500, "Failed to receive file")
            }
            try? FileManager.default.removeItem(at: target)
            sessions.dropPartial(id, fileId: fileId)
            // This request answers for itself: ending the transfer must not close its connection before the answer
            sessions.endUpload(id, fileId: fileId)
            if sessions.resumes(id) {
                // This file ends alone; the other files go on (transfer-chat section C)
                if sessions.fileFailed(id, fileId: fileId, now: now()) { delegate.filesFailed(session: id, fileIds: [fileId], failure) }
            } else if sessions.session?.id == id {
                // A plain sender gives the whole batch up after one failure, so the rest will not come either
                let missing = sessions.end(id, now: now()) ?? []
                delegate.filesFailed(session: id, fileIds: missing.filter { $0 == fileId }, failure)
                delegate.filesFailed(session: id, fileIds: missing.filter { $0 != fileId }, .interrupted)
            }
            // A file that is too large may go on for ever
            return HTTPResponse(status: 500, body: Self.message("Failed to receive file"), closes: failure == .larger)
        }
    }

    /// HEAD upload: how many bytes are held for a file (ADR-0028)
    private func heldBytes(_ request: HTTPRequest, _ delegate: PeerServerDelegate) -> HTTPResponse {
        guard let query = UploadQuery(request) else { return HTTPResponse(status: 400) }
        let answer = sessions.resumeQuery(
            sessionId: query.session, fileId: query.file, token: query.token, remoteIP: request.remoteIP, now: now()
        )
        let held: Int64
        switch answer {
        case .reject(let status):
            return HTTPResponse(status: status)
        case .received(let size, let resumed):
            if let resumed { delegate.filesResumed(session: query.session, fileIds: resumed) }
            held = size
        case .held(let resumed):
            if let resumed { delegate.filesResumed(session: query.session, fileIds: resumed) }
            held = sessions.partial(query.session, fileId: query.file)?.count ?? 0
        }
        return HTTPResponse(status: 204, headers: ["Upload-Offset": String(held)])
    }

    /// DELETE upload: the sender cancelled a waiting file (transfer-chat::REQ-012/AC-06)
    private func cancelFile(_ request: HTTPRequest, _ delegate: PeerServerDelegate) -> HTTPResponse {
        guard let query = UploadQuery(request) else { return HTTPResponse(status: 400) }
        guard let partial = sessions.cancelFile(sessionId: query.session, fileId: query.file, token: query.token, now: now()) else {
            return HTTPResponse(status: 404)
        }
        // transfer-chat::REQ-013/AC-02: the bytes held go at once
        if let partial { try? FileManager.default.removeItem(at: partial) }
        delegate.filesFailed(session: query.session, fileIds: [query.file], .cancelled)
        return HTTPResponse(status: 204)
    }

    /// The user cancels a waiting file this phone receives (transfer-chat::REQ-012/AC-06): its kept bytes go at once
    /// (transfer-chat::REQ-013/AC-02), and its sender asking about it learns it. Nil when the file does not wait.
    func cancelWaiting(session: String, fileId: String) -> SessionManager.OwnCancel? {
        guard let cancel = sessions.cancelWaiting(sessionId: session, fileId: fileId, now: now()) else { return nil }
        if let partial = cancel.partial { try? FileManager.default.removeItem(at: partial) }
        return cancel
    }

    /// The files that arrived whole, by `KeptReceipt.key`
    var receipts: [String: KeptReceipt] { sessions.receipts }

    /// A file that arrived whole, kept from before a restart: its sender asking about it learns that it arrived until 24
    /// hours from its transfer's end are over (transfer-chat::REQ-012/AC-08)
    func rememberReceipt(_ receipt: KeptReceipt) {
        sessions.rememberReceipt(receipt)
    }

    /// A cancel of this phone's kept from before a restart: its sender asking about the file learns it until the 24
    /// hours from `stoppedAt` are over (transfer-chat::REQ-012/AC-05, AC-06)
    func rememberCancel(session: String, fileId: String, token: String, stoppedAt: Date) {
        sessions.rememberCancel(sessionId: session, fileId: fileId, token: token, stoppedAt: stoppedAt)
    }

    /// A part of the bytes kept for a file has been read. Whether to go on: cancelled or taken over while its transfer
    /// waited, the file is given up at once, not when all of them are read.
    private func partRead(_ session: String, _ fileId: String) -> Bool {
        // Reading them keeps the transfer from going idle as bytes arriving do (ADR-0020)
        sessions.touch(session, now: now())
        return sessions.awaits(session, fileId: fileId)
    }

    private func bytesArrived(session: String, fileId: String, received: Int64, total: Int64, report: Bool) {
        sessions.touch(session, now: now())
        if report { delegate?.fileProgress(session: session, fileId: fileId, received: received, total: total) }
    }

    private static func message(_ text: String) -> Data {
        (try? JSONEncoder().encode(["message": text])) ?? Data()
    }

    /// Reads the body to its end and returns the bytes of the file it reaches, counting from `start`. Progress is
    /// reported at most ten times a second.
    private nonisolated static func consume(
        _ body: HTTPBody, from start: Int64, progress: @Sendable (Int64) async -> Void, _ write: (Data) throws -> Void
    ) async throws -> Int64 {
        var received = start
        var lastReport = ContinuousClock.now
        while let data = try await body.next() {
            try write(data)
            received += Int64(data.count)
            if lastReport.duration(to: .now) >= .milliseconds(100) {
                lastReport = .now
                await progress(received)
            }
        }
        await progress(received)
        return received
    }

    /// Writes the body into the held bytes in the app's own data, after the ones `held` covers, and moves the file to
    /// the receive folder once complete and verified, so a file never shows its content half written. The checksum
    /// covers the whole file: it goes on from `held`'s, and `held` ends up covering every byte written. The held bytes
    /// stay where they are when this throws: the caller decides whether they are kept. They never become more than the
    /// size the file was accepted by (transfer-chat::REQ-008/AC-05).
    private nonisolated static func store(
        _ body: HTTPBody, as meta: FileMeta, into held: inout SessionManager.Held, in directory: URL,
        progress: @Sendable (Int64) async -> Void
    ) async throws -> URL {
        // What the body announces is judged before any of it is taken; one that announces nothing, as its bytes arrive
        if let announced = body.declaredLength, announced > max(0, meta.size) - held.count { throw ReceiveFailure.larger }
        let files = FileManager.default
        let partial = held.url
        let target: URL
        do { target = try reserveFile(named: sanitizeFileName(meta.fileName), in: directory) } catch { throw ReceiveFailure.storage }
        let handle: FileHandle
        do {
            if !files.fileExists(atPath: partial.path) {
                guard files.createFile(atPath: partial.path, contents: nil) else { throw ReceiveFailure.storage }
            }
            handle = try FileHandle(forWritingTo: partial)
            // Only the bytes the checksum covers are held
            try handle.truncate(atOffset: UInt64(held.count))
            try handle.seek(toOffset: UInt64(held.count))
        } catch {
            try? files.removeItem(at: target)
            throw ReceiveFailure.storage
        }

        do {
            _ = try await consume(body, from: held.count, progress: progress) { data in
                guard held.count + Int64(data.count) <= meta.size else { throw ReceiveFailure.larger }
                do { try handle.write(contentsOf: data) } catch { throw ReceiveFailure.storage }
                held.digest.update(data: data)
                held.count += Int64(data.count)
            }
            try? handle.close()
            if let expected = meta.sha256, !expected.isEmpty {
                let actual = held.digest.finalize().map { String(format: "%02x", $0) }.joined()
                guard actual == expected.lowercased() else { throw ReceiveFailure.checksum }
            }
            guard rename(partial.path, target.path) == 0 else { throw ReceiveFailure.storage }
            return target
        } catch {
            try? handle.close()
            // The reserved name is let go; a resumed file reserves one again
            try? files.removeItem(at: target)
            throw error
        }
    }
}
