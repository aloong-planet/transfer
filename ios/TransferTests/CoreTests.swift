import Foundation
import Testing
@testable import Transfer

struct NameTests {
    @Test(arguments: [
        ("photo.jpg", "photo.jpg"), ("../../etc/passwd", "passwd"), ("C:\\Users\\me\\报告.docx", "报告.docx"),
        ("a<b>c:d|e?.txt", "abcde.txt"), ("..", "file"), ("", "file"), ("name. . ", "name"), (".hidden", "hidden"),
        ("nul\u{0}byte", "nulbyte")
    ])
    func sanitizes(_ raw: String, _ expected: String) {
        #expect(sanitizeFileName(raw) == expected)
    }

    @Test func takenNamesGetASuffix() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let names = try (0..<3).map { _ in try reserveFile(named: "a.tar.gz", in: folder).lastPathComponent }
        #expect(names == ["a.tar.gz", "a.tar (1).gz", "a.tar (2).gz"])
        #expect(try reserveFile(named: "README", in: folder).lastPathComponent == "README")
        #expect(try reserveFile(named: "README", in: folder).lastPathComponent == "README (1)")
    }
}

struct HostInputTests {
    @Test(arguments: [
        ("192.168.1.20", "192.168.1.20", 53317), (" 192.168.1.20:53318 ", "192.168.1.20", 53318),
        ("https://desk.local:53317/x", "desk.local", 53317), ("DESKTOP-AB12", "DESKTOP-AB12", 53317),
        ("192。168。1。20：53318", "192.168.1.20", 53318)
    ])
    func reads(_ text: String, _ host: String, _ port: Int) throws {
        let input = try #require(HostInput(text))
        #expect(input.host == host)
        #expect(input.port == port)
    }

    @Test(arguments: ["", "  ", "a b", "host:0", "host:99999", "host:x", "1:2:3", "名字"])
    func refuses(_ text: String) {
        #expect(HostInput(text) == nil)
    }

    @Test func findsTheHostNameInADesktopName() {
        #expect(HostInput.hostName(inDeviceName: "loong's DESKTOP-AB12") == "DESKTOP-AB12")
        #expect(HostInput.hostName(inDeviceName: "My study PC") == nil)
        #expect(HostInput.hostName(inDeviceName: "loong's big PC") == nil)
        #expect(HostInput.candidates("DESKTOP-AB12") == ["DESKTOP-AB12.local", "DESKTOP-AB12"])
        #expect(HostInput.candidates("10.0.0.2") == ["10.0.0.2"])
    }
}

struct PhoneNameTests {
    @Test(arguments: [("iPhone16,1", "iPhone 15 Pro"), ("iPhone17,3", "iPhone 16")])
    func namesTheModel(_ code: String, _ name: String) {
        #expect(PhoneModel.name(ofCode: code) == name)
    }

    @Test func aModelIOSDoesNotKnowHasNoName() {
        #expect(PhoneModel.name(ofCode: "iPhone99,9") == nil)
    }
}

struct NoWiFiTests {
    /// Port 1 on this machine: nothing listens there
    private func failure(onLAN: Bool) async -> SendFailure? {
        let client = PeerClient(isOnLAN: { onLAN })
        let info = DeviceInfo(
            alias: "test", version: LocalSend.version, deviceModel: nil, deviceType: "mobile",
            fingerprint: "", port: 1, protocol: "https", download: false
        )
        do {
            _ = try await client.discover(at: PeerAddress(host: "127.0.0.1", port: 1), as: info)
            return nil
        } catch { return error as? SendFailure }
    }

    @Test func aFailedConnectionIsBlamedOnTheMissingWiFi() async {
        #expect(await failure(onLAN: false) == .noWiFi)
        #expect(await failure(onLAN: true) == .refused)
    }

    /// The cable to a Mac gives the phone such an address, with no LAN behind it
    @Test func aSelfAssignedAddressIsNoLAN() {
        func interface(_ address: String) -> LANInterface {
            LANInterface(name: "en0", address: in_addr(s_addr: inet_addr(address)), broadcast: in_addr())
        }
        #expect(interface("169.254.214.13").isSelfAssigned)
        #expect(!interface("192.168.3.20").isSelfAssigned)
        #expect(!interface("172.20.10.1").isSelfAssigned)
    }
}

struct SessionTests {
    let files = ["a": FileMeta(id: "a", fileName: "a", size: 1, fileType: "x"), "b": FileMeta(id: "b", fileName: "b", size: 1, fileType: "x")]
    let start = Date(timeIntervalSince1970: 0)

