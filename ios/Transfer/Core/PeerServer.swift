import CryptoKit
import Foundation

enum ReceiveFailure: Error {
    case checksum, storage, interrupted
}

/// What the server asks of the app. Files are named by session and file id, since ids are the sender's choice.
@MainActor
protocol PeerServerDelegate: AnyObject {
    var selfInfo: DeviceInfo { get }
    func peerRegistered(_ info: DeviceInfo, address: String)
    func textReceived(_ text: String, from info: DeviceInfo)
    /// Whether the files are wanted. Suspends until the user has answered or the time to answer is over.
    func shouldAccept(_ files: [String: FileMeta], from info: DeviceInfo, session: String) async -> Bool
    func fileProgress(session: String, fileId: String, received: Int64, total: Int64)
    func fileReceived(session: String, fileId: String, at url: URL)
    func fileFailed(session: String, fileId: String, _ failure: ReceiveFailure)
}

/// The LocalSend v2 endpoints, answered the way the desktop answers them (src/main/transfer/http-server.ts).
@MainActor
final class PeerServer {
    weak var delegate: PeerServerDelegate?
    private var sessions = SessionManager()
    private let receiveDirectory: URL
    private var sweep: Task<Void, Never>?

    init(receiveDirectory: URL) {
        self.receiveDirectory = receiveDirectory
    }

