import Foundation
import SQLite3
import Testing
@testable import Transfer

private func text(_ text: String, from peer: String = "p", _ direction: Message.Direction = .received, at seconds: TimeInterval = 0) -> Message {
    Message(direction: direction, peer: peer, content: .text(text), status: .done, date: Date(timeIntervalSinceReferenceDate: seconds))
}

private func file(_ name: String, _ status: Message.Status, from peer: String = "p", _ direction: Message.Direction = .received) -> Message {
    Message(direction: direction, peer: peer, content: .file(name: name, size: 9, path: nil), status: status)
}

/// What the app keeps across runs of messages and receipts (ios-client, Implementation Decisions)
struct MessageStoreTests {
    @Test func everythingOfAMessageReadsBackAsItWasSaved() async throws {
        try await withStorage { storage in
            let failures: [SendFailure] = [
                .offline, .timeout, .refused, .certificate, .busy, .rejected, .protocolMismatch, .pinRequired, .rateLimited, .peerError,
                .fileMissing, .localNetworkDenied, .noWiFi, .network, .interrupted, .cancelled, .iCloudDownload, .unreadable
            ]
            let problems: [Message.ReceiveProblem] = [.storage, .checksum, .interrupted, .cancelled]
            let statuses = [.transferring, .waiting, .awaitingAnswer, .done, .declined, .expired]
                + failures.map(Message.Status.failed) + problems.map(Message.Status.receiveFailed)
            var messages = statuses.map { file("a.bin", $0, .sent) }
            messages += [text(""), text("one\0two"), text("刚拍的，你看下 👨‍👩‍👧"), text(String(repeating: "长", count: 20_000), .sent)]
            var whole = Message(direction: .received, peer: "p", content: .file(name: "预算.xlsx", size: .max, path: "预算 2.xlsx"), status: .waiting)
            (whole.resumeKey, whole.sha256, whole.partialPath) = ("k", "abc", "part")
            (whole.stoppedAt, whole.libraryItem) = (Date(timeIntervalSinceReferenceDate: 1000.25), "X/L0/001")
            messages.append(whole)
            storage.save(messages: messages)
            #expect(storage.loadMessages(of: "p") == messages)

            // As it changes
            (whole.status, whole.partialPath, whole.stoppedAt) = (.done, nil, nil)
            whole.content = .file(name: "b.xlsx", size: 3, path: "b.xlsx")
            storage.save(messages: [whole])
            #expect(storage.loadMessages(of: "p") == messages.dropLast() + [whole])
        }
    }

