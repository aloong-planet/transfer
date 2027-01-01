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
        /// The bytes the digest covers, which are the bytes held
        var count: Int64 = 0

        /// The bytes kept at `url` from before, read through once for their checksum, asking `goesOn` after each
        /// megabyte. Nil when it does not, and when they are gone, cannot be read to their end, or are more than `size`,
        /// the size of the file they begin: a resend of it then starts from zero. Each part is let go before the next is
        /// read, so the memory used does not grow with the bytes (transfer-chat section C).
        nonisolated static func reading(_ url: URL, upTo size: Int64, goesOn: @Sendable () async -> Bool) async -> Held? {
            guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
            defer { try? handle.close() }
            var held = Held(url: url)
            while true {
                let more: Bool? = autoreleasepool {
                    let data: Data
                    do { data = try handle.read(upToCount: 1 << 20) ?? Data() } catch { return nil }
                    guard !data.isEmpty else { return false }
                    held.digest.update(data: data)
                    held.count += Int64(data.count)
                    return held.count > size ? nil : true
                }
                guard let more else { return nil }
                guard more else { return held }
                guard await goesOn() else { return nil }
            }
        }
    }

    enum UploadDecision {
        case accept(FileMeta, alreadyReceived: Bool)
        /// The confirming upload of a file that arrived whole in a transfer that ended: its body is discarded
        /// (transfer-chat::REQ-012/AC-08)
        case confirm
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

    /// A waiting file the receiver cancelled (transfer-chat::REQ-012/AC-06)
    struct OwnCancel: Equatable {
        /// The bytes held for it, for the caller to delete (transfer-chat::REQ-013/AC-02)
        let partial: URL?
        let token: String
        /// When the file stopped; the cancel is remembered for 24 hours from here (transfer-chat::REQ-012/AC-05)
        let stoppedAt: Date
    }

    /// A waiting file a resend took over (transfer-chat::REQ-014/AC-05)
    struct TakenOver {
        let sessionId: String
        let fileId: String
        /// The bytes held for it, which the resend goes on from
        let held: Held?
    }

    private(set) var session: Session?
    /// Session id -> a waiting transfer. They do not keep the receiver busy (transfer-chat::REQ-012/AC-04).
    private(set) var waiting: [String: Session] = [:]
    /// "session\nfile" -> a file the receiver cancelled: its token and when it stopped
    private var cancelled: [String: (token: String, stoppedAt: Date)] = [:]
    /// "session\nfile" -> a file that arrived whole from a sender that resumes, until 24 hours from its transfer's end
    /// are over (transfer-chat::REQ-012/AC-08). The app keeps these across a restart.
    private(set) var receipts: [String: KeptReceipt] = [:]
    /// The receipts that changed since `takeReceiptChanges`, as they are now, and those that went
    private(set) var receiptChanges: (kept: [String: KeptReceipt], gone: [String: KeptReceipt]) = ([:], [:])

    /// The files of the transfers that wait, those included that have arrived (discovery::REQ-006/AC-07)
    var waitingFiles: Int { waiting.values.reduce(0) { $0 + $1.requested.count } }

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
        // The upload by which the sender of a waiting transfer confirms a file that arrived whole, taken without the
        // receiver being taken for it (transfer-chat::REQ-012/AC-04)
        if let found = waiting[sessionId], found.tokens[fileId] == token, !found.missing.contains(fileId),
           let meta = found.requested[fileId] {
            return .accept(meta, alreadyReceived: true)
        }
        // The confirmation of a file that arrived whole in a transfer that ended, also while the receiver is busy with
        // another request (transfer-chat::REQ-012/AC-08)
        if active(sessionId) == nil, waiting[sessionId] == nil, let kept = receipts[uploadKey(sessionId, fileId)] {
            return kept.token == token ? .confirm : .reject
        }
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

    /// Keeps bytes held already, a resend's of a file it continues, for a file of a transfer that is current, or went
    /// waiting while they were read. False when the file is not awaited any more: nobody else knows of the bytes then, so
    /// the caller deletes them.
    mutating func holdPartial(_ id: String, fileId: String, _ held: Held) -> Bool {
        guard awaits(id, fileId: fileId) else { return false }
        if active(id) != nil { session?.partials[fileId] = held } else { waiting[id]?.partials[fileId] = held }
        return true
    }

    /// Whether a file has still to arrive: its transfer is current or waits, and it was not cancelled or taken over by a
    /// resend
    func awaits(_ id: String, fileId: String) -> Bool { (active(id) ?? waiting[id])?.missing.contains(fileId) == true }

    /// The bytes held for a file of the current transfer
    func partial(_ id: String, fileId: String) -> Held? { active(id)?.partials[fileId] }

    /// Records what a request that broke wrote into a file's bytes, also when its transfer went waiting meanwhile
    mutating func wrote(_ id: String, fileId: String, _ held: Held) {
        if session?.id == id, session?.partials[fileId]?.url == held.url { session?.partials[fileId] = held }
        if waiting[id]?.partials[fileId]?.url == held.url { waiting[id]?.partials[fileId] = held }
    }

    /// Forgets the bytes held for a file of a transfer that is current or waits; the caller deletes them. Remembered still,
    /// the file would go on from them with nothing in their place, and its checksum, which goes on too, would not tell.
    mutating func dropPartial(_ id: String, fileId: String) {
        if active(id) != nil { session?.partials[fileId] = nil }
        waiting[id]?.partials[fileId] = nil
    }

    /// Whether the bytes held for a file outlive a broken request: its transfer resumes and is current or waiting. A
    /// plain transfer's bytes never do (transfer-chat::REQ-015).
    func keeps(_ id: String, fileId: String) -> Bool {
        guard let current = active(id) ?? waiting[id] else { return false }
        return current.resumable && current.partials[fileId] != nil
    }

    /// Records a file that is in place, also when its transfer went waiting after the file's last bytes had come (the
    /// app left the network): the other files of that transfer wait on. False when the transfer ended meanwhile, or the
    /// file was cancelled.
    mutating func markReceived(_ id: String, fileId: String, now: Date) -> Bool {
        if let token = waiting[id]?.tokens[fileId], waiting[id]?.missing.contains(fileId) == true {
            change(KeptReceipt(
                sessionId: id, fileId: fileId, token: token, size: waiting[id]?.requested[fileId]?.size ?? 0,
                endedAt: waiting[id]?.stoppedAt
            ))
            waiting[id]?.missing.remove(fileId)
            waiting[id]?.partials[fileId] = nil
            return true
        }
        // Not bound to a name: what `missing` lost below would then be copied for it, at every file
        guard session?.id == id, let token = session?.tokens[fileId] else { return false }
        if session?.resumable == true, session?.missing.contains(fileId) == true {
            change(KeptReceipt(sessionId: id, fileId: fileId, token: token, size: session?.requested[fileId]?.size ?? 0))
        }
        session?.missing.remove(fileId)
        session?.partials[fileId] = nil
        session?.uploads[fileId] = nil
        session?.lastActivity = now
        if session?.missing.isEmpty == true {
            session = nil
            endReceipts(of: id, at: now)
        }
        return true
    }

    /// A file of the current transfer from a sender that resumes failed to land (its SHA-256, the storage): it ends
    /// alone and the other files go on. False when the transfer is no longer current.
    mutating func fileFailed(_ id: String, fileId: String, now: Date) -> Bool {
        guard active(id) != nil, session?.missing.contains(fileId) == true else { return false }
        session?.missing.remove(fileId)
        session?.tokens[fileId] = nil
        session?.partials[fileId] = nil
        session?.uploads[fileId] = nil
        if session?.missing.isEmpty == true {
            session = nil
            endReceipts(of: id, at: now)
        }
        return true
    }

    /// Ends the session and returns the files that had not arrived, or nil when it is not the current one.
    mutating func end(_ id: String, now: Date) -> Set<String>? {
        guard let current = session, current.id == id else { return nil }
        abortUploads(current)
        session = nil
        endReceipts(of: id, at: now)
        return current.phase == .pending ? Set(current.requested.keys) : current.missing
    }

    /// The sender cancels its whole transfer (POST cancel): it ends, and its files not yet received go to the caller
    /// with the bytes held for them, to delete and show as cancelled (transfer-chat section B, REQ-013/AC-02). Nil when
    /// it is not the current one.
    mutating func cancel(_ id: String, now: Date) -> Stopped? {
        guard let current = session, current.id == id else { return nil }
        abortUploads(current)
        session = nil
        endReceipts(of: id, at: now)
        return Self.stopped(current, at: now)
    }

    /// A sender asks how many bytes are held for a file (HEAD upload, ADR-0028). A waiting transfer continues on this
    /// answer, from whatever address presents the file's token (transfer-chat::REQ-012/AC-03), unless another request
    /// holds the receiver (409, transfer-chat::REQ-012/AC-04). A file in progress keeps the rule that the address must
    /// match too.
    mutating func resumeQuery(sessionId: String, fileId: String, token: String, remoteIP: String, now: Date) -> ResumeAnswer {
        if cancelled[uploadKey(sessionId, fileId)]?.token == token { return .reject(410) }
        let current = active(sessionId)
        guard let found = current ?? waiting[sessionId] else {
            // A transfer that ended: a file of it that arrived whole is answered as arrived, whoever holds the receiver
            // (transfer-chat::REQ-012/AC-08)
            guard let kept = receipts[uploadKey(sessionId, fileId)] else { return .reject(404) }
            return kept.token == token ? .received(size: kept.size, resumed: nil) : .reject(403)
        }
        guard let expected = found.tokens[fileId] else { return .reject(404) }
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
        // Only files that arrived whole are left: confirming them does not take the receiver (transfer-chat::REQ-012/AC-04)
        if found.missing.isEmpty { return .received(size: size, resumed: nil) }
        // A waiting transfer continues only when the receiver is free
        guard session == nil else { return .reject(409) }
        var resumed = found
        waiting[sessionId] = nil
        resumed.phase = .active
        resumed.remoteIP = remoteIP
        resumed.lastActivity = now
        session = resumed
        endReceipts(of: sessionId, at: nil)
        let files = resumed.missing.sorted()
        return received ? .received(size: size, resumed: files) : .held(resumed: files)
    }

    /// The sender cancelled a file of a transfer (DELETE upload, transfer-chat::REQ-012/AC-06): it ends, and so does the
    /// transfer once no file is left. Nil when no such file is waiting or in progress; otherwise the bytes held for it,
    /// for the caller to delete.
    mutating func cancelFile(sessionId: String, fileId: String, token: String, now: Date) -> URL?? {
        let isCurrent = active(sessionId) != nil
        guard var found = isCurrent ? session : waiting[sessionId], found.missing.contains(fileId),
              found.tokens[fileId] == token else { return nil }
        let partial = found.partials[fileId]?.url
        found.missing.remove(fileId)
        found.tokens[fileId] = nil
        found.partials[fileId] = nil
        let abort = found.uploads.removeValue(forKey: fileId)
        abort?()
        afterCancel(found, isCurrent: isCurrent, now: now)
        return .some(partial)
    }

    /// Once a cancel leaves no file of a transfer to resume, the transfer ends, unless a file that arrived whole is
    /// left: its sender may not have had the answer and confirms it later (transfer-chat::REQ-012/AC-01). The transfer
    /// then waits, out of the receiver's way, until its 24 hours are over (transfer-chat::REQ-012/AC-04).
    private mutating func afterCancel(_ transfer: Session, isCurrent: Bool, now: Date) {
        var remains: Session? = transfer
        if transfer.missing.isEmpty {
            if transfer.tokens.isEmpty {
                remains = nil
            } else if isCurrent {
                abortUploads(transfer)
                remains?.uploads = [:]
                remains?.stoppedAt = transfer.stoppedAt ?? now
                session = nil
                waiting[transfer.id] = remains
                endReceipts(of: transfer.id, at: transfer.stoppedAt ?? now)
                return
            }
        }
        if isCurrent { session = remains } else { waiting[transfer.id] = remains }
        if remains == nil, isCurrent { endReceipts(of: transfer.id, at: now) }
    }

    /// The resends among `files` of waiting files, from the same sender with the same `resumeKey`, size and SHA-256, take
    /// those and their kept bytes over (transfer-chat::REQ-014/AC-04, AC-05): the waiting transfer no longer knows them,
    /// and ends once no file is left, as after a cancel. By the id of the file that resends each.
    mutating func takeOverWaiting(fingerprint: String, _ files: [String: FileMeta], now: Date) -> [String: TakenOver] {
        // Looked through once for all of them
        var places: [SameFile: [(transfer: String, file: String)]] = [:]
        for (id, transfer) in waiting.sorted(by: { $0.key > $1.key }) where transfer.fingerprint == fingerprint {
            for fileId in transfer.missing.sorted(by: >) {
                if let file = transfer.requested[fileId]?.sameFile { places[file, default: []].append((id, fileId)) }
            }
        }
        guard !places.isEmpty else { return [:] }
        var taken: [String: TakenOver] = [:]
        for (id, meta) in files.sorted(by: { $0.key < $1.key }) {
            // Taken out of `waiting` while it changes, so that its files are not copied for each
            guard let file = meta.sameFile, let place = places[file]?.popLast(),
                  var found = waiting.removeValue(forKey: place.transfer) else { continue }
            taken[id] = TakenOver(sessionId: place.transfer, fileId: place.file, held: found.partials.removeValue(forKey: place.file))
            found.missing.remove(place.file)
            found.tokens[place.file] = nil
            afterCancel(found, isCurrent: false, now: now)
        }
        return taken
    }

    /// The receiver cancels one of its waiting files (transfer-chat::REQ-012/AC-06): it ends, and is remembered so that
    /// its sender asking about it learns it. A file of the transfer under way is not waiting and stays as it is. Nil
    /// when no such file waits.
    mutating func cancelWaiting(sessionId: String, fileId: String, now: Date) -> OwnCancel? {
        guard var found = waiting[sessionId], found.missing.contains(fileId), let token = found.tokens[fileId] else { return nil }
        let partial = found.partials[fileId]?.url
        found.missing.remove(fileId)
        found.tokens[fileId] = nil
        found.partials[fileId] = nil
        let stoppedAt = found.stoppedAt ?? now
        rememberCancel(sessionId: sessionId, fileId: fileId, token: token, stoppedAt: stoppedAt)
        afterCancel(found, isCurrent: false, now: now)
        return OwnCancel(partial: partial, token: token, stoppedAt: stoppedAt)
    }

    /// A file the receiver cancelled: until its 24 hours from `stoppedAt` are over, its sender asking about it is
    /// answered 410 (transfer-chat::REQ-012/AC-06), also after a restart of the app
    mutating func rememberCancel(sessionId: String, fileId: String, token: String, stoppedAt: Date) {
        cancelled[uploadKey(sessionId, fileId)] = (token, stoppedAt)
    }

    /// A file that arrived whole, kept from before a restart of the app (transfer-chat::REQ-012/AC-08)
    mutating func rememberReceipt(_ receipt: KeptReceipt) {
        receipts[receipt.key] = receipt
    }

    /// Moves the time on: an idle transfer ends, or waits when its sender resumes (transfer-chat::REQ-012/AC-01), and a
    /// waiting one past the wait limit is gone (transfer-chat::REQ-012/AC-05).
    mutating func sweep(now: Date) -> SweepResult {
        var result = SweepResult()
        if let current = session, current.phase == .active,
           now.timeIntervalSince(current.lastActivity) >= LocalSend.sessionIdle {
            stopCurrent(now: now, into: &result)
        }
        for (id, transfer) in waiting where LocalSend.waitIsOver(since: transfer.stoppedAt ?? now, at: now) {
            waiting[id] = nil
            result.expired.append(Self.stopped(transfer, at: transfer.stoppedAt ?? now))
        }
        cancelled = cancelled.filter { !LocalSend.waitIsOver(since: $0.value.stoppedAt, at: now) }
        // A transfer still current or waiting answers for its files itself
        for (key, receipt) in receipts where session?.id != receipt.sessionId && waiting[receipt.sessionId] == nil
            && LocalSend.waitIsOver(since: receipt.endedAt ?? now, at: now) {
            receipts[key] = nil
            receiptChanges.kept[key] = nil
            receiptChanges.gone[key] = receipt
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
        endReceipts(of: current.id, at: current.stoppedAt)
        let stopped = Self.stopped(current, at: current.stoppedAt ?? now)
        if current.resumable {
            waiting[current.id] = current
            result.waiting.append(stopped)
        } else {
            result.cleared.append(stopped)
        }
    }

    /// The receipts of a transfer count from `endedAt`; nil while the transfer goes on again
    private mutating func endReceipts(of id: String, at endedAt: Date?) {
        for var receipt in receipts.values where receipt.sessionId == id && receipt.endedAt != endedAt {
            receipt.endedAt = endedAt
            change(receipt)
        }
    }

    private mutating func change(_ receipt: KeptReceipt) {
        receipts[receipt.key] = receipt
        receiptChanges.kept[receipt.key] = receipt
    }

    mutating func takeReceiptChanges() -> (kept: [KeptReceipt], gone: [KeptReceipt])? {
        guard !receiptChanges.kept.isEmpty || !receiptChanges.gone.isEmpty else { return nil }
        defer { receiptChanges = ([:], [:]) }
        return (Array(receiptChanges.kept.values), Array(receiptChanges.gone.values))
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
