import Foundation

/// The receiving side's session: at most one at a time, pending until the user answers and active until every accepted
/// file is in. State and judgement only, with the time passed in (the rules of src/main/transfer/session.ts).
struct SessionManager {
    enum Phase { case pending, active }

    struct Session {
        let id: String
        let remoteIP: String
        let fingerprint: String
        let requested: [String: FileMeta]
        var phase = Phase.pending
        /// File id -> upload token
        var tokens: [String: String] = [:]
        /// Accepted files that have not arrived yet
        var missing: Set<String> = []
        var lastActivity: Date
    }

    enum UploadDecision {
        case accept(FileMeta, alreadyReceived: Bool)
        case reject
    }

    private(set) var session: Session?

    /// Opens a pending session and returns its id, or nil when another session is in the way. The same device asking
    /// again while its first request is unanswered replaces that request.
    mutating func open(remoteIP: String, fingerprint: String, files: [String: FileMeta], now: Date) -> String? {
        if let current = session {
            let isRetry = current.phase == .pending && current.remoteIP == remoteIP && current.fingerprint == fingerprint
            guard isRetry else { return nil }
        }
        let id = UUID().uuidString
        session = Session(id: id, remoteIP: remoteIP, fingerprint: fingerprint, requested: files, lastActivity: now)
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

    mutating func upload(sessionId: String, fileId: String, token: String, remoteIP: String, now: Date) -> UploadDecision {
        guard let current = session, current.id == sessionId, current.phase == .active,
              current.remoteIP == remoteIP, current.tokens[fileId] == token, let meta = current.requested[fileId]
        else { return .reject }
        session?.lastActivity = now
        return .accept(meta, alreadyReceived: !current.missing.contains(fileId))
    }

    /// Bytes arrived, so the session is not idle (ADR-0020)
    mutating func touch(_ id: String, now: Date) {
        guard session?.id == id, session?.phase == .active else { return }
        session?.lastActivity = now
    }

    /// Records a file that is in place. False when the session ended while the file was being written.
    mutating func markReceived(_ id: String, fileId: String, now: Date) -> Bool {
        guard session?.id == id else { return false }
        session?.missing.remove(fileId)
        session?.lastActivity = now
        if session?.missing.isEmpty == true { session = nil }
        return true
    }

    /// Ends the session and returns the files that had not arrived, or nil when it is not the current one.
    mutating func end(_ id: String) -> Set<String>? {
        guard let current = session, current.id == id else { return nil }
        session = nil
        return current.phase == .pending ? Set(current.requested.keys) : current.missing
    }

    /// The active session's id once no bytes have arrived for the idle time
    func idleSession(now: Date) -> String? {
        guard let current = session, current.phase == .active,
              now.timeIntervalSince(current.lastActivity) >= LocalSend.sessionIdle else { return nil }
        return current.id
    }
}
