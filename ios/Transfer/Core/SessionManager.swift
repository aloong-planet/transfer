import CryptoKit
import Foundation

/// The receiving side's session: at most one at a time, pending until the user answers and active until every accepted
/// file is in. A transfer from a sender that resumes waits when it goes idle, outside that one session
/// (transfer-chat::REQ-012). State and judgement only, with the time passed in (the rules of src/main/transfer/session.ts).
struct SessionManager {
    enum Phase { case pending, active }

    struct Session {
        let id: String
        var remoteIP: String
        let fingerprint: String
        let requested: [String: FileMeta]
        var phase = Phase.pending
        /// File id -> upload token
        var tokens: [String: String] = [:]
        /// Accepted files that have not arrived yet
        var missing: Set<String> = []
        var lastActivity: Date
        /// Every requested file carries a resumeKey: the sender resumes (transfer-chat::REQ-015)
        let resumable: Bool
        /// File id -> the bytes held for it so far
        var partials: [String: Held] = [:]
        /// File id -> ends that file's request while it is in flight
        var uploads: [String: () -> Void] = [:]
        /// When the transfer stopped and no byte has flowed since; its wait limit counts from here
        var stoppedAt: Date?
    }

    /// The bytes held for a file, with the checksum of them so far: a file that goes on is not read again, which would
    /// take the session's idle time for a large one (ADR-0020)
    struct Held {
        let url: URL
        var digest = SHA256()
        /// The bytes the digest covers. Bytes past them in the file, from a write that failed, do not count.
        var count: Int64 = 0
    }

    enum UploadDecision {
        case accept(FileMeta, alreadyReceived: Bool)
        case reject
    }

    /// The files of a transfer that stopped before all of them arrived
    struct Stopped: Equatable {
        let sessionId: String
        let fileIds: [String]
        let stoppedAt: Date
        /// The bytes held for those files
        let partials: [URL]
    }

    struct SweepResult {
        /// A plain transfer that went idle, ended (transfer-chat::REQ-015)
        var cleared: [Stopped] = []
        /// A transfer from a sender that resumes that went idle, now waiting (transfer-chat::REQ-012/AC-01)
        var waiting: [Stopped] = []
        /// Waiting transfers past the wait limit, now gone (transfer-chat::REQ-012/AC-05)
        var expired: [Stopped] = []
    }

    /// The answer to a sender asking how many bytes are held for a file (HEAD upload, ADR-0028)
    enum ResumeAnswer: Equatable {
        /// The bytes held are what the caller holds for the file; `resumed`: the files of a waiting transfer that
        /// continues now
        case held(resumed: [String]?)
        /// The file arrived whole
        case received(size: Int64, resumed: [String]?)
        case reject(Int)
    }

    private(set) var session: Session?
    /// Session id -> a waiting transfer. They do not keep the receiver busy (transfer-chat::REQ-012/AC-04).
    private(set) var waiting: [String: Session] = [:]

    /// Opens a pending session and returns its id, or nil when another session is in the way. The same device asking
    /// again while its first request is unanswered replaces that request.
    mutating func open(remoteIP: String, fingerprint: String, files: [String: FileMeta], now: Date) -> String? {
        if let current = session {
            let isRetry = current.phase == .pending && current.remoteIP == remoteIP && current.fingerprint == fingerprint
            guard isRetry else { return nil }
        }
        let id = UUID().uuidString
        let resumable = !files.isEmpty && files.values.allSatisfy { $0.resumeKey != nil }
        session = Session(id: id, remoteIP: remoteIP, fingerprint: fingerprint, requested: files, lastActivity: now, resumable: resumable)
        return id
    }

    /// Accepts every file of the pending session and returns the tokens, or nil when the session is gone.
    mutating func accept(_ id: String, now: Date) -> [String: String]? {
        guard var current = session, current.id == id, current.phase == .pending else { return nil }
        for fileId in current.requested.keys {
            current.tokens[fileId] = UUID().uuidString
            current.missing.insert(fileId)
        }
        current.phase = .active
        current.lastActivity = now
        session = current
        return current.tokens
    }

    /// Whether the session's sender resumes
    func resumes(_ id: String) -> Bool { (active(id) ?? waiting[id])?.resumable == true }