    func startSweeping() {
        sweep?.cancel()
        sweep = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard let self, let idle = self.sessions.idleSession(now: Date()) else { continue }
                self.endSession(idle)
            }
        }
    }

    func stop() {
        sweep?.cancel()
        sweep = nil
        if let current = sessions.session { endSession(current.id) }
    }

    /// Ends a session whose remaining files will not come
    private func endSession(_ id: String) {
        for fileId in sessions.end(id) ?? [] {
            delegate?.fileFailed(session: id, fileId: fileId, .interrupted)
        }
    }

    func handle(_ request: HTTPRequest) async -> HTTPResponse {
        guard let delegate else { return .message(500, "Not running") }
        switch (request.method, request.path) {
        case ("GET", LocalSend.info):
            return .json(delegate.selfInfo)
        case ("POST", LocalSend.register):
            guard let info: DeviceInfo = await decode(request), LocalSend.isPeerFingerprint(info.fingerprint) else {
                return .message(400, "Invalid body")
            }
            delegate.peerRegistered(info, address: request.remoteIP)
            var own = delegate.selfInfo
            (own.port, own.protocol) = (nil, nil) // a register response leaves both out
            return .json(own)
        case ("POST", LocalSend.prepareUpload):
            return await prepareUpload(request, delegate)
        case ("POST", LocalSend.upload):
            return await upload(request, delegate)
        case ("POST", LocalSend.cancel):
            if let id = request.query["sessionId"] { endSession(id) }
            return HTTPResponse(status: 200)
        default:
            return .message(404, "Not found")
        }
    }

    private func decode<T: Decodable>(_ request: HTTPRequest) async -> T? {
        guard let data = try? await request.body.collect(limit: 8 * 1024 * 1024) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    private func prepareUpload(_ request: HTTPRequest, _ delegate: PeerServerDelegate) async -> HTTPResponse {
        guard let body: PrepareUploadRequest = await decode(request),
              LocalSend.isPeerFingerprint(body.info.fingerprint) else { return .message(400, "Invalid body") }

        // A text needs no answer from the user and nothing to upload follows it, so it is taken whatever the session
        // is doing, and a pending request from its own device stays as it was (transfer-chat::REQ-016/AC-03)
        if body.isTextMessage {
            if let text = body.textMessage { delegate.textReceived(text, from: body.info) }
            return HTTPResponse(status: 204)
        }

        guard let id = sessions.open(
            remoteIP: request.remoteIP, fingerprint: body.info.fingerprint, files: body.files, now: Date()
        ) else { return .message(409, "Blocked by another session") }

        if body.files.isEmpty {
            _ = sessions.end(id)
            return HTTPResponse(status: 204)
        }

        guard await delegate.shouldAccept(body.files, from: body.info, session: id) else {
            _ = sessions.end(id)
            return .message(403, "Rejected")
        }
        guard let tokens = sessions.accept(id, now: Date()) else { return .message(403, "Rejected") }
        return .json(PrepareUploadResponse(sessionId: id, files: tokens))
    }

    private func upload(_ request: HTTPRequest, _ delegate: PeerServerDelegate) async -> HTTPResponse {
        guard let id = request.query["sessionId"], let fileId = request.query["fileId"],
              let token = request.query["token"] else { return .message(400, "Missing query params") }
        guard case .accept(let meta, let alreadyReceived) = sessions.upload(
            sessionId: id, fileId: fileId, token: token, remoteIP: request.remoteIP, now: Date()
        ) else { return .message(403, "Invalid token or IP address") }

        let total = request.body.declaredLength ?? meta.size
        // Called for the bytes of a duplicate too: discarding them also keeps the session alive (ADR-0020)
        let progress: @Sendable (Int64) async -> Void = { [weak self] received in
            await self?.bytesArrived(session: id, fileId: fileId, received: received, total: total, report: !alreadyReceived)
        }
        do {
            if alreadyReceived {
                _ = try await Self.consume(request.body, progress: progress) { _ in }
                return HTTPResponse(status: 200)
            }
            let url = try await Self.store(request.body, as: meta, in: receiveDirectory, progress: progress)
            if sessions.markReceived(id, fileId: fileId, now: Date()) {
                delegate.fileReceived(session: id, fileId: fileId, at: url)
            } else {
                // The session ended while the last bytes came in, and the file is already shown as failed
                try? FileManager.default.removeItem(at: url)
            }
            return HTTPResponse(status: 200)
        } catch {
            let failure = error as? ReceiveFailure ?? .interrupted
            if !alreadyReceived, sessions.session?.id == id {
                // The sender gives the whole batch up after one failure, so the rest will not come either
                let missing = sessions.end(id) ?? []
                for other in missing { delegate.fileFailed(session: id, fileId: other, other == fileId ? failure : .interrupted) }
            }
            return .message(500, "Failed to receive file")
        }
    }

    private func bytesArrived(session: String, fileId: String, received: Int64, total: Int64, report: Bool) {
        sessions.touch(session, now: Date())
        if report { delegate?.fileProgress(session: session, fileId: fileId, received: received, total: total) }
    }

    /// Reads the body to its end and returns its size. Progress is reported at most ten times a second.
    private nonisolated static func consume(
        _ body: HTTPBody, progress: @Sendable (Int64) async -> Void, _ write: (Data) throws -> Void
    ) async throws -> Int64 {
        var received: Int64 = 0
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

    /// Writes the body beside the receive folder and moves it there once complete and verified, so a file never shows
    /// its content half written.
    private nonisolated static func store(
        _ body: HTTPBody, as meta: FileMeta, in directory: URL, progress: @Sendable (Int64) async -> Void
    ) async throws -> URL {
        let files = FileManager.default
        let partial = AppFolders.incoming.appendingPathComponent(UUID().uuidString)
        let target: URL
        let handle: FileHandle
        do {
            target = try reserveFile(named: sanitizeFileName(meta.fileName), in: directory)
            guard files.createFile(atPath: partial.path, contents: nil) else { throw ReceiveFailure.storage }
            handle = try FileHandle(forWritingTo: partial)
        } catch { throw ReceiveFailure.storage }

        do {
            var hash = SHA256()
            _ = try await consume(body, progress: progress) { data in
                hash.update(data: data)
                do { try handle.write(contentsOf: data) } catch { throw ReceiveFailure.storage }
            }
            try? handle.close()
            if let expected = meta.sha256, !expected.isEmpty {
                let actual = hash.finalize().map { String(format: "%02x", $0) }.joined()
                guard actual == expected.lowercased() else { throw ReceiveFailure.checksum }
            }
            guard rename(partial.path, target.path) == 0 else { throw ReceiveFailure.storage }
            return target
        } catch {
            try? handle.close()
            try? files.removeItem(at: partial)
            try? files.removeItem(at: target)
            throw error
        }
    }
}
