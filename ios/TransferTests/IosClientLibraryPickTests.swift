import Foundation
import Testing
import UIKit
@testable import Transfer

// Gaps: PhotoKitLibrary itself (the access question, whether the library states an item is not on the phone, the
// download from iCloud, edits and slow-motion videos) needs a photo library with iCloud items, and is checked on an
// iPhone with iCloud Photos and Optimize Storage on. The Chats tab's line while an item downloads
// (ios-client::REQ-009/AC-05) and the message's labels are views, checked on screenshots. So are the panel's parts of
// ios-client::REQ-002/AC-06: picked photos numbered in the order picked, sent after the text, and dropped when the
// panel closes; no test drives the chat view.

/// A photo library a test drives: what each item is called, whether it is in iCloud, whether its taking waits for the
/// test, and whether it fails
@MainActor
final class FakeLibrary: PhotoLibrary {
    struct Item {
        var name: String
        var inCloud = false
        var held = false
        var fails = false
        var bytes = 1_000
    }

    var items: [String: Item]
    var grantsAccess = true
    var holdsAccess = false
    /// Waits on the access question, while `holdsAccess`
    private(set) var accessAsked = false
    /// Items whose taking was stopped by a cancel
    private(set) var cancelled: Set<String> = []
    private var accessGate: CheckedContinuation<Void, Never>?
    private var gates: [String: CheckedContinuation<Void, Error>] = [:]

    init(_ items: [String: Item]) { self.items = items }

    func requestAccess() async -> Bool {
        accessAsked = true
        if holdsAccess { await withCheckedContinuation { accessGate = $0 } }
        return grantsAccess
    }

    func answerAccess() {
        holdsAccess = false
        accessGate?.resume()
        accessGate = nil
    }

    func name(of item: String) async -> String? { items[item]?.name }

    func take(_ item: String, downloading: @escaping @Sendable (Double) -> Void) async throws -> URL {
        guard let found = items[item] else { throw SendFailure.unreadable }
        if found.inCloud { downloading(0.4) }
        if found.held {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { gates[item] = $0 }
            } onCancel: {
                Task { @MainActor in self.stop(item) }
            }
        }
        if found.fails { throw found.inCloud ? SendFailure.iCloudDownload : CocoaError(.fileReadUnknown) }
        return try OutgoingFiles.create(named: found.name, Data(count: found.bytes))
    }

    func isWaiting(_ item: String) -> Bool { gates[item] != nil }

    func release(_ item: String) {
        items[item]?.held = false
        gates.removeValue(forKey: item)?.resume()
    }

    private func stop(_ item: String) {
        cancelled.insert(item)
        gates.removeValue(forKey: item)?.resume(throwing: CancellationError())
    }
}

/// A hand-over by the system picker that waits for the test
@MainActor
final class HandOver {
    let name: String
    private(set) var began = false
    private var gate: CheckedContinuation<Void, Never>?
    private var released = false

    init(_ name: String) { self.name = name }

    func run() async throws -> URL {
        began = true
        if !released { await withCheckedContinuation { gate = $0 } }
        return try OutgoingFiles.create(named: name, Data(count: 500))
    }

    func release() {
        released = true
        gate?.resume()
        gate = nil
    }
}

/// Photos and videos picked from the library and taken from it (ios-client::REQ-002/AC-08 to ios-client::REQ-002/AC-14,
/// ios-client::REQ-004/AC-05)
extension WholeApp {
    @MainActor
    @Suite struct AppLibraryPickTests {
        /// The whole app on saved data of its own, so that nothing an earlier run left in the conversation shows
        private func withPickApp(_ library: FakeLibrary, _ body: (AppModel, StubReceiver, String) async throws -> Void) async throws {
            try await withStorage { storage in try await withApp(storage: storage, library: library, body) }
        }

        private func pick(_ item: String) -> (item: String?, handOver: () async throws -> URL) {
            (item, {
                Issue.record("the picker handed over \(item), which the library could give")
                throw CocoaError(.fileReadUnknown)
            })
        }

        private func pick(_ item: String?, _ handOver: HandOver) -> (item: String?, handOver: () async throws -> URL) {
            (item, { try await handOver.run() })
        }