    mutating func upload(sessionId: String, fileId: String, token: String, remoteIP: String, now: Date) -> UploadDecision {
        guard let current = active(sessionId), current.remoteIP == remoteIP, current.tokens[fileId] == token,
              let meta = current.requested[fileId]
        else { return .reject }
        session?.lastActivity = now
        return .accept(meta, alreadyReceived: !current.missing.contains(fileId))
    }

    /// Records a file's request as in flight, with how to end it. False when that file already has one in flight, or
    /// the transfer is not current: a second request would write into the same bytes.
    mutating func beginUpload(_ id: String, fileId: String, abort: @escaping () -> Void) -> Bool {
        guard active(id) != nil, session?.uploads[fileId] == nil else { return false }
        session?.uploads[fileId] = abort
        return true
    }

    /// The file's request is over
    mutating func endUpload(_ id: String, fileId: String) {
        if session?.id == id { session?.uploads[fileId] = nil }
        waiting[id]?.uploads[fileId] = nil
    }

    /// Bytes arrived, so the session is not idle (ADR-0020) and its transfer has not stopped
    mutating func touch(_ id: String, now: Date) {
        guard active(id) != nil else { return }
        session?.lastActivity = now
        session?.stoppedAt = nil
    }

    /// Keeps the bytes received so far for a file of the current transfer
    mutating func holdPartial(_ id: String, fileId: String, _ url: URL) {
        if active(id) != nil { session?.partials[fileId] = Held(url: url) }
    }

    /// The bytes held for a file of the current transfer
    func partial(_ id: String, fileId: String) -> Held? { active(id)?.partials[fileId] }

    /// Records what a request that broke wrote into a file's bytes, also when its transfer went waiting meanwhile
    mutating func wrote(_ id: String, fileId: String, _ held: Held) {
        if session?.id == id, session?.partials[fileId]?.url == held.url { session?.partials[fileId] = held }
        if waiting[id]?.partials[fileId]?.url == held.url { waiting[id]?.partials[fileId] = held }
    }

    /// Forgets the bytes held for a file of the current transfer; the caller deletes them
    mutating func dropPartial(_ id: String, fileId: String) {
        if active(id) != nil { session?.partials[fileId] = nil }
    }

    /// Whether the bytes held for a file outlive a broken request: its transfer resumes and is current or waiting. A
    /// plain transfer's bytes never do (transfer-chat::REQ-015).
    func keeps(_ id: String, fileId: String) -> Bool {
        guard let current = active(id) ?? waiting[id] else { return false }
        return current.resumable && current.partials[fileId] != nil
    }

    /// Records a file that is in place. False when the session ended while the file was being written.
    mutating func markReceived(_ id: String, fileId: String, now: Date) -> Bool {
        guard session?.id == id else { return false }
        session?.missing.remove(fileId)
        session?.partials[fileId] = nil
        session?.uploads[fileId] = nil
        session?.lastActivity = now
        if session?.missing.isEmpty == true { session = nil }
        return true
    }

    /// A file of the current transfer from a sender that resumes failed to land (its SHA-256, the storage): it ends
    /// alone and the other files go on. False when the transfer is no longer current.
    mutating func fileFailed(_ id: String, fileId: String) -> Bool {
        guard active(id) != nil, session?.missing.contains(fileId) == true else { return false }
        session?.missing.remove(fileId)
        session?.tokens[fileId] = nil
        session?.partials[fileId] = nil
        session?.uploads[fileId] = nil
        if session?.missing.isEmpty == true { session = nil }
        return true
    }

    /// Ends the session and returns the files that had not arrived, or nil when it is not the current one.
    mutating func end(_ id: String) -> Set<String>? {
        guard let current = session, current.id == id else { return nil }
        abortUploads(current)
        session = nil
        return current.phase == .pending ? Set(current.requested.keys) : current.missing
    }

