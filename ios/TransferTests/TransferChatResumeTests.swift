import Foundation
import Testing
@testable import Transfer

/// Resuming in the whole app (ADR-0028): what the phone does when iOS ends its time in the background in the middle of
/// a transfer, and what it finds of the previous run at its start. The background task's expiry does not say whether
/// the user or iOS ended it, and every end waits alike (ios-client::REQ-004/AC-04).
extension WholeApp {
    @MainActor
    @Suite struct AppResumeTests {
        private func status(_ model: AppModel, _ peer: String, _ direction: Message.Direction) -> Message.Status? {
            model.conversation(peer).last { $0.direction == direction }?.status
        }

        /// Sends a file while the receiver holds its upload up, and ends the time in the background during the upload:
        /// the file waits, with the app in the background
        private func sendThatWaits(_ model: AppModel, _ stub: StubReceiver, _ peer: String) async throws -> Data {
            stub.holdsUploads = true
            // Larger than the loopback's socket buffers, so the cut leaves part of the file unsent
            let data = (0..<32).reduce(into: Data()) { data, part in data.append(Data(repeating: UInt8(part), count: 1 << 20)) }
            model.sendFiles([try OutgoingFiles.create(named: "video.bin", data)], to: peer)
            try await until("the ask") { stub.answers.count == 1 }
            stub.answer(0, true)
            try await until("the upload") { stub.heldUploads.count == 1 }
            model.enterBackground()
            model.backgroundTimeEnded()
            try await until("the file waiting") { status(model, peer, .sent) == .waiting }
            stub.releaseUploads()
            return data
        }

        private func backInFront(_ model: AppModel) async throws {
            model.enterForeground()
            try await until("the phone's server") { model.isRunning }
        }

        // ios-client::REQ-011/AC-02, transfer-chat::REQ-012/AC-01, AC-02 on the phone as sender: the time in the
        // background ends during an upload; the file waits, and once the phone is back in front it goes on by itself
        // from the bytes the receiver holds
        @Test func aSendCutByTheEndOfTheBackgroundTimeWaitsAndGoesOn() async throws {
            try await withApp { model, stub, peer in
                let data = try await sendThatWaits(model, stub, peer)
                #expect(model.conversation(peer).last?.stoppedAt != nil)
                try await backInFront(model)
                try await until("the file sent") { status(model, peer, .sent) == .done }
                #expect(try Data(contentsOf: #require(stub.received.last)) == data)
            }
        }

        enum Return { case receiverForgot, waitLimitPassed }

        // transfer-chat::REQ-012/AC-05, AC-07 on the phone as sender: a waiting file fails with 传输中断 when the
        // receiver no longer knows its transfer, or once its 24 hours are over
        @Test(arguments: [Return.receiverForgot, .waitLimitPassed])
        func aWaitingSendFailsAsInterrupted(when back: Return) async throws {
            try await withApp { model, stub, peer in
                _ = try await sendThatWaits(model, stub, peer)
                switch back {
                case .receiverForgot:
                    // The receiver at the same address, started again, knows no transfer
                    let port = try #require(stub.selfInfo.port)
                    stub.stop()
                    let fresh = try StubReceiver(statesMarker: true)
                    try await fresh.start(exactly: port)
                    defer { fresh.stop() }
                    try await backInFront(model)
                    try await until("the file failed") { status(model, peer, .sent) == .failed(.interrupted) }
                case .waitLimitPassed:
                    try await backInFront(model)
                    model.resumeRound(now: Date() + LocalSend.waitLimit + 1)
                    #expect(status(model, peer, .sent) == .failed(.interrupted))
                }
            }
        }

        /// The phone, as receiver, takes 300 000 bytes from a sender that resumes; the time in the background ends once
        /// 100 000 of them are kept, and the phone is back in front with the file waiting
        private func withWaitingReceive(
            storage: Storage = Storage(),
            _ body: (
                _ model: AppModel, _ sender: RawSender, _ answer: PrepareUploadResponse, _ data: Data, _ received: () -> Message?
            ) async throws -> Void
        ) async throws {
            let model = AppModel(usesMulticast: false, storage: storage)
            let autoAccept = model.autoAccept
            model.autoAccept = true
            defer { model.autoAccept = autoAccept }
            model.enterForeground()
            defer { model.enterBackground() }
            try await until("the phone's server") { model.isRunning }
            let own = DeviceInfo(alias: "Sender", fingerprint: "resume-test-sender", port: 1, protocol: "https")
            let data = Data((0..<300_000).map { UInt8(truncatingIfNeeded: $0 &* 7) })
            let received = { model.conversation(own.fingerprint).last }
            defer { removeLast(model, own.fingerprint) }
            let answer = try await receiveThatWaits(model, from: own, data)
            try await body(model, RawSender(port: model.port, as: own), answer, data, received)
        }