        private func names(_ model: AppModel, _ peer: String) -> [String] {
            model.conversation(peer).compactMap {
                if case .file(let name, _, _) = $0.content { name } else { nil }
            }
        }

        private func status(_ model: AppModel, _ peer: String, _ name: String) -> Message.Status? {
            model.conversation(peer).first {
                if case .file(name, _, _) = $0.content { true } else { false }
            }?.status
        }

        private func message(_ model: AppModel, _ peer: String, _ name: String) throws -> Message {
            try #require(model.conversation(peer).first {
                if case .file(name, _, _) = $0.content { true } else { false }
            })
        }

        // ios-client::REQ-002/AC-08
        @Test func aPickedItemShowsAtOnceUnderItsLibraryNameAndGoesUnderIt() async throws {
            let library = FakeLibrary(["a": .init(name: "IMG_0001.MOV", held: true, bytes: 1_234)])
            try await withPickApp(library) { model, stub, peer in
                try await model.sendPicked([pick("a")], to: peer)
                let shown = try #require(model.conversation(peer).last)
                #expect(names(model, peer) == ["IMG_0001.MOV"])
                #expect(shown.libraryItem == "a")
                #expect(shown.fileURL == nil)
                #expect(model.taking[shown.id] == .reading)

                library.release("a")
                try await until("the ask") { stub.asks.count == 1 }
                #expect(stub.asks[0] == ["IMG_0001.MOV"])
                let taken = try #require(model.conversation(peer).last)
                guard case .file(_, let size, _) = taken.content else {
                    Issue.record("not a file")
                    return
                }
                #expect(size == 1_234)
                #expect(model.taking[taken.id] == nil)
                stub.answer(0, true)
                try await until("the file done") { model.conversation(peer).last?.status == .done }
            }
        }

        // ios-client::REQ-002/AC-08: the first time, the messages wait for the access question
        @Test func theMessagesWaitForTheAccessQuestion() async throws {
            let library = FakeLibrary(["a": .init(name: "IMG_0002.HEIC", held: true)])
            library.holdsAccess = true
            try await withPickApp(library) { model, _, peer in
                let sending = Task { try await model.sendPicked([pick("a")], to: peer) }
                try await until("the question") { library.accessAsked }
                #expect(model.conversation(peer).isEmpty)
                library.answerAccess()
                try await sending.value
                #expect(names(model, peer) == ["IMG_0002.HEIC"])
                model.cancel(try message(model, peer, "IMG_0002.HEIC"))
            }
        }

        // ios-client::REQ-002/AC-09
        @Test func onlyAnItemTheLibraryStatesIsInICloudShowsItsDownload() async throws {
            let library = FakeLibrary([
                "busy": .init(name: "first.bin"),
                "cloud": .init(name: "IMG_0003.MOV", inCloud: true, held: true),
                "here": .init(name: "IMG_0004.MOV", held: true)
            ])
            try await withPickApp(library) { model, stub, peer in
                // A send whose ask the stub holds keeps the attachment lane, so the next request waits in it
                try await model.sendPicked([pick("busy")], to: peer)
                try await until("the first ask") { stub.asks.count == 1 }

                try await model.sendPicked([pick("cloud"), pick("here")], to: peer)
                let cloud = try message(model, peer, "IMG_0003.MOV"), here = try message(model, peer, "IMG_0004.MOV")
                try await until("the download") { model.taking[cloud.id] == .downloading(0.4) }
                try await until("both taken from the library") { library.isWaiting("here") }
                #expect(model.taking[here.id] == .reading)

                library.release("cloud")
                library.release("here")
                try await until("taken") { model.taking.isEmpty }
                // Waiting in the attachment lane, it is preparing (transfer-chat::REQ-017/AC-01)
                #expect(model.preparing.isSuperset(of: [cloud.id, here.id]))
                stub.answer(0, true)
                // Each item in a request of its own (ios-client::REQ-002/AC-11)
                for ask in 1...2 {
                    try await until("ask \(ask)") { stub.asks.count == ask + 1 }
                    stub.answer(ask, true)
                }
                try await until("all done") { model.conversation(peer).allSatisfy { $0.status == .done } }
            }
        }

        // ios-client::REQ-002/AC-10: without access every item is handed over by the picker
        @Test func withoutAccessThePickerHandsTheItemsOver() async throws {
            let library = FakeLibrary(["a": .init(name: "IMG_0005.HEIC")])
            library.grantsAccess = false
            let handOver = HandOver("handed.jpeg"), other = HandOver("other.png")
            other.release()
            try await withPickApp(library) { model, stub, peer in
                let sending = Task { try await model.sendPicked([pick("a", handOver), pick(nil, other)], to: peer) }
                try await until("the hand-over") { handOver.began }
                #expect(model.handingOver[peer] == 1)
                #expect(model.conversation(peer).isEmpty)
                handOver.release()
                try await sending.value
                #expect(model.handingOver[peer] == nil)
                #expect(names(model, peer) == ["handed.jpeg", "other.png"])
                #expect(model.conversation(peer).allSatisfy { $0.libraryItem == nil })
                // Each handed-over item in a request of its own (ios-client::REQ-002/AC-11)
                try await until("the first ask") { stub.asks.count == 1 }
                #expect(stub.asks[0] == ["handed.jpeg"])
                stub.answer(0, true)
                try await until("the second ask") { stub.asks.count == 2 }
                #expect(stub.asks[1] == ["other.png"])
                stub.answer(1, true)
                try await until("all done") { model.conversation(peer).allSatisfy { $0.status == .done } }
            }
        }

        // ios-client::REQ-002/AC-10, ios-client::REQ-002/AC-11: limited access without one of the items
        @Test func aPickPartlyOutOfReachShowsOnceHandedOverInTheOrderPicked() async throws {
            let library = FakeLibrary(["in": .init(name: "IMG_0006.MOV", inCloud: true, held: true)])
            let handOver = HandOver("IMG_0007.jpeg")
            try await withPickApp(library) { model, stub, peer in
                let sending = Task { try await model.sendPicked([pick("in"), pick("out", handOver)], to: peer) }
                try await until("the hand-over") { handOver.began }
                #expect(model.conversation(peer).isEmpty)
                handOver.release()
                try await sending.value
                #expect(names(model, peer) == ["IMG_0006.MOV", "IMG_0007.jpeg"])
                let inReach = try message(model, peer, "IMG_0006.MOV")
                try await until("the download") { model.taking[inReach.id] == .downloading(0.4) }

                // The handed-over item goes at once, on its own
                try await until("the first ask") { stub.asks.count == 1 }
                #expect(stub.asks[0] == ["IMG_0007.jpeg"])
                stub.answer(0, true)
                try await until("the handed-over item done") { status(model, peer, "IMG_0007.jpeg") == .done }
                #expect(model.taking[inReach.id] == .downloading(0.4))

                library.release("in")
                try await until("the second ask") { stub.asks.count == 2 }
                #expect(stub.asks[1] == ["IMG_0006.MOV"])
                stub.answer(1, true)
                try await until("all done") { model.conversation(peer).allSatisfy { $0.status == .done } }
            }
        }

        // ios-client::REQ-002/AC-11; ios-client::REQ-004/AC-05: the app keeps going while an item is still taken after
        // another of its pick was sent
        @Test func eachPickedItemGoesInItsOwnRequestAsSoonAsItIsTaken() async throws {
            let library = FakeLibrary(["a": .init(name: "IMG_0008.HEIC"), "b": .init(name: "IMG_0009.MOV", held: true)])
            let activity = FakeActivity()
            try await withStorage { storage in try await withApp(storage: storage, library: library, activity: activity) { model, stub, peer in
                try await model.sendPicked([pick("a"), pick("b")], to: peer)
                let second = try message(model, peer, "IMG_0009.MOV")
                try await until("the first ask") { stub.asks.count == 1 }
                #expect(stub.asks[0] == ["IMG_0008.HEIC"])
                stub.answer(0, true)
                try await until("the first done") { status(model, peer, "IMG_0008.HEIC") == .done }
                #expect(library.isWaiting("b"))
                #expect(model.taking[second.id] != nil)
                #expect(activity.isRunning)

                library.release("b")
                try await until("the second ask") { stub.asks.count == 2 }
                #expect(stub.asks[1] == ["IMG_0009.MOV"])
                stub.answer(1, true)
                try await until("all done") { model.conversation(peer).allSatisfy { $0.status == .done } }
                try await until("the activity ended") { !activity.isRunning }
            } }
        }

        // ios-client::REQ-002/AC-12
        @Test func cancellingAnItemStopsItsTakingAndTheRestGoes() async throws {
            let library = FakeLibrary(["a": .init(name: "IMG_0010.MOV"), "b": .init(name: "IMG_0011.MOV", inCloud: true, held: true)])
            try await withPickApp(library) { model, stub, peer in
                try await model.sendPicked([pick("a"), pick("b")], to: peer)
                let second = try message(model, peer, "IMG_0011.MOV")
                try await until("the download") { model.taking[second.id] == .downloading(0.4) }
                #expect(model.canCancel(second))

                model.cancel(second)
                #expect(try message(model, peer, "IMG_0011.MOV").status == .failed(.cancelled))
                #expect(model.taking[second.id] == nil)
                try await until("the download stopped") { library.cancelled == ["b"] }
                try await until("the ask") { stub.asks.count == 1 }
                #expect(stub.asks[0] == ["IMG_0010.MOV"])
                stub.answer(0, true)
                try await until("the first done") { status(model, peer, "IMG_0010.MOV") == .done }
            }
        }

        // ios-client::REQ-002/AC-13
        @Test func anItemThatCannotBeTakenFailsWithWhy() async throws {
            let library = FakeLibrary(["a": .init(name: "IMG_0012.MOV", inCloud: true, fails: true)])
            try await withPickApp(library) { model, stub, peer in
                try await model.sendPicked([pick("a")], to: peer)
                try await until("the failure") { model.conversation(peer).last?.status == .failed(.iCloudDownload) }
                #expect(model.taking.isEmpty)
                #expect(stub.asks.isEmpty)
            }
        }

        // ios-client::REQ-002/AC-14
        @Test func sendAgainTakesAnItemNeverTakenFromTheLibraryAgain() async throws {
            let library = FakeLibrary(["a": .init(name: "IMG_0013.MOV", inCloud: true, fails: true)])
            try await withPickApp(library) { model, stub, peer in
                try await model.sendPicked([pick("a")], to: peer)
                try await until("the failure") { model.conversation(peer).last?.status == .failed(.iCloudDownload) }
                let failed = try #require(model.conversation(peer).last)
                #expect(model.canResend(failed))

                library.items["a"]?.fails = false
                model.resend(failed)
                try await until("the ask") { stub.asks.count == 1 }
                #expect(stub.asks[0] == ["IMG_0013.MOV"])
                stub.answer(0, true)
                try await until("the file done") { model.conversation(peer).last?.status == .done }
                #expect(model.conversation(peer).count == 1)
            }
        }

        // ios-client::REQ-004/AC-05
        @Test func takingAnItemKeepsTheAppGoingAndTheEndOfItsTimeInterruptsIt() async throws {
            let library = FakeLibrary(["a": .init(name: "IMG_0014.MOV", inCloud: true, held: true)])
            try await withPickApp(library) { model, _, peer in
                try await model.sendPicked([pick("a")], to: peer)
                let taken = try #require(model.conversation(peer).last)
                #expect(UIApplication.shared.isIdleTimerDisabled)
                model.enterBackground()
                #expect(model.isRunning)

                model.backgroundTimeEnded()
                #expect(model.conversation(peer).last?.status == .failed(.interrupted))
                #expect(model.taking[taken.id] == nil)
                try await until("the download stopped") { library.cancelled == ["a"] }
                model.enterForeground()
            }
        }

        // ios-client::REQ-004/AC-03: a pick's files are covered from when they appear until they are sent, whether
        // taken from the library or handed over by the picker
        @Test(arguments: [true, false])
        func aPickKeepsTheAppGoingInTheBackgroundUntilItsFilesAreSent(fromLibrary: Bool) async throws {
            let library = FakeLibrary(["a": .init(name: "IMG_0018.MOV")])
            library.grantsAccess = fromLibrary
            let handOver = HandOver("IMG_0018.MOV")
            handOver.release()
            let activity = FakeActivity()
            try await withStorage { storage in try await withApp(storage: storage, library: library, activity: activity) { model, stub, peer in
                try await model.sendPicked([pick("a", handOver)], to: peer)
                try await until("the ask") { stub.asks.count == 1 }
                #expect(activity.isRunning)
                #expect(activity.state().remaining == 1)
                stub.answer(0, true)
                try await until("the file done") { model.conversation(peer).last?.status == .done }
                // The file shows delivered as soon as its own upload ends (transfer-chat::REQ-018/AC-01); its send, and
                // with it the activity, ends right after
                try await until("the activity ended") { !activity.isRunning }
            } }
        }

        // ios-client::REQ-004/AC-05: removing the device ends the taking of its items as a transfer
        @Test func removingADeviceWhileItsItemIsTakenEndsTheTransfer() async throws {
            let library = FakeLibrary(["a": .init(name: "IMG_0019.MOV", inCloud: true, held: true)])
            let activity = FakeActivity()
            try await withStorage { storage in try await withApp(storage: storage, library: library, activity: activity) { model, _, peer in
                try await model.sendPicked([pick("a")], to: peer)
                try await until("the download") { library.isWaiting("a") }
                #expect(UIApplication.shared.isIdleTimerDisabled)
                model.removeDevice(try #require(model.device(peer)))
                try await until("the download stopped") { library.cancelled == ["a"] }
                try await until("no transfer") { !UIApplication.shared.isIdleTimerDisabled && !activity.isRunning }
            } }
        }

        // The app closed while an item was taken (ios-client, Failure Modes and Boundaries)
        @Test func anItemTakenWhenTheAppClosedHasFailedAtTheNextStartAndCanBeSentAgain() async throws {
            try await withStorage { storage in
                var stored = Message(direction: .sent, peer: "previous-run-peer", content: .file(name: "IMG_0015.MOV", size: 0, path: nil), status: .transferring)
                stored.libraryItem = "a"
                storage.save(messages: [stored])

                let model = AppModel(usesMulticast: false, storage: storage, library: FakeLibrary([:]))
                let message = try #require(model.conversation("previous-run-peer").last)
                #expect(message.status == .failed(.interrupted))
                #expect(message.libraryItem == "a")
                #expect(model.canResend(message))
            }
        }
    }
}