    @Test func oneSessionAtATimeExceptARetry() {
        var manager = SessionManager()
        let first = manager.open(remoteIP: "1", fingerprint: "f", files: files, now: start)
        let stranger = manager.open(remoteIP: "2", fingerprint: "g", files: files, now: start)
        let retry = manager.open(remoteIP: "1", fingerprint: "f", files: files, now: start)
        let replaced = manager.accept(first ?? "", now: start)
        let tokens = manager.accept(retry ?? "", now: start)
        let whileActive = manager.open(remoteIP: "1", fingerprint: "f", files: files, now: start)
        #expect(first != nil)
        #expect(stranger == nil)
        #expect(replaced == nil)
        #expect(tokens?.count == 2)
        #expect(whileActive == nil)
    }

    @Test func uploadsNeedTheTokenAndTheSendersAddress() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: files, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        func accepted(_ file: String, _ token: String, _ ip: String) -> Bool {
            if case .accept = manager.upload(sessionId: id, fileId: file, token: token, remoteIP: ip, now: start) { true } else { false }
        }
        #expect(accepted("a", tokens["a"]!, "1"))
        #expect(!accepted("a", tokens["b"]!, "1"))
        #expect(!accepted("a", tokens["a"]!, "2"))
        #expect(!accepted("c", "", "1"))
    }

    @Test func idleIsTheTimeSinceTheLastBytes() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: files, now: start) ?? ""
        #expect(manager.sweep(now: start + 120).cleared.isEmpty) // the user is still deciding
        _ = manager.accept(id, now: start + 120)
        let received = manager.markReceived(id, fileId: "a", now: start + 150)
        manager.touch(id, now: start + 160)
        let early = manager.sweep(now: start + 189)
        let idle = manager.sweep(now: start + 190)
        let late = manager.markReceived(id, fileId: "b", now: start + 191)
        #expect(received)
        #expect(early.cleared.isEmpty)
        #expect(idle.cleared.map(\.fileIds) == [["b"]])
        #expect(!late)
    }

    /// Files from a sender that resumes: each carries a resumeKey (transfer-chat::REQ-015)
    var resumable: [String: FileMeta] {
        files.mapValues { var meta = $0; meta.resumeKey = "key-\(meta.id)"; return meta }
    }

    /// An idle transfer from a sender that resumes waits instead of failing, and frees the receiver
    /// (transfer-chat::REQ-012/AC-01, transfer-chat::REQ-012/AC-04); a plain one fails as before (transfer-chat::REQ-015).
    @Test(arguments: [true, false]) func anIdleTransferWaitsOnlyWhenItsSenderResumes(resumes: Bool) {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumes ? resumable : files, now: start) ?? ""
        _ = manager.accept(id, now: start)
        _ = manager.markReceived(id, fileId: "a", now: start + 10)
        let quiet = manager.sweep(now: start + 39)
        let idle = manager.sweep(now: start + 40)
        let other = manager.open(remoteIP: "2", fingerprint: "g", files: files, now: start + 41)
        #expect(quiet.waiting.isEmpty && quiet.cleared.isEmpty)
        #expect(idle.waiting.map(\.fileIds) == (resumes ? [["b"]] : []))
        #expect(idle.waiting.map(\.stoppedAt) == (resumes ? [start + 40] : []))
        #expect(idle.cleared.map(\.fileIds) == (resumes ? [] : [["b"]]))
        #expect(other != nil)
    }

    /// A waiting file continues on its token from any address, once the receiver is free; a file in progress keeps
    /// the address rule (transfer-chat::REQ-012/AC-03, transfer-chat::REQ-012/AC-04)
    @Test func aWaitingFileContinuesOnItsTokenFromAnotherAddressWhenTheReceiverIsFree() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.sweep(now: start + 30)
        let busy = manager.open(remoteIP: "3", fingerprint: "g", files: files, now: start + 31) ?? ""
        _ = manager.accept(busy, now: start + 31)
        let whileBusy = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "2", now: start + 32)
        _ = manager.end(busy, now: start)
        let wrongToken = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["b"]!, remoteIP: "2", now: start + 33)
        let unknown = manager.resumeQuery(sessionId: "nope", fileId: "a", token: tokens["a"]!, remoteIP: "2", now: start + 33)
        let resumed = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "2", now: start + 34)
        let fromOldAddress = manager.resumeQuery(sessionId: id, fileId: "b", token: tokens["b"]!, remoteIP: "1", now: start + 35)
        func uploads(_ ip: String) -> Bool {
            if case .accept = manager.upload(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: ip, now: start + 36) { true } else { false }
        }
        #expect(whileBusy == .reject(409))
        #expect(wrongToken == .reject(403))
        #expect(unknown == .reject(404))
        #expect(resumed == .held(resumed: ["a", "b"]))
        #expect(fromOldAddress == .reject(403))
        #expect(uploads("2"))
        #expect(!uploads("1"))
    }

    /// One request per file at a time; asking how much is held while a request is in flight drops that request
    @Test func aFileTakesOneRequestAtATime() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        var aborted = 0
        let first = manager.beginUpload(id, fileId: "a") { aborted += 1 }
        let second = manager.beginUpload(id, fileId: "a") {}
        let asked = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start)
        let afterwards = manager.beginUpload(id, fileId: "a") {}
        #expect(first && !second)
        #expect(asked == .reject(409))
        #expect(aborted == 1)
        #expect(afterwards)
    }

    /// A file waits at most the wait limit from when it stopped (transfer-chat::REQ-012/AC-05)
    @Test func aWaitingFileExpiresAfterTheWaitLimit() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.sweep(now: start + 30)
        let early = manager.sweep(now: start + 30 + LocalSend.waitLimit - 1)
        let late = manager.sweep(now: start + 30 + LocalSend.waitLimit)
        let after = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start + 30 + LocalSend.waitLimit)
        #expect(early.expired.isEmpty)
        #expect(late.expired.map { Set($0.fileIds) } == [["a", "b"]])
        #expect(after == .reject(404))
    }

    /// The app leaving the network makes a transfer from a sender that resumes wait (ios-client::REQ-011/AC-02)
    @Test func leavingTheNetworkMakesAResumableTransferWait() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        _ = manager.accept(id, now: start)
        let stopped = manager.stop(now: start + 5)
        #expect(stopped.waiting.map { Set($0.fileIds) } == [["a", "b"]])
        #expect(manager.session == nil)
    }

    /// A file whose last bytes had come when its transfer went waiting is received (ios-client::REQ-011/AC-03): only the
    /// others wait on, and its sender asking about it learns that it arrived
    @Test(arguments: [true, false]) func aFileCompletedAfterItsTransferWentWaitingIsReceived(isLast: Bool) {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        if isLast { _ = manager.markReceived(id, fileId: "b", now: start + 1) }
        manager.holdPartial(id, fileId: "a", URL(fileURLWithPath: "/tmp/kept"))
        _ = manager.stop(now: start + 5)
        let received = manager.markReceived(id, fileId: "a", now: start + 6)
        let asked = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start + 7)
        _ = manager.stop(now: start + 8)
        let over = manager.sweep(now: start + 5 + LocalSend.waitLimit)
        #expect(received)
        #expect(asked == .received(size: 1, resumed: isLast ? nil : ["b"]))
        #expect(over.expired.map(\.fileIds) == [isLast ? [] : ["b"]])
        #expect(over.expired.flatMap(\.partials).isEmpty)
    }

    /// A file its sender cancels while it is completed is not received (transfer-chat section B), whether its transfer
    /// goes on or waits
    @Test(arguments: [true, false]) func aFileCancelledWhileItIsCompletedIsNotReceived(waits: Bool) {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        if waits { _ = manager.stop(now: start + 5) }
        let cancelled = manager.cancelFile(sessionId: id, fileId: "a", token: tokens["a"]!, now: start + 6)
        let received = manager.markReceived(id, fileId: "a", now: start + 7)
        #expect(cancelled != nil)
        #expect(!received)
        #expect(manager.receipts.isEmpty)
    }

    /// The sender cancels a waiting file: it ends, and its kept bytes go to the caller (transfer-chat::REQ-012/AC-06)
    @Test func theSenderCancelsAWaitingFile() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        let kept = URL(fileURLWithPath: "/tmp/kept")
        manager.holdPartial(id, fileId: "a", kept)
        _ = manager.sweep(now: start + 30)
        let wrong = manager.cancelFile(sessionId: id, fileId: "a", token: tokens["b"]!, now: start + 31)
        let cancelled = manager.cancelFile(sessionId: id, fileId: "a", token: tokens["a"]!, now: start + 31)
        let again = manager.cancelFile(sessionId: id, fileId: "a", token: tokens["a"]!, now: start + 31)
        let resumed = manager.resumeQuery(sessionId: id, fileId: "b", token: tokens["b"]!, remoteIP: "1", now: start + 31)
        #expect(wrong == nil)
        #expect(cancelled == .some(.some(kept)))
        #expect(again == nil)
        #expect(resumed == .held(resumed: ["b"]))
    }

    /// The receiver cancels one of its waiting files (transfer-chat::REQ-012/AC-06): its kept bytes go to the caller,
    /// the sender asking about it with its token learns it with 410, and the transfer's other file goes on with its own
    /// kept bytes
    @Test func theReceiverCancelsAWaitingFile() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        let kept = URL(fileURLWithPath: "/tmp/kept")
        let keptOther = URL(fileURLWithPath: "/tmp/kept-other")
        manager.holdPartial(id, fileId: "a", kept)
        manager.holdPartial(id, fileId: "b", keptOther)
        _ = manager.sweep(now: start + 30)
        let cancelled = manager.cancelWaiting(sessionId: id, fileId: "a", now: start + 40)
        let again = manager.cancelWaiting(sessionId: id, fileId: "a", now: start + 41)
        let asked = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start + 42)
        let otherToken = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["b"]!, remoteIP: "1", now: start + 42)
        let other = manager.resumeQuery(sessionId: id, fileId: "b", token: tokens["b"]!, remoteIP: "1", now: start + 42)
        #expect(cancelled == .init(partial: kept, token: tokens["a"]!, stoppedAt: start + 30))
        #expect(again == nil)
        #expect(asked == .reject(410))
        #expect(otherToken == .reject(404))
        #expect(other == .held(resumed: ["b"]))
        #expect(manager.partial(id, fileId: "b")?.url == keptOther)
    }

    /// The sender cancels files of the transfer under way (transfer-chat::REQ-012/AC-06): with a file left the transfer
    /// goes on and holds the receiver; with none left it ends and frees the receiver
    @Test func theSenderCancelsFilesOfTheTransferUnderWay() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        let first = manager.cancelFile(sessionId: id, fileId: "a", token: tokens["a"]!, now: start + 1)
        let left = manager.resumeQuery(sessionId: id, fileId: "b", token: tokens["b"]!, remoteIP: "1", now: start + 1)
        let whileBusy = manager.open(remoteIP: "3", fingerprint: "g", files: files, now: start + 1)
        let last = manager.cancelFile(sessionId: id, fileId: "b", token: tokens["b"]!, now: start + 2)
        let gone = manager.resumeQuery(sessionId: id, fileId: "b", token: tokens["b"]!, remoteIP: "1", now: start + 2)
        let another = manager.open(remoteIP: "3", fingerprint: "g", files: files, now: start + 3)
        #expect(first != nil)
        #expect(left == .held(resumed: nil))
        #expect(whileBusy == nil)
        #expect(last != nil)
        #expect(gone == .reject(404))
        #expect(another != nil)
    }

    /// Only a waiting file can be cancelled by the receiver: a file of the transfer under way goes on
    @Test func aFileUnderWayIsNotCancelledByTheReceiver() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        let cancelled = manager.cancelWaiting(sessionId: id, fileId: "a", now: start + 1)
        let asked = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start + 1)
        #expect(cancelled == nil)
        #expect(asked == .held(resumed: nil))
    }

    /// A cancel the receiver remembers, also one restored after a restart, answers 410 until its 24 hours from the
    /// file's stop are over (transfer-chat::REQ-012/AC-05, AC-06)
    @Test(arguments: [(LocalSend.waitLimit - 1, SessionManager.ResumeAnswer.reject(410)), (LocalSend.waitLimit, .reject(404))])
    func aRememberedCancelAnswersUntilItsTwentyFourHoursAreOver(after: TimeInterval, answer: SessionManager.ResumeAnswer) {
        var manager = SessionManager()
        manager.rememberCancel(sessionId: "s", fileId: "f", token: "t", stoppedAt: start)
        _ = manager.sweep(now: start + after)
        #expect(manager.resumeQuery(sessionId: "s", fileId: "f", token: "t", remoteIP: "1", now: start + after) == answer)
    }

    enum LastFile { case arrives, fails }

    /// A file that arrived whole is answered as arrived after its transfer ended, whether the last file arrived or
    /// failed (transfer-chat::REQ-012/AC-08): the answer to its upload may not have reached its sender
    @Test(arguments: [LastFile.arrives, .fails])
    func aFileThatArrivedWholeIsAnsweredAfterItsTransferEnds(last: LastFile) {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.markReceived(id, fileId: "a", now: start + 1)
        switch last {
        case .arrives: _ = manager.markReceived(id, fileId: "b", now: start + 2)
        case .fails: _ = manager.fileFailed(id, fileId: "b", now: start + 2)
        }
        #expect(manager.session == nil)
        #expect(manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start + 3) == .received(size: 1, resumed: nil))
    }

    /// Also while another device holds the receiver and from another address; its confirmation is taken without
    /// taking the receiver, a wrong token is refused (transfer-chat::REQ-012/AC-08)
    @Test func aFileThatArrivedWholeIsAnsweredWhileTheReceiverIsBusy() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.markReceived(id, fileId: "a", now: start)
        _ = manager.markReceived(id, fileId: "b", now: start)
        let other = manager.open(remoteIP: "3", fingerprint: "g", files: resumable, now: start + 1) ?? ""
        _ = manager.accept(other, now: start + 1)
        let asked = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "9", now: start + 2)
        let confirmed = manager.upload(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "9", now: start + 2)
        let wrong = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["b"]!, remoteIP: "9", now: start + 2)
        let wrongUpload = manager.upload(sessionId: id, fileId: "a", token: tokens["b"]!, remoteIP: "9", now: start + 2)
        #expect(asked == .received(size: 1, resumed: nil))
        guard case .confirm = confirmed else { Issue.record("not confirmed: \(confirmed)"); return }
        #expect(wrong == .reject(403))
        guard case .reject = wrongUpload else { Issue.record("not refused: \(wrongUpload)"); return }
        #expect(manager.session?.id == other)
    }

    /// It is kept until 24 hours from the end of its transfer are over; a transfer that waited and went on counts from
    /// its end (transfer-chat::REQ-012/AC-08)
    @Test(arguments: [false, true])
    func aFileThatArrivedWholeIsKeptForTwentyFourHoursFromTheEnd(waitedFirst: Bool) {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.markReceived(id, fileId: "a", now: start)
        var end = start + 5
        if waitedFirst {
            _ = manager.sweep(now: start + 30)
            end = start + 30 + LocalSend.waitLimit / 2
            #expect(manager.resumeQuery(sessionId: id, fileId: "b", token: tokens["b"]!, remoteIP: "1", now: end) == .held(resumed: ["b"]))
        }
        _ = manager.markReceived(id, fileId: "b", now: end)
        _ = manager.sweep(now: end + LocalSend.waitLimit - 1)
        let early = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: end + LocalSend.waitLimit - 1)
        let kept = manager.takeReceiptChanges()
        _ = manager.sweep(now: end + LocalSend.waitLimit)
        let late = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: end + LocalSend.waitLimit)
        #expect(early == .received(size: 1, resumed: nil))
        #expect(late == .reject(404))
        #expect(manager.receipts.isEmpty)
        let over = manager.takeReceiptChanges()
        #expect(kept?.gone.isEmpty == true)
        #expect(over?.kept.isEmpty == true)
        #expect(Set(over?.gone.map(\.fileId) ?? []) == ["a", "b"])
    }

    /// The receipts to keep across a restart: one per file that arrived whole, its end unset while the transfer goes
    /// on; none for a sender that does not resume (transfer-chat::REQ-012/AC-08, REQ-015)
    @Test func theReceiptsToKeepAreTheFilesThatArrivedWholeFromASenderThatResumes() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.markReceived(id, fileId: "a", now: start + 1)
        let during = manager.receipts
        _ = manager.markReceived(id, fileId: "b", now: start + 2)
        let after = Set(manager.receipts.values.map { $0 })
        let plain = manager.open(remoteIP: "1", fingerprint: "f", files: files, now: start + 3) ?? ""
        let plainTokens = manager.accept(plain, now: start + 3) ?? [:]
        _ = manager.markReceived(plain, fileId: "a", now: start + 4)
        _ = manager.markReceived(plain, fileId: "b", now: start + 4)
        #expect(Array(during.values) == [KeptReceipt(sessionId: id, fileId: "a", token: tokens["a"]!, size: 1, endedAt: nil)])
        #expect(after == [
            KeptReceipt(sessionId: id, fileId: "a", token: tokens["a"]!, size: 1, endedAt: start + 2),
            KeptReceipt(sessionId: id, fileId: "b", token: tokens["b"]!, size: 1, endedAt: start + 2)
        ])
        #expect(manager.resumeQuery(sessionId: plain, fileId: "a", token: plainTokens["a"]!, remoteIP: "1", now: start + 5) == .reject(404))
    }

    /// A receipt restored after a restart answers until its 24 hours are over (transfer-chat::REQ-012/AC-08)
    @Test(arguments: [(LocalSend.waitLimit - 1, SessionManager.ResumeAnswer.received(size: 7, resumed: nil)), (LocalSend.waitLimit, .reject(404))])
    func aRememberedReceiptAnswersUntilItsTwentyFourHoursAreOver(after: TimeInterval, answer: SessionManager.ResumeAnswer) {
        var manager = SessionManager()
        manager.rememberReceipt(KeptReceipt(sessionId: "s", fileId: "f", token: "t", size: 7, endedAt: start))
        _ = manager.sweep(now: start + after)
        #expect(manager.resumeQuery(sessionId: "s", fileId: "f", token: "t", remoteIP: "1", now: start + after) == answer)
    }

    enum Canceller {
        case sender
        /// The sender, once its ask about the file resumed the transfer, which is then the receiver's current one
        case senderAfterResuming
        case receiver
    }

    /// transfer-chat section B, the cancelled last waiting file of a transfer in which another file arrived whole:
    /// that file stays received. Its sender's ask is answered as received and its confirmation is taken, without the
    /// receiver being taken for it (transfer-chat::REQ-012/AC-04).
    @Test(arguments: [Canceller.sender, .senderAfterResuming, .receiver])
    func cancellingTheLastWaitingFileKeepsAFileThatArrivedWhole(by canceller: Canceller) {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.markReceived(id, fileId: "a", now: start)
        _ = manager.sweep(now: start + 30)
        switch canceller {
        case .sender: _ = manager.cancelFile(sessionId: id, fileId: "b", token: tokens["b"]!, now: start + 31)
        case .senderAfterResuming:
            let resumed = manager.resumeQuery(sessionId: id, fileId: "b", token: tokens["b"]!, remoteIP: "2", now: start + 31)
            #expect(resumed == .held(resumed: ["b"]))
            _ = manager.cancelFile(sessionId: id, fileId: "b", token: tokens["b"]!, now: start + 31)
        case .receiver: _ = manager.cancelWaiting(sessionId: id, fileId: "b", now: start + 31)
        }
        let asked = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "2", now: start + 32)
        let confirmed = manager.upload(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "2", now: start + 32)
        let another = manager.open(remoteIP: "3", fingerprint: "g", files: files, now: start + 33)
        #expect(asked == .received(size: 1, resumed: nil))
        guard case .accept(_, let alreadyReceived) = confirmed else { Issue.record("not accepted: \(confirmed)"); return }
        #expect(alreadyReceived)
        #expect(another != nil)
    }

    /// Files from a sender that resumes, with their SHA-256, as a resend of them names them
    var summed: [String: FileMeta] {
        resumable.mapValues { var meta = $0; meta.sha256 = "sum-\(meta.id)"; return meta }
    }

    /// A transfer of `summed` from fingerprint "f" that waits, with bytes kept for "a" and "b"
    private func waitingTransfer(_ manager: inout SessionManager) -> (id: String, tokens: [String: String]) {
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: summed, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        manager.holdPartial(id, fileId: "a", URL(fileURLWithPath: "/tmp/kept-a"))
        manager.holdPartial(id, fileId: "b", URL(fileURLWithPath: "/tmp/kept-b"))
        _ = manager.sweep(now: start + 30)
        return (id, tokens)
    }

    /// A resend of a waiting file takes its kept bytes over: the earlier transfer no longer knows the file and goes on
    /// with its other one (transfer-chat::REQ-014/AC-04, AC-05)
    @Test func aResendTakesOverAWaitingFile() {
        var manager = SessionManager()
        let (id, tokens) = waitingTransfer(&manager)
        let taken = manager.takeOverWaiting(fingerprint: "f", ["again": summed["a"]!], now: start + 40)["again"]
        let asked = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start + 41)
        let other = manager.resumeQuery(sessionId: id, fileId: "b", token: tokens["b"]!, remoteIP: "1", now: start + 41)
        #expect(taken?.sessionId == id)
        #expect(taken?.fileId == "a")
        #expect(taken?.held?.url == URL(fileURLWithPath: "/tmp/kept-a"))
        #expect(asked == .reject(404))
        #expect(other == .held(resumed: ["b"]))
    }

    enum Difference { case sender, sha256 }

    /// A resend that is not the same file of the same sender takes nothing over, and the waiting file stays
    /// (transfer-chat::REQ-014/AC-04)
    @Test(arguments: [Difference.sender, .sha256])
    func aResendThatDiffersTakesNothingOver(_ difference: Difference) {
        var manager = SessionManager()
        let (id, tokens) = waitingTransfer(&manager)
        var meta = summed["a"]!
        var fingerprint = "f"
        switch difference {
        case .sender: fingerprint = "g"
        case .sha256: meta.sha256 = "sum-other"
        }
        let taken = manager.takeOverWaiting(fingerprint: fingerprint, ["again": meta], now: start + 40)["again"]
        let asked = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start + 41)
        #expect(taken == nil)
        #expect(asked == .held(resumed: ["a", "b"]))
    }

    /// A resend continues from an earlier file's bytes only with the same resumeKey, size and SHA-256, and only when
    /// both state a SHA-256 (transfer-chat::REQ-014/AC-04)
    @Test(arguments: [
        ("k", 5, "s", true), ("other", 5, "s", false), ("k", 6, "s", false), ("k", 5, "other", false),
        ("k", 5, nil, false), (nil, 5, "s", false),
    ] as [(String?, Int64, String?, Bool)])
    func aResendIsTheSameFileOnlyWithTheSameKeySizeAndSHA256(_ key: String?, _ size: Int64, _ sum: String?, _ same: Bool) {
        var resend = FileMeta(id: "f", fileName: "f", size: size, fileType: "x")
        (resend.resumeKey, resend.sha256) = (key, sum)
        let earlierSum: String? = sum == nil ? nil : "s"
        let earlierKey: String? = key == nil ? nil : "k"
        let isSame = resend.sameFile.map { $0 == SameFile(resumeKey: earlierKey, size: 5, sha256: earlierSum) } ?? false
        #expect(isSame == same)
    }

    /// A resend that takes over the last waiting file of a transfer in which another file arrived whole leaves that
    /// file received, as a cancel does (transfer-chat section B)
    @Test func aTakeoverKeepsAFileThatArrivedWhole() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: summed, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.markReceived(id, fileId: "a", now: start)
        _ = manager.sweep(now: start + 30)
        let taken = manager.takeOverWaiting(fingerprint: "f", ["again": summed["b"]!], now: start + 40)["again"]
        let asked = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "2", now: start + 41)
        let another = manager.open(remoteIP: "3", fingerprint: "g", files: files, now: start + 42)
        #expect(taken?.fileId == "b")
        #expect(asked == .received(size: 1, resumed: nil))
        #expect(another != nil)
    }

    enum LastWaitingEnds { case receiverCancels, senderCancels, resendTakesOver }

    /// When the last waiting file of a transfer that stopped ends with no byte arrived since the stop, a file of it
    /// that arrived whole is kept for 24 hours from the stop (transfer-chat::REQ-012/AC-08)
    @Test(arguments: [LastWaitingEnds.receiverCancels, .senderCancels, .resendTakesOver])
    func aFileThatArrivedWholeIsKeptForTwentyFourHoursFromTheStop(_ ends: LastWaitingEnds) {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: summed, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.markReceived(id, fileId: "a", now: start)
        let stop = start + 10
        _ = manager.stop(now: stop)
        let later = stop + LocalSend.waitLimit / 2
        let ended: Bool = switch ends {
        case .receiverCancels: manager.cancelWaiting(sessionId: id, fileId: "b", now: later) != nil
        case .senderCancels: manager.cancelFile(sessionId: id, fileId: "b", token: tokens["b"]!, now: later) != nil
        case .resendTakesOver: manager.takeOverWaiting(fingerprint: "f", ["again": summed["b"]!], now: later)["again"] != nil
        }
        _ = manager.sweep(now: stop + LocalSend.waitLimit - 1)
        let early = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "2", now: stop + LocalSend.waitLimit - 1)
        _ = manager.sweep(now: stop + LocalSend.waitLimit)
        let late = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "2", now: stop + LocalSend.waitLimit)
        #expect(ended)
        #expect(early == .received(size: 1, resumed: nil))
        #expect(late == .reject(404))
    }

    /// A file that arrived whole of a waiting transfer that still has a file to receive is answered once the receiver
    /// is free: asking about it continues the transfer (transfer-chat::REQ-012/AC-04, AC-08)
    @Test func aFileThatArrivedWholeOfATransferWithAFileLeftWaitsWhileTheReceiverIsBusy() {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: summed, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.markReceived(id, fileId: "a", now: start)
        _ = manager.stop(now: start + 10)
        let other = manager.open(remoteIP: "3", fingerprint: "g", files: files, now: start + 20) ?? ""
        _ = manager.accept(other, now: start + 20)
        let asked = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start + 30)
        let confirmed = manager.upload(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start + 30)
        #expect(asked == .reject(409))
        if case .confirm = confirmed { Issue.record("confirmed while the receiver is busy") }
        #expect(manager.session?.id == other)
    }

    /// Kept bytes a resend continues from are read for their checksum; bytes that are gone, or more than the file, are
    /// not taken up (transfer-chat::REQ-014/AC-04)
    @Test func keptBytesAreReadForTheirChecksumUpToTheFilesSize() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("abc".utf8).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let held = try #require(await SessionManager.Held.reading(url, upTo: 3) { true })
        let digest = held.digest.finalize().map { String(format: "%02x", $0) }.joined()
        #expect(held.count == 3)
        #expect(digest == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        #expect(await SessionManager.Held.reading(url, upTo: 2) { true } == nil)
        #expect(await SessionManager.Held.reading(url.appendingPathExtension("gone"), upTo: 3) { true } == nil)
    }

    /// An error partway is not the end of the kept bytes: they are not gone on from (spec transfer-chat, section B)
    @Test func keptBytesTheDiskFailsToGiveAreNotHeld() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data(count: 1_500_000).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let held = await SessionManager.Held.reading(url, upTo: 1_500_000) {
            // The first megabyte is read. From here on the open file is a folder, which gives an error when read.
            let folder = open("/", O_RDONLY)
            defer { close(folder) }
            for descriptor in 3..<getdtablesize() {
                var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
                guard fcntl(descriptor, F_GETPATH, &path) != -1, String(cString: path).hasSuffix(url.lastPathComponent) else { continue }
                dup2(folder, descriptor)
            }
            return true
        }
        #expect(held == nil)
    }

    enum Given { case nothing, up, over }

    /// Bytes read again for a resend whose transfer went waiting meanwhile are held by it. Those of a file cancelled or
    /// taken over by a later resend are not, while the other file of the transfer waits on (transfer-chat::REQ-013/AC-01,
    /// AC-02, transfer-chat::REQ-014/AC-05).
    @Test(arguments: [Given.nothing, .up, .over])
    func bytesReadAgainAreHeldWhileTheirFileIsAwaited(_ given: Given) {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: summed, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        _ = manager.stop(now: start)
        switch given {
        case .nothing: break
        case .up: _ = manager.cancelWaiting(sessionId: id, fileId: "a", now: start)
        case .over: _ = manager.takeOverWaiting(fingerprint: "f", ["again": summed["a"]!], now: start)
        }
        let isHeld = manager.holdPartial(id, fileId: "a", SessionManager.Held(url: URL(fileURLWithPath: "/tmp/kept"), count: 7))
        #expect(isHeld == (given == .nothing))
        #expect(manager.waiting[id]?.missing == (given == .nothing ? ["a", "b"] : ["b"]))
        _ = manager.resumeQuery(sessionId: id, fileId: "b", token: tokens["b"]!, remoteIP: "1", now: start)
        #expect(manager.partial(id, fileId: "a")?.count == (given == .nothing ? 7 : nil))
    }

    enum Meanwhile { case nothing, wentWaiting, startedOver }

    /// What a request that broke wrote is what the file holds, also when its transfer went waiting meanwhile; a file
    /// that started over from zero meanwhile keeps its new bytes (ADR-0028)
    @Test(arguments: [Meanwhile.nothing, .wentWaiting, .startedOver])
    func whatABrokenRequestWroteIsHeld(_ meanwhile: Meanwhile) {
        var manager = SessionManager()
        let id = manager.open(remoteIP: "1", fingerprint: "f", files: resumable, now: start) ?? ""
        let tokens = manager.accept(id, now: start) ?? [:]
        manager.holdPartial(id, fileId: "a", URL(fileURLWithPath: "/tmp/kept"))
        var written = manager.partial(id, fileId: "a")
        written?.count = 7
        switch meanwhile {
        case .nothing: break
        case .wentWaiting: _ = manager.sweep(now: start + 30)
        case .startedOver:
            manager.dropPartial(id, fileId: "a")
            manager.holdPartial(id, fileId: "a", URL(fileURLWithPath: "/tmp/again"))
        }
        if let written { manager.wrote(id, fileId: "a", written) }
        _ = manager.resumeQuery(sessionId: id, fileId: "a", token: tokens["a"]!, remoteIP: "1", now: start + 31)
        #expect(manager.partial(id, fileId: "a")?.count == (meanwhile == .startedOver ? 0 : 7))
    }
}

