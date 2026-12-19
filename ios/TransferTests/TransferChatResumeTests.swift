import Foundation
import Testing
@testable import Transfer

/// Resuming in the whole app (ADR-0028): what the phone does when iOS ends its time in the background in the middle of
/// a transfer, and what it finds of the previous run at its start.
///
/// Not covered here: whether iOS ends the time because the user stopped the transfer or for its own reasons
/// (ios-client::REQ-004/AC-04) is not told by the background task's expiry; that is checked on a device.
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

        // transfer-chat::REQ-012/AC-06, ADR-0028 on the phone as sender: a receiver that cancelled the waiting file (410)
        // ends it as cancelled; a busy one (409) leaves it waiting, asked again on the next round, and it goes on once
        // the receiver answers
        @Test(arguments: [410, 409])
        func aWaitingSendFollowsTheReceiversAnswer(_ answer: Int) async throws {
            try await withApp { model, stub, peer in
                let data = try await sendThatWaits(model, stub, peer)
                stub.answersHead = answer
                try await backInFront(model)
                model.resumeRound()
                if answer == 410 {
                    try await until("the file cancelled") { status(model, peer, .sent) == .failed(.cancelled) }
                } else {
                    try await until("the next round's question") { stub.heads >= 2 }
                    #expect(status(model, peer, .sent) == .waiting)
                    stub.answersHead = nil
                    try await until("the file sent") { status(model, peer, .sent) == .done }
                    #expect(try Data(contentsOf: #require(stub.received.last)) == data)
                }
            }
        }

        /// The phone, as receiver, takes 300 000 bytes from a sender that resumes; the time in the background ends once
        /// 100 000 of them are kept, and the phone is back in front with the file waiting
        private func withWaitingReceive(
            _ body: (_ sender: RawSender, _ answer: PrepareUploadResponse, _ data: Data, _ received: () -> Message?) async throws -> Void
        ) async throws {
            let model = AppModel(usesMulticast: false)
            let autoAccept = model.autoAccept
            model.autoAccept = true
            defer { model.autoAccept = autoAccept }
            model.enterForeground()
            defer { model.enterBackground() }
            try await until("the phone's server") { model.isRunning }
            let own = DeviceInfo(alias: "Sender", fingerprint: "resume-test-sender", port: 1, protocol: "https")
            let data = Data((0..<300_000).map { UInt8(truncatingIfNeeded: $0 &* 7) })
            let answer = try await RawSender(port: model.port, as: own).prepare(data)
            let received = { model.conversation(own.fingerprint).last }
            defer {
                if let message = received() {
                    if let url = message.fileURL { try? FileManager.default.removeItem(at: url) }
                    model.remove(message)
                }
            }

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
            try await body(RawSender(port: model.port, as: own), answer, data, received)
        }

        // ios-client::REQ-011/AC-02, transfer-chat::REQ-012/AC-01, REQ-013/AC-01 on the phone as receiver: the time in
        // the background ends while a file arrives; the file waits with its bytes kept in the app's own data, and once
        // the phone is back in front the sender continues from them
        @Test func aReceiveCutByTheEndOfTheBackgroundTimeWaitsAndGoesOn() async throws {
            try await withWaitingReceive { sender, answer, data, received in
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

        // transfer-chat::REQ-012/AC-06, REQ-013/AC-02 on the phone as receiver: the sender cancels the waiting file; it
        // shows as cancelled and its kept bytes go
        @Test func aWaitingReceiveTheSenderCancelsEnds() async throws {
            try await withWaitingReceive { sender, answer, _, received in
                let kept = AppFolders.incoming.appendingPathComponent(try #require(received()?.partialPath))
                let cancelled = try await sender.send(sender.request(answer, "DELETE"))
                #expect(cancelled.statusCode == 204)
                #expect(received()?.status == .receiveFailed(.cancelled))
                #expect(received()?.partialPath == nil)
                #expect(!FileManager.default.fileExists(atPath: kept.path))
            }
        }

        // transfer-chat::REQ-012/AC-07, REQ-013/AC-01, section D: at its start the app ends what the previous run left
        // under way or waiting; kept bytes stay for their 24 hours from when the file stopped, and go after them, or
        // when no message names them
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

/// The messages the app keeps across runs (section D): an earlier version's file reads with the new fields absent, and
/// the new fields and status come back as written.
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
}