    // An earlier version kept JSON files, and what it kept is there in its order. An entry that cannot be read is left out.
    @Test func whatAnEarlierVersionKeptIsTakenOverOnce() async throws {
        try await withStorage { storage in
            // Shaped as real files written by the app: from before resuming, and with what came later
            let messages = #"""
            [{"content":{"file":{"size":24361,"path":"IMG_1989.jpeg","name":"IMG_1989.jpeg"}},"peer":"A","date":818576787.1572978,"status":{"done":{}},"id":"D54BA459-1ACE-407F-9DD8-8598E43CF2B9","direction":"received"},
             {"content":{"file":{"name":"预算.xlsx","size":96000}},"direction":"sent","date":819176587.1572978,"peer":"B","status":{"failed":{"_0":"offline"}},"id":"08B3F09B-D6C7-4F48-962C-C81350F5A0FB"},
             {"content":{"text":{"_0":"later"}},"direction":"sent","date":1,"peer":"A","status":{"later":{}},"id":"18B3F09B-D6C7-4F48-962C-C81350F5A0FB"},
             {"status":{"done":{}},"direction":"received","date":819266087.1572978,"content":{"text":{"_0":"刚拍的，你看下"}},"id":"2F77FBBA-DD95-46DC-AB0A-4058167B52C0","peer":"A"},
             {"content":{"file":{"name":"IMG_0016.MOV","size":0}},"peer":"A","date":819266000,"status":{"failed":{"_0":"iCloudDownload"}},"id":"AB7C0207-0D7D-4011-8DA8-F1DE42B1F84F","direction":"sent","libraryItem":"X/L0/001","resumeKey":"k"},
             {"content":{"file":{"name":"a.bin","size":9}},"peer":"A","date":819268058.1,"status":{"waiting":{}},"id":"BB7C0207-0D7D-4011-8DA8-F1DE42B1F84F","direction":"received","resumeKey":"k","sha256":"abc","partialPath":"part","stoppedAt":1000}]
            """#
            let receipts = #"""
            [{"sessionId":"s1","fileId":"f1","token":"t1","size":10,"endedAt":1000},
             {"sessionId":"s2","fileId":"f2","token":"t2","size":20},
             {"sessionId":"s3","fileId":"f3","token":"t3"}]
            """#
            let files = ["messages.json", "receipts.json"].map(storage.folder.appendingPathComponent)
            for run in 0..<2 {
                // The second time as after a start that ended before the files went
                try Data(messages.utf8).write(to: files[0])
                try Data(receipts.utf8).write(to: files[1])
                let store = storage.openMessages()
                #expect(files.allSatisfy { !FileManager.default.fileExists(atPath: $0.path) })
                let kept = store.messages(of: "A")
                try #require(kept.count == 4, "run \(run)")
                #expect(kept.map(\.status) == [.done, .done, .failed(.iCloudDownload), .waiting])
                #expect(kept[0].content == .file(name: "IMG_1989.jpeg", size: 24361, path: "IMG_1989.jpeg"))
                #expect(kept[0].date == Date(timeIntervalSinceReferenceDate: 818576787.1572978))
                #expect(kept[1].content == .text("刚拍的，你看下"))
                #expect([kept[2].libraryItem, kept[2].resumeKey, kept[2].sha256] == ["X/L0/001", "k", nil])
                #expect([kept[3].resumeKey, kept[3].sha256, kept[3].partialPath] == ["k", "abc", "part"])
                #expect(kept[3].stoppedAt == Date(timeIntervalSinceReferenceDate: 1000))
                #expect(store.messages(of: "B").map(\.status) == [.failed(.offline)])
                #expect(store.receipts == [
                    KeptReceipt(sessionId: "s1", fileId: "f1", token: "t1", size: 10, endedAt: Date(timeIntervalSinceReferenceDate: 1000)),
                    KeptReceipt(sessionId: "s2", fileId: "f2", token: "t2", size: 20, endedAt: nil)
                ])
            }
        }
    }

    // Without a database, as on a full disk: what an earlier version kept is shown, and stays for the next start
    @Test func whatCannotBeTakenOverStays() async throws {
        try await withStorage { storage in
            let old = storage.folder.appendingPathComponent("messages.json")
            try JSONEncoder().encode([text("kept")]).write(to: old)
            let database = storage.folder.appendingPathComponent("messages.sqlite")
            try FileManager.default.createDirectory(at: database, withIntermediateDirectories: true)
            #expect(storage.loadMessages(of: "p").map(\.content) == [.text("kept")])
            #expect(FileManager.default.fileExists(atPath: old.path))

            // A database that takes the messages until the disk is full
            for url in [database, old] { try FileManager.default.removeItem(at: url) }
            _ = storage.openMessages()
            try JSONEncoder().encode((0..<2000).map { text("\($0)") }).write(to: old)
            let full = try Database(database.path)
            try full.run("CREATE TRIGGER full BEFORE INSERT ON messages WHEN NEW.text = '1500' BEGIN SELECT RAISE(ROLLBACK, 'full'); END")
            #expect(storage.loadMessages(of: "p").count == 2000)
            #expect(FileManager.default.fileExists(atPath: old.path))
            try full.run("DROP TRIGGER full")
            #expect(storage.loadMessages(of: "p").count == 2000)
            #expect(!FileManager.default.fileExists(atPath: old.path))
        }
    }

    @Test func aDamagedDatabaseIsSetAsideAndANewOneBegun() async throws {
        try await withStorage { storage in
            let database = storage.folder.appendingPathComponent("messages.sqlite")
            let damaged = Data(repeating: 7, count: 10_000)
            try damaged.write(to: database)
            storage.save(messages: [text("new")])
            #expect(storage.loadMessages(of: "p").map(\.content) == [.text("new")])
            #expect(try Data(contentsOf: storage.folder.appendingPathComponent("messages.sqlite.damaged")) == damaged)
        }
    }

    /// Lets a database take no message with this text, as a full disk takes nothing
    private func refuse(_ text: String?, in storage: Storage) throws {
        let other = try Database(storage.folder.appendingPathComponent("messages.sqlite").path)
        try other.run("DROP TRIGGER IF EXISTS full")
        if let text { try other.run("CREATE TRIGGER full BEFORE INSERT ON messages WHEN NEW.text = '\(text)' BEGIN SELECT RAISE(ROLLBACK, 'full'); END") }
    }

    // ios-client::REQ-006/AC-05
    @Test func whatFindsNoRoomGoesWithALaterCommit() async throws {
        try await withStorage { storage in
            let store = storage.openMessages(), early = text("early")
            #expect(store.save(early) == 1)
            #expect(store.commit())
            try refuse("no room", in: storage)
            let late = [text("before"), text("no room")]
            #expect(store.save(late[0]) == 2)
            #expect(store.save(late[1]) == nil)
            for _ in 0..<2 { #expect(!store.commit()) }
            #expect(storage.loadMessages(of: "p") == [early])
            try refuse(nil, in: storage)
            #expect(store.commit())
            #expect(store.places(of: "p") == [1, 2, 3])
            #expect(storage.loadMessages(of: "p") == [early] + late)
        }
    }

    // ios-client::REQ-006/AC-05: a text that is not kept is not shown either, and its sender learns that it failed
    @MainActor @Test func aTextThatFindsNoRoomIsNotTaken() async throws {
        try await withStorage { storage in
            let model = AppModel(usesMulticast: false, storage: storage)
            let peer = DeviceInfo(alias: "A", fingerprint: "p", port: 1, protocol: "https")
            #expect(model.hasRoom)
            #expect(model.textReceived("first", from: peer))
            // On disk by then
            #expect(storage.loadMessages(of: "p").map(\.content) == [.text("first")])
            try refuse("no room", in: storage)
            #expect(!model.textReceived("no room", from: peer))
            #expect(!model.hasRoom)
            #expect(model.conversation(with: "p").places.count == 1)
        }
    }

    @Test func aRemovedConversationGivesItsSpaceBack() async throws {
        try await withStorage { storage in
            let store = storage.openMessages()
            for index in 0..<500 { store.save(text(String(repeating: "x", count: 10_000), from: index == 0 ? "stays" : "goes")) }
            store.commit()
            store.removeAll(of: "goes")
            let database = try Database(storage.folder.appendingPathComponent("messages.sqlite").path)
            try database.run("PRAGMA wal_checkpoint(TRUNCATE)")
            let size = try FileManager.default.attributesOfItem(atPath: storage.folder.appendingPathComponent("messages.sqlite").path)[.size] as? Int
            #expect(try #require(size) < 200_000)
            #expect(store.messages(of: "stays").count == 1)
        }
    }

    @Test func aFileReceivedJustNowIsFoundByItsName() async throws {
        try await withStorage { storage in
            let store = storage.openMessages()
            var arrived = file("a.pdf", .done, from: "first")
            arrived.content = .file(name: "a.pdf", size: 3, path: "a.pdf")
            store.save(arrived)
            // Not committed by then
            let reader = try #require(store.snapshot()?.open())
            #expect(reader.arrival(named: "a.pdf")?.peer == "first")
            #expect(reader.arrival(named: "b.pdf") == nil)
        }
    }
}

/// What is in memory of the messages (ios-client::REQ-006/AC-04)
struct MessageListTests {
    private func device(readUntil: Date? = nil) -> Device {
        var device = Device(fingerprint: "p", name: "p", address: "", port: 1)
        device.readUntil = readUntil
        return device
    }

    /// What the conversation shows of each message: its text, and whether it is the last that arrived
    private func shown(_ list: MessageList) -> [String] {
        let conversation = list.conversation(with: "p")
        return conversation.places.compactMap { list.row($0, in: conversation) }.map { row in
            (row.message.text ?? "file") + (row.showsDelivered ? " delivered" : "")
        }
    }

    @Test(arguments: [true, false]) func aConversationShowsWhatHappensToIt(_ isOpen: Bool) {
        let store = MessageStore.inMemory()
        for message in [text("a"), text("other", from: "q"), text("b", .sent)] { store.save(message) }
        var list = MessageList(store, [device()])
        if isOpen { list.show("p") }
        #expect(shown(list) == ["a", "b delivered"])
        let sending = Message(direction: .sent, peer: "p", content: .text("c"), status: .transferring), last = text("d")
        [text("another", from: "q"), sending, last].forEach { list.append($0) }
        #expect(shown(list) == ["a", "b delivered", "c", "d"])
        list.update(sending.id) { $0.status = .done }
        #expect(shown(list) == ["a", "b", "c delivered", "d"])
        list.remove([sending.id])
        #expect(shown(list) == ["a", "b delivered", "d"])
        list.remove([last.id])
        // Never in the place of one that went
        let places = list.conversation(with: "p").places
        list.append(text("e"))
        #expect(list.conversation(with: "p").places.last! > places.last! + 3)
        #expect(shown(list) == ["a", "b delivered", "e"])
    }

    @Test func aRowKnowsTheMessageAboveIt() {
        let store = MessageStore.inMemory()
        for index in 0..<1000 { store.save(text("\(index)", index < 500 ? .received : .sent, at: Double(index / 100) * 1000)) }
        let list = MessageList(store, [device()]), conversation = list.conversation(with: "p")
        let rows = conversation.places.compactMap { list.row($0, in: conversation) }
        #expect(rows.indices.filter { rows[$0].showsTime } == Array(stride(from: 0, to: 1000, by: 100)))
        #expect(rows.indices.filter { rows[$0].changesSide } == [500])
        #expect(rows.indices.filter { rows[$0].showsDelivered } == [999])
    }

    @Test func theListOfChatsKnowsTheLastAndTheUnreadOfEachDevice() {
        let store = MessageStore.inMemory()
        for index in 1...3 { store.save(text("\(index)", at: Double(index))) }
        var list = MessageList(store, [device(readUntil: Date(timeIntervalSinceReferenceDate: 1))])
        #expect(list.ends["p"]?.unread == 2)
        #expect(list.ends["p"]?.last?.content == .text("3"))
        let long = text(String(repeating: "长", count: 60_000), at: 4), sent = text("mine", .sent, at: 5), late = file("f", .transferring)
        [long, sent, late].forEach { list.append($0) }
        #expect(list.ends["p"]?.unread == 4)
        #expect(list.inTransfer["p"] == late)
        list.update(late.id) { $0.status = .done }
        #expect(list.inTransfer.isEmpty)
        #expect(list.ends["p"]?.last?.status == .done)
        list.remove([late.id, sent.id])
        #expect(list.ends["p"]?.unread == 3)
        #expect(list.ends["p"]?.last?.id == long.id)
        // Of a long text no more than its beginning
        #expect(list.ends["p"]?.last?.content == .text(String(repeating: "长", count: 1000)))
        list.read("p", until: Date(timeIntervalSinceReferenceDate: 4))
        #expect(list.ends["p"]?.unread == 0)
    }

    @Test func aMessageOutOfMemoryIsFoundAndChanged() {
        let store = MessageStore.inMemory()
        let early = file("early", .failed(.network), .sent)
        store.save(early)
        for index in 0..<300 { store.save(text("\(index)")) }
        var list = MessageList(store, [device()])
        list.show("p")
        #expect(list[early.id] == early)
        #expect(list.update(early.id) { $0.partialPath = "part" }?.partialPath == "part")
        #expect(store[early.id]?.message.partialPath == "part")
        #expect(list.unfinished.isEmpty)
        list.update(early.id) { $0.status = .waiting }
        #expect(list.unfinished.map(\.id) == [early.id])
        list.remove([early.id])
        #expect(list[early.id] == nil)
        #expect(list.unfinished.isEmpty)
        #expect(list.update(early.id) { $0.status = .done } == nil)
    }

    @Test func aRemovedDeviceTakesItsConversationWithIt() {
        let store = MessageStore.inMemory()
        var list = MessageList(store, [device()])
        [text("a"), file("f", .waiting), text("b", from: "q")].forEach { list.append($0) }
        list.show("p")
        list.removeAll(of: "p")
        #expect(list.conversation(with: "p").places.isEmpty)
        #expect(list.unfinished.isEmpty)
        #expect(list.ends["p"] == nil)
        #expect(store.messages(of: "p").isEmpty)
        #expect(store.messages(of: "q").count == 1)
    }
}

private extension Message {
    var text: String? {
        if case .text(let text) = content { text } else { nil }
    }
}