struct ProtocolTests {
    @Test func identityIsStableAndSpelledLikeNodes() throws {
        let identity = try Identity.loadOrCreate()
        #expect(try identity.fingerprint.wholeMatch(of: Regex("([0-9A-F]{2}:){31}[0-9A-F]{2}")) != nil)
        #expect(try Identity.loadOrCreate().fingerprint == identity.fingerprint)
    }

    @Test func fingerprintsMatchAcrossSpellings() {
        #expect(Fingerprint.matches("AB:CD", "abcd"))
        #expect(!Fingerprint.matches("AB:CD", "abce"))
    }

    /// The catalog fills a missing translation with another language's text, so a gap is invisible in the app
    @Test func everyTextExistsInEveryLanguage() throws {
        func keys(_ language: String) throws -> Set<String> {
            let folder = try #require(Bundle.main.path(forResource: language, ofType: "lproj"))
            var keys = Set<String>()
            for file in ["Localizable.strings", "Localizable.stringsdict", "InfoPlist.strings"] {
                if let table = NSDictionary(contentsOfFile: "\(folder)/\(file)") as? [String: Any] { keys.formUnion(table.keys) }
            }
            return keys
        }
        let english = try keys("en")
        #expect(english.count > 60)
        #expect(try keys("zh-Hans") == english)
    }
}