/// Why an item could not be taken (ios-client::REQ-002/AC-13)
struct TakingFailureTests {
    @Test func saysICloudOnlyWhenTheLibraryStatedTheDownloadFailed() {
        #expect(SendFailure.ofTaking(SendFailure.iCloudDownload) == .iCloudDownload)
        #expect(SendFailure.ofTaking(SendFailure.unreadable) == .unreadable)
        #expect(SendFailure.ofTaking(CocoaError(.fileReadUnknown)) == .unreadable)
        #expect(SendFailure.ofTaking(CancellationError()) == .unreadable)
    }
}

/// The fields and values taking items from the library adds to messages.json (ios-client, Implementation Decisions)
struct LibraryItemStorageTests {
    @Test func theLibraryItemAndItsFailuresReadBackAsWritten() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let written = #"""
        [{"content":{"file":{"name":"IMG_0016.MOV","size":0}},"peer":"AAAA","date":819268058.1,"status":{"failed":{"_0":"iCloudDownload"}},"id":"AB7C0207-0D7D-4011-8DA8-F1DE42B1F84F","direction":"sent","libraryItem":"X/L0/001"},
         {"content":{"file":{"name":"IMG_0017.jpeg","size":0}},"peer":"AAAA","date":819268059.1,"status":{"failed":{"_0":"unreadable"}},"id":"2F77FBBA-DD95-46DC-AB0A-4058167B52C0","direction":"sent","libraryItem":"Y/L0/001"}]
        """#
        try Data(written.utf8).write(to: folder.appendingPathComponent("messages.json"))
        let messages = Storage(folder: folder).loadMessages()
        #expect(messages.map(\.status) == [.failed(.iCloudDownload), .failed(.unreadable)])
        #expect(messages.map(\.libraryItem) == ["X/L0/001", "Y/L0/001"])

        Storage(folder: folder).save(messages: messages)
        #expect(Storage(folder: folder).loadMessages() == messages)
    }
}