    /// A sender asks how many bytes are held for a file (HEAD upload, ADR-0028). A waiting transfer continues on this
    /// answer, from whatever address presents the file's token (transfer-chat::REQ-012/AC-03), unless another request
    /// holds the receiver (409, transfer-chat::REQ-012/AC-04). A file in progress keeps the rule that the address must
    /// match too.
    mutating func resumeQuery(sessionId: String, fileId: String, token: String, remoteIP: String, now: Date) -> ResumeAnswer {
        let current = active(sessionId)
        guard let found = current ?? waiting[sessionId], let expected = found.tokens[fileId] else { return .reject(404) }
        guard expected == token else { return .reject(403) }
        let received = !found.missing.contains(fileId)
        let size = found.requested[fileId]?.size ?? 0
        if let current {
            guard current.remoteIP == remoteIP else { return .reject(403) }
            if received { return .received(size: size, resumed: nil) }
            // The sender asks again: the request it had in flight for this file is gone on its side. Ended here too,
            // so that no late byte lands after the answer; it asks again shortly.
            if let inFlight = current.uploads[fileId] {
                session?.uploads[fileId] = nil
                inFlight()
                return .reject(409)
            }
            return .held(resumed: nil)
        }
        // A waiting transfer continues only when the receiver is free
        guard session == nil else { return .reject(409) }
        var resumed = found
        waiting[sessionId] = nil
        resumed.phase = .active
        resumed.remoteIP = remoteIP
        resumed.lastActivity = now
        session = resumed
        let files = resumed.missing.sorted()
        return received ? .received(size: size, resumed: files) : .held(resumed: files)
    }

    /// The sender cancelled a file of a transfer (DELETE upload, transfer-chat::REQ-012/AC-06): it ends, and so does the
    /// transfer once no file is left. Nil when no such file is waiting or in progress; otherwise the bytes held for it,
    /// for the caller to delete.
    mutating func cancelFile(sessionId: String, fileId: String, token: String) -> URL?? {
        let isCurrent = active(sessionId) != nil
        guard var found = isCurrent ? session : waiting[sessionId], found.missing.contains(fileId),
              found.tokens[fileId] == token else { return nil }
        let partial = found.partials[fileId]?.url
        found.missing.remove(fileId)
        found.tokens[fileId] = nil
        found.partials[fileId] = nil
        let abort = found.uploads.removeValue(forKey: fileId)
        abort?()
        let remains: Session? = found.missing.isEmpty ? nil : found
        if isCurrent { session = remains } else { waiting[sessionId] = remains }
        return .some(partial)
    }

    /// Moves the time on: an idle transfer ends, or waits when its sender resumes (transfer-chat::REQ-012/AC-01), and a
    /// waiting one past the wait limit is gone (transfer-chat::REQ-012/AC-05).
    mutating func sweep(now: Date) -> SweepResult {
        var result = SweepResult()
        if let current = session, current.phase == .active,
           now.timeIntervalSince(current.lastActivity) >= LocalSend.sessionIdle {
            stopCurrent(now: now, into: &result)
        }
        for (id, transfer) in waiting where now.timeIntervalSince(transfer.stoppedAt ?? now) >= LocalSend.waitLimit {
            waiting[id] = nil
            result.expired.append(Self.stopped(transfer, at: transfer.stoppedAt ?? now))
        }
        return result
    }

    /// The app leaves the network (iOS suspends it or ends its background transfer): the current transfer waits when
    /// its sender resumes, and ends otherwise (ios-client::REQ-011/AC-02). A request still asked about ends.
    mutating func stop(now: Date) -> SweepResult {
        var result = SweepResult()
        guard let current = session else { return result }
        if current.phase == .pending {
            session = nil
            result.cleared.append(Self.stopped(current, at: now))
        } else {
            stopCurrent(now: now, into: &result)
        }
        return result
    }

    private mutating func stopCurrent(now: Date, into result: inout SweepResult) {
        guard var current = session else { return }
        session = nil
        abortUploads(current)
        current.uploads = [:]
        current.stoppedAt = current.stoppedAt ?? now
        let stopped = Self.stopped(current, at: current.stoppedAt ?? now)
        if current.resumable {
            waiting[current.id] = current
            result.waiting.append(stopped)
        } else {
            result.cleared.append(stopped)
        }
    }

    private static func stopped(_ transfer: Session, at date: Date) -> Stopped {
        let files = transfer.phase == .pending ? Set(transfer.requested.keys) : transfer.missing
        let ids = files.sorted()
        return Stopped(sessionId: transfer.id, fileIds: ids, stoppedAt: date, partials: ids.compactMap { transfer.partials[$0]?.url })
    }

    private func abortUploads(_ transfer: Session) {
        transfer.uploads.values.forEach { $0() }
    }

    private func active(_ id: String) -> Session? {
        guard let current = session, current.id == id, current.phase == .active else { return nil }
        return current
    }
}