        /// The phone, in front, takes the first 100 000 bytes of `data` from `own`; the time in the background ends,
        /// and the phone is back in front with the file waiting
        private func receiveThatWaits(_ model: AppModel, from own: DeviceInfo, _ data: Data) async throws -> PrepareUploadResponse {
            let answer = try await RawSender(port: model.port, as: own).prepare(data)
            let received = { model.conversation(own.fingerprint).last }
            let cut = try RawSender(port: model.port, as: own).startCut(answer, data, at: 100_000)
            try await until("the kept bytes") {
                guard let path = received()?.partialPath else { return false }
                let url = AppFolders.incoming.appendingPathComponent(path)
                return (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) == 100_000
            }
            model.enterBackground()
            model.backgroundTimeEnded()
            try await until("the file waiting") { received()?.status == .waiting }
            await cut.end()
            try await backInFront(model)
            return answer
        }

        /// Removes the last message of a conversation, and its file
        private func removeLast(_ model: AppModel, _ peer: String) {
            guard let message = model.conversation(peer).last else { return }
            if let url = message.fileURL { try? FileManager.default.removeItem(at: url) }
            model.remove(message)
        }

        // ios-client::REQ-011/AC-02, transfer-chat::REQ-012/AC-01, REQ-013/AC-01 on the phone as receiver: the time in
        // the background ends while a file arrives; the file waits with its bytes kept in the app's own data, and once
        // the phone is back in front the sender continues from them
        @Test func aReceiveCutByTheEndOfTheBackgroundTimeWaitsAndGoesOn() async throws {
            try await withWaitingReceive { _, sender, answer, data, received in
                let held = try await sender.send(sender.request(answer, "HEAD"))
                #expect(held.value(forHTTPHeaderField: "Upload-Offset") == "100000")
                #expect(received()?.status == .transferring)
                let rest = try await sender.send(sender.request(answer, "POST", offset: 100_000), data.suffix(from: 100_000))
                #expect(rest.statusCode == 200)
                try await until("the file received") { received()?.status == .done }
                #expect(try Data(contentsOf: #require(received()?.fileURL)) == data)
                #expect(received()?.partialPath == nil)
            }
        }

        // transfer-chat::REQ-008/AC-05 on the phone as receiver: the waiting file grew at its sender; it shows that its
        // check failed
        @Test func aWaitingReceiveThatGrewFailsItsCheck() async throws {
            try await withWaitingReceive { _, sender, answer, data, received in
                _ = try await sender.send(sender.request(answer, "HEAD"))
                let rest = try await sender.send(sender.request(answer, "POST", offset: 100_000), data.suffix(from: 100_000) + [0])
                #expect(rest.statusCode == 500)
                #expect(received()?.status == .receiveFailed(.checksum))
                #expect(received()?.partialPath == nil)
            }
        }

        // transfer-chat::REQ-012/AC-06, REQ-013/AC-02 on the phone as receiver: the sender cancels the waiting file; it
        // shows as cancelled and its kept bytes go
        @Test func aWaitingReceiveTheSenderCancelsEnds() async throws {
            try await withWaitingReceive { _, sender, answer, _, received in
                let kept = AppFolders.incoming.appendingPathComponent(try #require(received()?.partialPath))
                let cancelled = try await sender.send(sender.request(answer, "DELETE"))
                #expect(cancelled.statusCode == 204)
                #expect(received()?.status == .receiveFailed(.cancelled))
                #expect(received()?.partialPath == nil)
                #expect(!FileManager.default.fileExists(atPath: kept.path))
            }
        }

        // transfer-chat section B, the sender cancelling the whole transfer midway, and REQ-013/AC-02 on the phone as
        // receiver: the file not yet received shows as cancelled and the bytes held for it go
        @Test func theSendersCancelOfItsTransferShowsTheFileAsCancelled() async throws {
            let model = AppModel(usesMulticast: false)
            let autoAccept = model.autoAccept
            model.autoAccept = true
            defer { model.autoAccept = autoAccept }
            model.enterForeground()
            defer { model.enterBackground() }
            try await until("the phone's server") { model.isRunning }
            let own = DeviceInfo(alias: "Sender", fingerprint: "session-cancel-sender", port: 1, protocol: "https")
            let sender = RawSender(port: model.port, as: own)
            let received = { model.conversation(own.fingerprint).last }
            defer { removeLast(model, own.fingerprint) }
            let data = Data((0..<300_000).map { UInt8(truncatingIfNeeded: $0 &* 5) })
            let answer = try await sender.prepare(data)
            let cut = try sender.startCut(answer, data, at: 100_000)
            try await until("bytes held") { received()?.partialPath != nil }
            let held = AppFolders.incoming.appendingPathComponent(try #require(received()?.partialPath))
            let cancelled = try await sender.send(sender.cancelRequest(answer))
            await cut.end()
            #expect(cancelled.statusCode == 200)
            #expect(received()?.status == .receiveFailed(.cancelled))
            #expect(received()?.partialPath == nil)
            #expect(!FileManager.default.fileExists(atPath: held.path))
        }

        // transfer-chat::REQ-012/AC-08 on the phone as receiver: a file that arrived whole is answered as arrived to its
        // sender after its transfer ended and the app started again, and its confirmation is taken
        @Test func aFileThatArrivedWholeIsAnsweredAsArrivedAfterARestart() async throws {
            try await withStorage { storage in
                let own = DeviceInfo(alias: "Sender", fingerprint: "receipt-test-sender", port: 1, protocol: "https")
                let data = Data((0..<5000).map { UInt8(truncatingIfNeeded: $0 &* 3) })
                let model = AppModel(usesMulticast: false, storage: storage)
                let autoAccept = model.autoAccept
                model.autoAccept = true
                defer { model.autoAccept = autoAccept }
                model.enterForeground()
                try await until("the phone's server") { model.isRunning }
                defer { removeLast(model, own.fingerprint) }
                let sender = RawSender(port: model.port, as: own)
                let answer = try await sender.prepare(data)
                let whole = try await sender.send(sender.request(answer, "POST"), data)
                #expect(whole.statusCode == 200)
                model.enterBackground()

                let again = AppModel(usesMulticast: false, storage: storage)
                try await backInFront(again)
                defer { again.enterBackground() }
                let asker = RawSender(port: again.port, as: own)
                let asked = try await asker.send(asker.request(answer, "HEAD"))
                let confirmed = try await asker.send(asker.request(answer, "POST", offset: 5000), Data())
                #expect(asked.statusCode == 204)
                #expect(asked.value(forHTTPHeaderField: "Upload-Offset") == "5000")
                #expect(confirmed.statusCode == 200)
            }
        }

        // transfer-chat::REQ-012/AC-08 with the phone's receipts.json at a start: the receipts its rule keeps are
        // answered as arrived, and written back as it changed them
        @Test func theFilesKeptAtAStartAreAnsweredUntilTheirTwentyFourHoursAreOver() async throws {
            try await withStorage { storage in
                let day: TimeInterval = 24 * 60 * 60
                let start = Date()
                let ended = KeptReceipt(sessionId: "s-ended", fileId: "f", token: "t-ended", size: 3000, endedAt: start.addingTimeInterval(-day + 600))
                let goingOn = KeptReceipt(sessionId: "s-going-on", fileId: "f", token: "t-going-on", size: 4000, endedAt: nil)
                let over = KeptReceipt(sessionId: "s-over", fileId: "f", token: "t-over", size: 5000, endedAt: start.addingTimeInterval(-day - 1))
                storage.save(receipts: [ended, goingOn, over])

                let model = AppModel(usesMulticast: false, storage: storage)
                try await backInFront(model)
                defer { model.enterBackground() }
                let started = Date()
                let asker = RawSender(port: model.port, as: DeviceInfo(alias: "Sender", fingerprint: "receipt-test-sender", port: 1, protocol: "https"))
                let ask = { (receipt: KeptReceipt) in
                    try await asker.send(asker.request(PrepareUploadResponse(sessionId: receipt.sessionId, files: ["f": receipt.token]), "HEAD"))
                }
                for receipt in [ended, goingOn] {
                    let asked = try await ask(receipt)
                    #expect(asked.statusCode == 204)
                    #expect(asked.value(forHTTPHeaderField: "Upload-Offset") == String(receipt.size))
                }
                #expect(try await ask(over).statusCode == 404)
                let saved = storage.loadReceipts()
                #expect(saved.map(\.sessionId).sorted() == ["s-ended", "s-going-on"])
                let counted = try #require(saved.first { $0.sessionId == goingOn.sessionId }?.endedAt)
                #expect(counted >= start && counted <= started)
            }
        }

        enum Cancelled { case first, second }

        // transfer-chat::REQ-012/AC-06, REQ-013/AC-02 on the phone as receiver, and section B's row for the app that
        // cancelled being closed before the other side learns of it: of two files waiting from two senders, the user
        // cancels one; it shows as cancelled, its kept bytes go, and its sender asking about it after the app started
        // again learns it. The other file waits on with its kept bytes.
        @Test(arguments: [Cancelled.first, .second])
        func theReceiverCancelsAWaitingFileAndItsSenderLearnsItAfterARestart(_ cancelled: Cancelled) async throws {
            try await withStorage { storage in
                try await withWaitingReceive(storage: storage) { model, sender, answer, data, _ in
                    let other = DeviceInfo(alias: "Other", fingerprint: "resume-test-other", port: 1, protocol: "https")
                    defer { removeLast(model, other.fingerprint) }
                    let otherAnswer = try await receiveThatWaits(model, from: other, data)
                    let (goneSender, goneAnswer, staysPeer) = switch cancelled {
                    case .first: (sender.info, answer, other.fingerprint)
                    case .second: (other, otherAnswer, sender.info.fingerprint)
                    }
                    let gone = { model.conversation(goneSender.fingerprint).last }
                    let stays = { model.conversation(staysPeer).last }
                    let message = try #require(gone())
                    let kept = AppFolders.incoming.appendingPathComponent(try #require(message.partialPath))
                    let keptOther = AppFolders.incoming.appendingPathComponent(try #require(stays()?.partialPath))
                    model.cancel(message)
                    #expect(gone()?.status == .receiveFailed(.cancelled))
                    #expect(gone()?.partialPath == nil)
                    #expect(!FileManager.default.fileExists(atPath: kept.path))
                    #expect(stays()?.status == .waiting)
                    #expect(FileManager.default.fileExists(atPath: keptOther.path))

                    model.enterBackground()
                    let again = AppModel(usesMulticast: false, storage: storage)
                    try await backInFront(again)
                    defer { again.enterBackground() }
                    let asked = RawSender(port: again.port, as: goneSender)
                    let held = try await asked.send(asked.request(goneAnswer, "HEAD"))
                    #expect(held.statusCode == 410)
                }
            }
        }

        // transfer-chat::REQ-012/AC-06 on the phone as sender: the user cancels the waiting file; it shows as
        // cancelled, and the receiver, reachable, is told at once and only once
        @Test func theSenderCancelsAWaitingFileAndTheReceiverIsTold() async throws {
            try await withStorage { storage in
                try await withApp(storage: storage) { model, stub, peer in
                    _ = try await sendThatWaits(model, stub, peer)
                    model.cancel(try #require(model.conversation(peer).last))
                    #expect(status(model, peer, .sent) == .failed(.cancelled))
                    try await until("the receiver told") { stub.failures == [.cancelled] }
                    try await until("the kept cancel dropped") { storage.loadCancels().isEmpty }
                    model.resumeRound()
                    try await settle()
                    #expect(stub.deletes == 1)
                }
            }
        }

        /// Sends a file that waits, takes its receiver away, and cancels the file: the receiver cannot be told yet.
        /// Returns when the file stopped, and where the receiver was.
        private func cancelWhileTheReceiverIsAway(_ model: AppModel, _ stub: StubReceiver, _ peer: String) async throws -> (Date, Int) {
            _ = try await sendThatWaits(model, stub, peer)
            let sent = try #require(model.conversation(peer).last)
            let port = try #require(stub.selfInfo.port)
            stub.stop()
            model.cancel(sent)
            #expect(status(model, peer, .sent) == .failed(.cancelled))
            // The receiver is told at once, and nothing listens: that attempt ends refused before a receiver is back
            // at the address, so that it cannot reach the one a test starts there
            try await Task.sleep(for: .milliseconds(500))
            return (try #require(sent.stoppedAt), port)
        }

        // Section B's row for the app that cancelled being closed before the other side learns of it, on the phone as
        // sender: after it started again, it tells the receiver once that is reachable
        @Test func aCancelTheReceiverWasNotToldOfIsToldAfterARestart() async throws {
            try await withStorage { storage in
                try await withApp(storage: storage) { model, stub, peer in
                    let (_, port) = try await cancelWhileTheReceiverIsAway(model, stub, peer)
                    model.enterBackground()
                    let again = AppModel(usesMulticast: false, storage: storage)
                    let back = try StubReceiver(statesMarker: true)
                    try await back.start(exactly: port)
                    defer { back.stop() }
                    try await backInFront(again)
                    defer { again.enterBackground() }
                    try await until("the receiver reachable") { again.device(peer)?.isOnline == true }
                    again.resumeRound()
                    try await until("the receiver told") { back.deletes == 1 }
                    try await until("the kept cancel dropped") { storage.loadCancels().isEmpty }
                }
            }
        }

        // transfer-chat::REQ-012/AC-05, AC-06 on the phone as sender: a cancel the receiver could not be told of is told
        // within the file's 24 hours from its stop, and dropped untold after them
        @Test(arguments: [(LocalSend.waitLimit - 1, true), (LocalSend.waitLimit, false)])
        func aSentCancelIsToldOnlyWithinTheFilesTwentyFourHours(after: TimeInterval, told: Bool) async throws {
            try await withStorage { storage in
                try await withApp(storage: storage) { model, stub, peer in
                    let (stopped, port) = try await cancelWhileTheReceiverIsAway(model, stub, peer)
                    let back = try StubReceiver(statesMarker: true)
                    try await back.start(exactly: port)
                    defer { back.stop() }
                    if told {
                        try await until("the receiver told") {
                            model.resumeRound(now: stopped + after)
                            return back.deletes == 1
                        }
                    } else {
                        try await until("the kept cancel dropped") {
                            model.resumeRound(now: stopped + after)
                            return storage.loadCancels().isEmpty
                        }
                        try await settle()
                        #expect(back.deletes == 0)
                    }
                }
            }
        }

        enum Again { case resent, pickedAgain }

        // transfer-chat::REQ-014/AC-04, AC-05, REQ-013/AC-01 on the phone as receiver: the sender resends the waiting
        // file; the phone answers with the bytes it holds, which the new message now names, the waiting message goes and
        // only the new one remains, which completes. The same file picked again, with a new resumeKey, is a new send
        // (AC-06): it starts from zero and the waiting one stays.
        @Test(arguments: [Again.resent, .pickedAgain])
        func aResendTakesOverTheWaitingFile(_ again: Again) async throws {
            try await withWaitingReceive { model, sender, _, data, received in
                let waiting = try #require(received())
                let earlier = { model.conversation(sender.info.fingerprint).first { $0.id == waiting.id } }
                switch again {
                case .resent:
                    let answer = try await sender.prepare(data)
                    #expect(answer.resume?["f"] == 100_000)
                    #expect(earlier() == nil)
                    #expect(received()?.partialPath == waiting.partialPath)
                    let rest = try await sender.send(sender.request(answer, "POST", offset: 100_000), data.suffix(from: 100_000))
                    #expect(rest.statusCode == 200)
                    try await until("the file received") { received()?.status == .done }
                    #expect(try Data(contentsOf: #require(received()?.fileURL)) == data)
                case .pickedAgain:
                    defer { removeLast(model, sender.info.fingerprint) }
                    let answer = try await sender.prepare(data, key: "k2")
                    #expect(answer.resume?["f"] == 0)
                    #expect(earlier()?.status == .waiting)
                    #expect(earlier()?.partialPath == waiting.partialPath)
                }
            }
        }

        enum Kept { case within, overdue, changed, pickedAgain }

        // transfer-chat::REQ-014/AC-04, REQ-012/AC-07 and REQ-013/AC-01 on the phone as receiver: the app was closed with
        // the file waiting, which then shows as failed with its bytes kept. A resend of the same file within their 24
        // hours continues from them, which the new message now names, and the failed message stays failed without them.
        // They are in the app's own data, not in its folder in the Files app. Past their 24 hours they are deleted while
        // the app runs; a changed file, or the same file picked again (AC-06), does not take them. Those start from zero.
        @Test(arguments: [Kept.within, .overdue, .changed, .pickedAgain])
        func aResendAfterARestartContinuesFromTheKeptBytes(_ kept: Kept) async throws {
            try await withStorage { storage in
                try await withWaitingReceive(storage: storage) { model, sender, _, data, _ in
                    model.enterBackground()
                    let again = AppModel(usesMulticast: false, storage: storage)
                    try await backInFront(again)
                    defer { again.enterBackground() }
                    let peer = sender.info.fingerprint
                    defer { removeLast(again, peer); removeLast(again, peer) }
                    let failed = try #require(again.conversation(peer).last)
                    #expect(failed.status == .receiveFailed(.interrupted))
                    let keptPath = try #require(failed.partialPath)
                    let keptFile = AppFolders.incoming.appendingPathComponent(keptPath).standardizedFileURL.path
                    #expect(FileManager.default.fileExists(atPath: keptFile))
                    #expect(!keptFile.hasPrefix(URL.documentsDirectory.standardizedFileURL.path))
                    var sent = data
                    var key = "k"
                    switch kept {
                    case .within: break
                    case .pickedAgain: key = "k2"
                    case .overdue:
                        again.resumeRound(now: try #require(failed.stoppedAt) + LocalSend.waitLimit)
                        #expect(!FileManager.default.fileExists(atPath: AppFolders.incoming.appendingPathComponent(keptPath).path))
                    case .changed: sent[0] &+= 1
                    }
                    let resender = RawSender(port: again.port, as: sender.info)
                    let answer = try await resender.prepare(sent, key: key)
                    let earlier = again.conversation(peer).first { $0.id == failed.id }
                    let received = { again.conversation(peer).last }
                    let held: Int64 = kept == .within ? 100_000 : 0
                    #expect(answer.resume?["f"] == held)
                    #expect(earlier?.status == .receiveFailed(.interrupted))
                    #expect(earlier?.partialPath == ([.changed, .pickedAgain].contains(kept) ? keptPath : nil))
                    if kept == .within { #expect(received()?.partialPath == keptPath) }
                    let rest = try await resender.send(resender.request(answer, "POST", offset: held), sent.suffix(from: Int(held)))
                    #expect(rest.statusCode == 200)
                    try await until("the file received") { received()?.status == .done }
                    #expect(try Data(contentsOf: #require(received()?.fileURL)) == sent)
                }
            }
        }

        /// What a receiver made by hand does with uploads, and how many connections brought it any
        final class Uploads {
            var cuts = true
            var connections = 0
        }

        // transfer-chat::REQ-018/AC-04, AC-05 for files that wait: they go on over the connections of a send, and while the
        // receiver breaks every connection only the first of them are tried
        @Test func waitingFilesGoOnOverTheConnectionsOfASend() async throws {
            let own = try Identity.loadOrCreate(
                tag: Data("com.aloongplanet.transfer.ios.tests.stub-receiver".utf8), label: "Transfer test stub receiver"
            ).fingerprint
            let uploads = Uploads()
            try await withRawPeer({ connection in
                let stream = HTTPStream(connection, BodyReading())
                var isCounted = false
                while let request = try await stream.nextRequest(remoteIP: "") {
                    let answer: HTTPResponse
                    switch request.path {
                    case LocalSend.register:
                        answer = .json(DeviceInfo(alias: "Raw", fingerprint: own))
                    case LocalSend.prepareUpload:
                        let asked = try await request.body.whole(upTo: LocalSend.maxFileList) { try JSONDecoder().decode(PrepareUploadRequest.self, from: $0) }
                        answer = .json(PrepareUploadResponse(sessionId: "s", files: asked.files.mapValues { _ in "token" }, resume: [:]))
                    case LocalSend.upload:
                        if !isCounted { await MainActor.run { uploads.connections += 1 } }
                        isCounted = true
                        if await uploads.cuts { return connection.cancel() }
                        answer = request.method == "HEAD" ? HTTPResponse(status: 204, headers: ["Upload-Offset": "0"]) : HTTPResponse(status: 200)
                    default:
                        answer = HTTPResponse(status: 200)
                    }
                    try await request.body.drain()
                    try await stream.send(answer)
                }
            }) { address, _ in
                try await withStorage { storage in
                    let model = AppModel(usesMulticast: false, storage: storage)
                    try await backInFront(model)
                    defer { model.enterBackground() }
                    let peer = try await model.addDevice(#require(HostInput("127.0.0.1:\(address.port)")))
                    let urls = try (0..<30).map { try OutgoingFiles.create(named: "\($0).bin", Data(count: 1000)) }
                    let all = { (status: Message.Status) in model.conversation(peer).filter { $0.status == status }.count == urls.count }
                    model.sendFiles(urls, to: peer)
                    try await until("the files to wait") { all(.waiting) }
                    uploads.connections = 0
                    model.resumeRound()
                    try await until("the first ones") { uploads.connections >= PeerClient.filesAtATime }
                    try await Task.sleep(for: .milliseconds(300))
                    #expect(uploads.connections < 2 * PeerClient.filesAtATime)
                    (uploads.cuts, uploads.connections) = (false, 0)
                    try await until("the files sent") {
                        model.resumeRound()
                        return all(.done)
                    }
                    // Of 60 requests
                    #expect((1...20).contains(uploads.connections))
                }
            }
        }

        // transfer-chat::REQ-014/AC-04 and ios-client::REQ-002/AC-05 on the phone as sender: the app was closed with the
        // file waiting, which then shows as failed; Send again continues from the bytes the receiver holds
        @Test func sendAgainAfterARestartContinuesFromTheBytesTheReceiverHolds() async throws {
            try await withStorage { storage in
                try await withApp(storage: storage) { model, stub, peer in
                    let data = try await sendThatWaits(model, stub, peer)
                    try await until("the cut upload over at the receiver") { stub.uploadsEnded == 1 }
                    stub.goIdle()
                    let held = try #require(stub.keptSizes().first)
                    model.enterBackground()
                    let again = AppModel(usesMulticast: false, storage: storage)
                    try await backInFront(again)
                    defer { again.enterBackground() }
                    let failed = try #require(again.conversation(peer).last)
                    #expect(failed.status == .failed(.interrupted))
                    again.resend(failed)
                    try await until("the ask") { stub.answers.count == 2 }
                    stub.answer(1, true)
                    try await until("the file sent") { again.conversation(peer).last?.status == .done }
                    #expect(stub.resumeKeys.last == [failed.resumeKey])
                    #expect(stub.uploadOffsets.last == String(held))
                    #expect(held > 0)
                    #expect(try Data(contentsOf: #require(stub.received.last)) == data)
                }
            }
        }

        // ios-client::REQ-002/AC-05, transfer-chat::REQ-014/AC-02, AC-06 on the phone as sender: Send again on a declined
        // file asks again with the file's resumeKey; choosing the same file again is a new send with a new one
        @Test func sendAgainOnADeclinedFileSendsItAgain() async throws {
            try await withApp { model, stub, peer in
                let url = try OutgoingFiles.create(named: "again.bin", Data(repeating: 1, count: 1000))
                // A delivered copy goes, so the file chosen again is copied first
                let chosenAgain = try OutgoingFiles.copy(of: url)
                model.sendFiles([url], to: peer)
                try await until("the ask") { stub.answers.count == 1 }
                stub.answer(0, false)
                try await until("the file declined") { status(model, peer, .sent) == .declined }
                let declined = try #require(model.conversation(peer).last)
                model.resend(declined)
                try await until("the ask again") { stub.answers.count == 2 }
                stub.answer(1, true)
                try await until("the file sent") { status(model, peer, .sent) == .done }
                #expect(!model.conversation(peer).contains { $0.id == declined.id })
                model.sendFiles([chosenAgain], to: peer)
                try await until("the new send's ask") { stub.answers.count == 3 }
                stub.answer(2, false)
                #expect(stub.resumeKeys.count == 3)
                #expect(stub.resumeKeys[1] == [declined.resumeKey])
                #expect(stub.resumeKeys[2] != stub.resumeKeys[0])
            }
        }

        // ios-client::REQ-002/AC-05 on the phone as sender: Send again on a text that failed sends it again
        @Test func sendAgainOnAFailedTextSendsItAgain() async throws {
            try await withApp { model, stub, peer in
                let port = try #require(stub.selfInfo.port)
                stub.stop()
                model.sendText("hello again", to: peer)
                try await until("the text failed") {
                    if case .failed = status(model, peer, .sent) { true } else { false }
                }
                let back = try StubReceiver(statesMarker: true)
                try await back.start(exactly: port)
                defer { back.stop() }
                model.resend(try #require(model.conversation(peer).last))
                try await until("the text sent") { status(model, peer, .sent) == .done }
                #expect(back.texts == ["hello again"])
            }
        }

        // transfer-chat::REQ-012/AC-07, REQ-013/AC-01, ios-client's failure mode for the app closed during a transfer: at
        // its start the app ends what the previous run left under way or waiting; kept bytes stay for their 24 hours
        // from when the file stopped, and go after them, or when no message names them
        @Test func atItsStartTheAppEndsWhatThePreviousRunLeftUnderWay() async throws {
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: folder) }
            let names = (fresh: "fresh-\(UUID())", old: "old-\(UUID())", orphan: "orphan-\(UUID())")
            for name in [names.fresh, names.old, names.orphan] {
                try Data(count: 10).write(to: AppFolders.incoming.appendingPathComponent(name))
            }
            defer { for name in [names.fresh, names.old] { try? FileManager.default.removeItem(at: AppFolders.incoming.appendingPathComponent(name)) } }
            let peer = "previous-run-peer"
            func file(_ direction: Message.Direction, _ status: Message.Status, partial: String? = nil, stopped: Date? = nil) -> Message {
                var message = Message(direction: direction, peer: peer, content: .file(name: "a.bin", size: 10, path: nil), status: status)
                (message.partialPath, message.stoppedAt) = (partial, stopped)
                return message
            }
            let stored = [
                file(.sent, .transferring), file(.sent, .waiting),
                Message(direction: .sent, peer: peer, content: .text("hi"), status: .transferring),
                file(.received, .waiting, partial: names.fresh), file(.received, .awaitingAnswer),
                file(.received, .receiveFailed(.interrupted), partial: names.old, stopped: Date() - LocalSend.waitLimit - 60)
            ]
            Storage(folder: folder).save(messages: stored)

            let model = AppModel(usesMulticast: false, storage: Storage(folder: folder))
            let statuses = model.conversation(peer).map(\.status)
            #expect(statuses == [
                .failed(.interrupted), .failed(.interrupted), .failed(.network),
                .receiveFailed(.interrupted), .expired, .receiveFailed(.interrupted)
            ])
            let fresh = try #require(model.conversation(peer).first { $0.partialPath == names.fresh })
            #expect(fresh.stoppedAt != nil)
            #expect(FileManager.default.fileExists(atPath: AppFolders.incoming.appendingPathComponent(names.fresh).path))
            #expect(!FileManager.default.fileExists(atPath: AppFolders.incoming.appendingPathComponent(names.old).path))
            #expect(model.conversation(peer).last?.partialPath == nil)
            #expect(!FileManager.default.fileExists(atPath: AppFolders.incoming.appendingPathComponent(names.orphan).path))
        }
    }
}

/// What a waiting sent file does on the receiver's answer about the bytes it holds (ADR-0028), and when its 24 hours
/// are over
struct WaitingSendTests {
    @Test(arguments: [
        (HeldAnswer.held(5), HeldAnswer.Step.sendRest(from: 5)),
        (.status(410), .fail(.cancelled)), // transfer-chat::REQ-012/AC-06
        (.status(404), .fail(.interrupted)), // transfer-chat::REQ-012/AC-07
        (.status(409), .waitForNextRound),
        (.status(403), .waitForNextRound),
        (.unreachable, .waitForNextRound)
    ])
    func theReceiversAnswerDecidesTheNextStep(_ answer: HeldAnswer, _ step: HeldAnswer.Step) {
        #expect(answer.step == step)
    }

    // transfer-chat::REQ-012/AC-06: a cancel is told once the receiver's answer shows it knows of it
    @Test(arguments: [
        (CancelAnswer.status(204), true), (.status(404), true),
        (.status(409), false), (.status(403), false), (.status(500), false), (.unreachable, false)
    ])
    func aCancelIsToldOnAnAnswerThatKnowsOfIt(_ answer: CancelAnswer, _ told: Bool) {
        #expect(answer.isTold == told)
    }

    // transfer-chat::REQ-012/AC-06: only a waiting file has 取消 / Cancel, on both sides
    @Test(arguments: [
        (Message.Status.waiting, true), (.transferring, false), (.awaitingAnswer, false), (.done, false),
        (.failed(.interrupted), false), (.receiveFailed(.cancelled), false)
    ])
    func onlyAWaitingFileCanBeCancelled(_ status: Message.Status, _ cancellable: Bool) {
        for direction in [Message.Direction.sent, .received] {
            let message = Message(direction: direction, peer: "p", content: .file(name: "a.bin", size: 1, path: nil), status: status)
            #expect(message.canBeCancelled == cancellable)
        }
    }

    // transfer-chat::REQ-012/AC-05: the 24 hours count from when the file stopped
    @Test func aWaitingSendIsOverAfterItsTwentyFourHours() {
        let stopped = Date(timeIntervalSinceReferenceDate: 1000)
        let waiting = WaitingSend(peer: "p", session: "s", fileId: "f", token: "t", url: URL(fileURLWithPath: "/tmp/f"), stoppedAt: stopped)
        #expect(!waiting.isOver(at: stopped + 24 * 60 * 60 - 1))
        #expect(waiting.isOver(at: stopped + 24 * 60 * 60))
    }

    /// A kept cancel goes once the file's 24 hours from its stop are over (transfer-chat::REQ-012/AC-05)
    @Test func aKeptCancelIsOverAfterItsTwentyFourHours() {
        let stopped = Date(timeIntervalSinceReferenceDate: 1000)
        let cancel = KeptCancel(direction: .sent, peer: "p", sessionId: "s", fileId: "f", token: "t", stoppedAt: stopped)
        #expect(!cancel.isOver(at: stopped + 24 * 60 * 60 - 1))
        #expect(cancel.isOver(at: stopped + 24 * 60 * 60))
    }

    /// The receipts kept at a start: one whose transfer had not ended counts from the start, and one goes once its 24
    /// hours from its end are over (transfer-chat::REQ-012/AC-08)
    @Test func theReceiptsKeptAtAStartAreThoseWhoseTwentyFourHoursAreNotOver() {
        let now = Date(timeIntervalSinceReferenceDate: 100_000)
        let day: TimeInterval = 24 * 60 * 60
        let receipt = { (id: String, endedAt: Date?) in KeptReceipt(sessionId: id, fileId: "f", token: "t", size: 1, endedAt: endedAt) }
        let restored = KeptReceipt.restored([
            receipt("short-of-24-hours", now - day + 1), receipt("going-on", nil), receipt("24-hours", now - day)
        ], at: now)
        #expect(restored == [receipt("short-of-24-hours", now - day + 1), receipt("going-on", now)])
    }
}

/// The messages the app keeps across runs (ios-client, Implementation Decisions): an earlier version's file reads with
/// the new fields absent, and the new fields and status come back as written.
struct StoredMessagesTests {
    @Test func messagesFromBeforeResumingStillRead() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        // Shaped as a real messages.json written by the app before resuming
        let earlier = #"""
        [{"content":{"file":{"size":24361,"path":"IMG_1989.jpeg","name":"IMG_1989.jpeg"}},"peer":"FFFF","date":818576787.1572978,"status":{"done":{}},"id":"D54BA459-1ACE-407F-9DD8-8598E43CF2B9","direction":"received"},
         {"content":{"file":{"name":"预算.xlsx","size":96000}},"direction":"sent","date":819176587.1572978,"peer":"EEEE","status":{"failed":{"_0":"offline"}},"id":"08B3F09B-D6C7-4F48-962C-C81350F5A0FB"},
         {"status":{"done":{}},"direction":"received","date":819266087.1572978,"content":{"text":{"_0":"刚拍的，你看下"}},"id":"2F77FBBA-DD95-46DC-AB0A-4058167B52C0","peer":"AAAA"},
         {"peer":"AAAA","content":{"file":{"name":"发布会素材.mov","size":1240000000}},"status":{"receiveFailed":{"_0":"interrupted"}},"date":819268058.1262,"id":"AB7C0207-0D7D-4011-8DA8-F1DE42B1F84F","direction":"received"}]
        """#
        try Data(earlier.utf8).write(to: folder.appendingPathComponent("messages.json"))
        let messages = Storage(folder: folder).loadMessages()
        #expect(messages.map(\.status) == [.done, .failed(.offline), .done, .receiveFailed(.interrupted)])
        #expect(messages.allSatisfy { $0.resumeKey == nil && $0.sha256 == nil && $0.partialPath == nil && $0.stoppedAt == nil })

        var waiting = Message(direction: .received, peer: "AAAA", content: .file(name: "a.bin", size: 9, path: nil), status: .waiting)
        (waiting.resumeKey, waiting.sha256, waiting.partialPath, waiting.stoppedAt) = ("k", "abc", "p", Date(timeIntervalSinceReferenceDate: 1000))
        var cancelled = waiting
        (cancelled.id, cancelled.status) = (UUID(), .receiveFailed(.cancelled))
        Storage(folder: folder).save(messages: [waiting, cancelled])
        #expect(Storage(folder: folder).loadMessages() == [waiting, cancelled])
    }

    /// The kept receipts (ios-client, Implementation Decisions) come back as written, one without `endedAt` too; an
    /// entry that cannot be read is left out
    @Test func keptReceiptsReadBackAndAnUnreadableEntryIsLeftOut() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let ended = KeptReceipt(sessionId: "s1", fileId: "f1", token: "t1", size: 10, endedAt: Date(timeIntervalSinceReferenceDate: 1000))
        let going = KeptReceipt(sessionId: "s2", fileId: "f2", token: "t2", size: 20, endedAt: nil)
        Storage(folder: folder).save(receipts: [ended, going])
        #expect(Storage(folder: folder).loadReceipts() == [ended, going])

        let written = #"""
        [{"sessionId":"s1","fileId":"f1","token":"t1","size":10,"endedAt":1000},
         {"sessionId":"s2","fileId":"f2","token":"t2","size":20},
         {"sessionId":"s3","fileId":"f3","token":"t3"}]
        """#
        try Data(written.utf8).write(to: folder.appendingPathComponent("receipts.json"))
        #expect(Storage(folder: folder).loadReceipts() == [ended, going])
    }

    /// The kept cancels (ios-client, Implementation Decisions) come back as written; an entry an earlier or later version
    /// wrote that this one cannot read is left out, and the rest still read
    @Test func keptCancelsReadBackAndAnUnreadableEntryIsLeftOut() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let stopped = Date(timeIntervalSinceReferenceDate: 1000)
        let sent = KeptCancel(direction: .sent, peer: "AAAA", sessionId: "s1", fileId: "f1", token: "t1", stoppedAt: stopped)
        let received = KeptCancel(direction: .received, peer: "BBBB", sessionId: "s2", fileId: "f2", token: "t2", stoppedAt: stopped)
        Storage(folder: folder).save(cancels: [sent, received])
        #expect(Storage(folder: folder).loadCancels() == [sent, received])

        let written = #"""
        [{"direction":"sent","peer":"AAAA","sessionId":"s1","fileId":"f1","token":"t1","stoppedAt":1000},
         {"direction":"elsewhere","peer":"CCCC","sessionId":"s3","fileId":"f3","token":"t3","stoppedAt":1000}]
        """#
        try Data(written.utf8).write(to: folder.appendingPathComponent("cancels.json"))
        #expect(Storage(folder: folder).loadCancels() == [sent])
    }
}
