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

    // ios-client::REQ-006/AC-05: the first start of this version on a full disk
    @MainActor @Test func whatFindsNoRoomToBeTakenOverIsShownAndTakenOverOnceThereIs() async throws {
        try await withStorage { storage in
            let old = storage.folder.appendingPathComponent("messages.json")
            try JSONEncoder().encode([text("kept"), file("f", .waiting)]).write(to: old)
            let disk = TestDisk(under: storage)
            disk.isFull = true
            let model = AppModel(usesMulticast: false, storage: storage)
            let shown = { model.conversation("p").map(\.status) }
            #expect(shown() == [.done, .receiveFailed(.interrupted)])
            #expect(!model.hasRoom)
            #expect(!model.textReceived("no room", from: peer))
            #expect(shown().count == 2)
            #expect(FileManager.default.fileExists(atPath: old.path))

            disk.isFull = false
            #expect(model.textReceived("room", from: peer))
            #expect(shown() == [.done, .receiveFailed(.interrupted), .done])
            #expect(storage.loadMessages(of: "p") == model.conversation("p"))
            #expect(!FileManager.default.fileExists(atPath: old.path))
        }
    }

    // ios-client::REQ-006/AC-05: nothing is taken while a start could not open the messages, and they show once it can
    @MainActor @Test func messagesThatCannotBeOpenedShowOnceTheyCan() async throws {
        try await withStorage { storage in
            storage.save(messages: [text("early"), file("f", .transferring, .sent)])
            let database = storage.folder.appendingPathComponent("messages.sqlite"), away = storage.folder.appendingPathComponent("away")
            try FileManager.default.moveItem(at: database, to: away)
            try FileManager.default.createDirectory(at: database, withIntermediateDirectories: true)
            let model = AppModel(usesMulticast: false, storage: storage)
            model.sendText("mine", to: "p")
            #expect(!model.hasRoom)
            #expect(model.conversation("p").map(\.content) == [.text("mine")])
            try FileManager.default.removeItem(at: database)
            try FileManager.default.moveItem(at: away, to: database)
            #expect(model.hasRoom)
            let shown = model.conversation("p")
            #expect(shown.compactMap(\.text) == ["early", "mine"])
            // The one of the run before ended with it, and the one of this run did not
            #expect(shown.map(\.isUnfinished) == [false, false, true])
        }
    }

    // What an earlier version kept goes only once all of it would outlive the phone losing power
    @Test func whatIsTakenOverIsOnTheDiskItself() async throws {
        try await withStorage { storage in
            let old = storage.folder.appendingPathComponent("messages.json")
            try JSONEncoder().encode((0..<2000).map { text("\($0)") }).write(to: old)
            let disk = TestDisk(under: storage)
            let store = storage.openMessages()
            #expect(!FileManager.default.fileExists(atPath: old.path))
            #expect(disk.unsynced.isEmpty)
            // Later ones do not wait for it
            store.save(text("late"))
            #expect(store.commit())
            #expect(disk.unsynced == ["messages.sqlite-wal"])
        }
    }

    @Test func anOldFileThatCannotBeReadIsSetAside() async throws {
        try await withStorage { storage in
            let whole = try JSONEncoder().encode([text("a"), text("b")])
            try whole.dropLast(9).write(to: storage.folder.appendingPathComponent("messages.json"))
            let receipt = KeptReceipt(sessionId: "s", fileId: "f", token: "t", size: 1)
            try JSONEncoder().encode([receipt]).write(to: storage.folder.appendingPathComponent("receipts.json"))
            #expect(storage.openMessages().receipts == [receipt])
            #expect(try Data(contentsOf: storage.folder.appendingPathComponent("messages.json.damaged")) == whole.dropLast(9))
            let names = try FileManager.default.contentsOfDirectory(atPath: storage.folder.path)
            #expect(Set(names).isDisjoint(with: ["messages.json", "receipts.json", "receipts.json.damaged"]))
        }
    }

    // MARK: Damage

    @Test func aFileThatIsNoDatabaseStaysAndANewOneIsBegun() async throws {
        try await withStorage { storage in
            let database = storage.folder.appendingPathComponent("messages.sqlite")
            let damaged = Data(repeating: 7, count: 10_000)
            try damaged.write(to: database)
            storage.save(messages: [text("new")])
            #expect(storage.loadMessages(of: "p").map(\.content) == [.text("new")])
            #expect(try Data(contentsOf: database) == damaged)
        }
    }

    @Test func theDamagedDatabaseBeforeStaysAndEarlierOnesGo() async throws {
        try await withStorage { storage in
            let names = { try FileManager.default.contentsOfDirectory(atPath: storage.folder.path).filter { !$0.contains("-shm") && !$0.contains("-wal") }.sorted() }
            storage.save(messages: [text("early")])
            let early = try Data(contentsOf: storage.folder.appendingPathComponent("messages.sqlite"))
            for number in 2...11 {
                try Data(repeating: 7, count: 10_000)
                    .write(to: storage.folder.appendingPathComponent(number == 2 ? "messages.sqlite" : "messages-\(number - 1).sqlite"))
                // Of a repair that the app was closed over
                try early.write(to: storage.folder.appendingPathComponent("messages.new"))
                storage.save(messages: [text("\(number)")])
                #expect(storage.loadMessages(of: "p").compactMap(\.text) == ["\(number)"])
                #expect(try names() == [number == 2 ? "messages.sqlite" : "messages-\(number - 1).sqlite", "messages-\(number).sqlite"].sorted())
            }
        }
    }

    /// The pages of the database by what is in them: the first page of each table and index, and the others
    private func pages(of file: URL) throws -> (roots: Set<Int>, count: Int) {
        let database = try Database(file.path, readOnly: true)
        let roots = try database.rows("SELECT rootpage FROM sqlite_schema WHERE rootpage > 0") { $0.integer(0).map(Int.init) }
        return (Set(roots), Int(try #require(database.first("PRAGMA page_count") { $0.integer(0) })))
    }

    private func damage(_ page: Int, of file: URL) throws {
        let handle = try FileHandle(forWritingTo: file)
        try handle.seek(toOffset: UInt64(page - 1) * 4096)
        try handle.write(contentsOf: Data(repeating: 0xff, count: 4096))
        try handle.close()
    }

    // Wherever the damage is, the app goes on, with all that can still be read in its place
    @MainActor @Test func aDamagedDatabaseIsRepairedWithWhatCanBeRead() async throws {
        try await withStorage { storage in
            let file = storage.folder.appendingPathComponent("messages.sqlite")
            let messages = (0..<2000).map { text(String(repeating: "\($0) ", count: $0 % 50 == 0 ? 2000 : 20), at: Double($0)) }
            let receipt = KeptReceipt(sessionId: "s", fileId: "f", token: "t", size: 1, endedAt: Date())
            storage.save(messages: messages, receipts: [receipt])
            let (roots, count) = try pages(of: file)
            var (repairs, worst) = (0, 0)
            for page in Set(stride(from: 2, through: count, by: 13)).union(roots).sorted() {
                try await withStorage { storage in
                    let copy = storage.folder.appendingPathComponent("messages.sqlite")
                    try FileManager.default.copyItem(at: file, to: copy)
                    try damage(page, of: copy)
                    let model = AppModel(usesMulticast: false, storage: storage)
                    // The user looks at the conversation, and a text comes
                    _ = model.conversation("p")
                    #expect(model.textReceived("late", from: peer), "page \(page)")
                    let shown = model.conversation("p"), ids = Set(shown.map(\.id)), left = messages.filter { ids.contains($0.id) }
                    #expect(shown.last?.text == "late", "page \(page)")
                    let isInOrder = shown.dropLast().map(\.id) == left.map(\.id)
                    #expect(isInOrder, "page \(page)")
                    // SQLite does not notice damage in the middle of a long text
                    #expect(zip(shown, left).count { $0 != $1 } <= 1, "page \(page)")
                    if FileManager.default.fileExists(atPath: storage.folder.path + "/messages-2.sqlite") { repairs += 1 }
                    if !roots.contains(page) {
                        worst = max(worst, messages.count + 1 - shown.count)
                        #expect(storage.openMessages().receipts == [receipt], "page \(page)")
                    }
                    let isOnDisk = storage.loadMessages(of: "p") == shown
                    #expect(isOnDisk, "page \(page)")
                }
            }
            #expect(repairs > 10)
            // What is on one page
            #expect(worst < 60)
        }
    }

    /// The page of the messages that holds a text
    private func page(holding text: String, of file: URL) throws -> Int { try page(holding: text, in: Data(contentsOf: file)) }

    private func page(holding text: String, in database: Data) throws -> Int {
        try #require(database.range(of: Data(text.utf8))).lowerBound / 4096 + 1
    }

    @Test func whatIsBetweenDamagedPlacesIsKept() async throws {
        try await withStorage { storage in
            let file = storage.folder.appendingPathComponent("messages.sqlite")
            let messages = (0..<600).map { text("m\($0) " + String(repeating: "x", count: 600)) }
            storage.save(messages: messages)
            let pages = try messages.indices.map { try page(holding: "m\($0) ", of: file) }
            // Many in a row but for one, and some alone
            let damaged = Set(pages[100..<250]).subtracting([pages[170]]).union([pages[0], pages[300], pages[400], pages[599]])
            for page in damaged { try damage(page, of: file) }
            let store = storage.openMessages()
            _ = store.messages(of: "p")
            #expect(store.commit())
            let isAll = store.messages(of: "p") == messages.indices.filter { !damaged.contains(pages[$0]) }.map { messages[$0] }
            #expect(isAll)
        }
    }

    // As after a very long conversation between them was removed
    @Test func whatFollowsADamagedPageFarBehindIsKept() async throws {
        try await withStorage { storage in
            let file = storage.folder.appendingPathComponent("messages.sqlite")
            let messages = (0..<600).map { text("m\($0) " + String(repeating: "x", count: 600)) }
            storage.save(messages: Array(messages[..<302]))
            try Database(file.path).run("UPDATE sqlite_sequence SET seq = 400000")
            storage.save(messages: Array(messages[302...]))
            let pages = try messages.indices.map { try page(holding: "m\($0) ", of: file) }
            try #require(pages[301] == pages[302])
            try damage(pages[302], of: file)
            let store = storage.openMessages()
            _ = store.messages(of: "p")
            #expect(store.commit())
            let isAll = store.messages(of: "p") == messages.indices.filter { pages[$0] != pages[302] }.map { messages[$0] }
            #expect(isAll)
        }
    }

    // A write that never reached the disk leaves a page as it was before, with messages that come later or have gone since
    @Test func aPageThatIsAnOlderOneIsRepairedToo() async throws {
        try await withStorage { storage in
            let file = storage.folder.appendingPathComponent("messages.sqlite")
            func saved(_ range: Range<Int>, _ letter: String, _ peer: (Int) -> String) -> [Message] {
                range.map { text("m\($0) " + String(repeating: letter, count: $0 % 7 == 0 ? 9000 : 300), from: peer($0), at: Double($0)) }
            }
            let early = saved(0..<600, "o") { $0 % 3 == 0 ? "p" : "gone" }, late = saved(600..<1200, "n") { _ in "p" }
            storage.save(messages: early)
            let before = try Data(contentsOf: file)
            do {
                let store = storage.openMessages()
                store.removeAll(of: "gone")
                while store.commit(), store.giveBackSpace() {}
            }
            storage.save(messages: late)
            let after = try Data(contentsOf: file), whole = early.filter { $0.peer == "p" } + late
            let numbers = Array(stride(from: 0, to: 600, by: 3)) + Array(600..<1200), pages = try numbers.map { try page(holding: "m\($0) ", in: after) }
            // The page of the messages that come after those of a page
            let following = Dictionary(zip(pages, pages.dropFirst()).filter { $0 != $1 }) { $1 }
            let changed = (1..<min(before.count, after.count) / 4096).filter { before[$0 * 4096..<($0 + 1) * 4096] != after[$0 * 4096..<($0 + 1) * 4096] }
                .map { $0 + 1 }
            // With messages before and after
            let older = changed.filter { before[($0 - 1) * 4096] == 13 && following[$0] != nil }
            #expect(older.count > 10)
            var (repairs, worst) = (0, 0)
            for (page, damaged) in stride(from: 0, to: changed.count, by: 3).map({ (changed[$0], nil) }) + older.map({ ($0, following[$0]) }) {
                try await withStorage { storage in
                    let place = (page - 1) * 4096..<page * 4096, copy = storage.folder.appendingPathComponent("messages.sqlite")
                    var data = after
                    data.replaceSubrange(place, with: before[place])
                    try data.write(to: copy)
                    if let damaged { try damage(damaged, of: copy) }
                    let store = storage.openMessages()
                    ["p", "gone"].forEach { _ = store.messages(of: $0) }
                    #expect(store.commit(), "\(page)")
                    let kept = store.messages(of: "p"), ids = Set(kept.map(\.id)), isInOrder = kept.map(\.id) == whole.map(\.id).filter(ids.contains)
                    #expect(isInOrder, "\(page)")
                    if FileManager.default.fileExists(atPath: storage.folder.path + "/messages-2.sqlite") {
                        repairs += 1
                        worst = max(worst, whole.count - kept.count)
                    }
                }
            }
            #expect(repairs > 10)
            // What is on two pages
            #expect(worst < 60)
        }
    }

    @MainActor @Test func theConversationOnScreenShowsWhatWasRepaired() async throws {
        try await withStorage { storage in
            storage.save(messages: (0..<500).map { text("\($0)") })
            try damageIndex("messages_of_peer", in: storage)
            let model = AppModel(usesMulticast: false, storage: storage)
            model.openPeer = "p"
            #expect(model.conversation("p").isEmpty)
            // By itself
            try await until("the repair") { model.conversation("p").count == 500 }
        }
    }

    /// Without its index, messages are not found though they are there
    private func damageIndex(_ name: String, in storage: Storage) throws {
        let file = storage.folder.appendingPathComponent("messages.sqlite")
        let page = try Database(file.path, readOnly: true).first("SELECT rootpage FROM sqlite_schema WHERE name = '\(name)'") { $0.integer(0) }
        try damage(Int(try #require(page)), of: file)
    }

    @MainActor @Test func aDatabaseIsRepairedOnceThereIsRoom() async throws {
        try await withStorage { storage in
            storage.save(messages: (0..<2000).map { text("\($0)") })
            try damageIndex("messages_of_peer", in: storage)
            let disk = TestDisk(under: storage)
            disk.isFull = true
            let model = AppModel(usesMulticast: false, storage: storage)
            #expect(model.conversation("p").isEmpty)
            #expect(!model.hasRoom)
            model.sendText("mine", to: "p")
            #expect(model.conversation("p").compactMap(\.text) == ["mine"])
            #expect(!model.textReceived("no room", from: peer))
            disk.isFull = false
            #expect(model.textReceived("late", from: peer))
            let shown = model.conversation("p").compactMap(\.text), isWhole = shown == (0..<2000).map(String.init) + ["mine", "late"]
            #expect(isWhole, "\(shown.count)")
            // Of this run, though the damaged one could not take it in
            #expect(model.conversation("p").filter(\.isUnfinished).compactMap(\.text) == ["mine"])
            let isOnDisk = storage.loadMessages(of: "p").compactMap(\.text) == shown
            #expect(isOnDisk)
        }
    }

    // Whether a text of the user's went out is known though it cannot be kept yet
    @MainActor @Test func howASendEndsIsKeptOnceTheDatabaseIsRepaired() async throws {
        try await withStorage { storage in
            storage.save(messages: (0..<2000).map { text("\($0)") })
            try damageIndex("messages_of_peer", in: storage)
            let disk = TestDisk(under: storage)
            disk.isFull = true
            let model = AppModel(usesMulticast: false, storage: storage)
            ["mine", "removed"].forEach { model.sendText($0, to: "p") }
            model.remove(try #require(model.conversation("p").last))
            // There is no such device
            try await until("the end") { model.conversation("p").map(\.status) == [.failed(.offline)] }
            disk.isFull = false
            #expect(model.hasRoom)
            let mine = model.conversation("p").filter { $0.direction == .sent }
            #expect(mine.map(\.status) == [.failed(.offline)])
            #expect(mine.compactMap(\.text) == ["mine"])
            #expect(storage.loadMessages(of: "p").last == mine[0])
        }
    }

    @MainActor @Test func whatIsUnderWayOutlivesDamageToItsPage() async throws {
        try await withStorage { storage in
            let model = AppModel(usesMulticast: false, storage: storage), file = storage.folder.appendingPathComponent("messages.sqlite")
            for index in 0..<300 { #expect(model.textReceived("\(index)", from: peer)) }
            model.sendText("under way", to: "p")
            do {
                let other = try Database(file.path)
                try other.run("PRAGMA wal_checkpoint(TRUNCATE)")
                try damage(page(holding: "under way", of: file), of: file)
                // The app's own pages are read again once another connection wrote
                try other.run("DELETE FROM receipts")
                try other.run("INSERT INTO receipts VALUES ('x', 'y', 'z', 1, 1)")
            }
            #expect(model.textReceived("late", from: peer))
            #expect(FileManager.default.fileExists(atPath: storage.folder.path + "/messages-2.sqlite"))
            #expect(model.conversation("p").filter(\.isUnfinished).compactMap(\.text) == ["under way"])
            // There is no such device
            try await until("the end") { storage.loadMessages(of: "p").contains { $0.text == "under way" && $0.status == .failed(.offline) } }
        }
    }

    // Only the Files tab reads who sent a file, over a connection of its own
    @MainActor @Test func damageThatTheFilesTabMeetsIsRepaired() async throws {
        try await withStorage { storage in
            let name = "\(UUID().uuidString).pdf", url = AppFolders.received.appendingPathComponent(name)
            try Data("pdf".utf8).write(to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            var arrived = file(name, .done)
            arrived.content = .file(name: name, size: 3, path: name)
            storage.save(messages: [arrived])
            try damageIndex("messages_arrived", in: storage)
            let model = AppModel(usesMulticast: false, storage: storage), before = model.arrivals
            #expect(await model.receivedFiles(from: "p").isEmpty)
            try await until("the repair") { model.arrivals > before }
            #expect(await model.receivedFiles(from: "p").map(\.name) == [name])
        }
    }

    // Kept bytes are cleaned up by what the messages name, which cannot be told from a damaged database
    @Test func whichBytesAreKeptIsNotKnownWhenTheyCannotBeRead() async throws {
        try await withStorage { storage in
            var stopped = file("f", .receiveFailed(.interrupted))
            stopped.partialPath = "part"
            storage.save(messages: [stopped])
            #expect(storage.openMessages().partialPaths == ["part"])
            let store = storage.openMessages(), database = storage.folder.appendingPathComponent("messages.sqlite")
            // While the app runs, whose own pages are read again once another connection wrote
            try damageIndex("messages_partial", in: storage)
            try Database(database.path).run("DELETE FROM receipts")
            #expect(store.partialPaths == nil)
            #expect(store.commit())
            #expect(store.partialPaths == ["part"])
            // Not a file that opens
            try FileManager.default.createDirectory(at: storage.folder.appendingPathComponent("messages-3.sqlite"), withIntermediateDirectories: true)
            #expect(storage.openMessages().partialPaths == nil)
        }
    }

    // MARK: A full disk

    // ios-client::REQ-006/AC-05
    @Test func whatFindsNoRoomGoesWithALaterCommit() async throws {
        try await withStorage { storage in
            let disk = TestDisk(under: storage)
            let store = storage.openMessages(), early = text("early")
            #expect(store.save(early) == 1)
            #expect(store.commit())
            disk.isFull = true
            let late = [text("before"), text(String(repeating: "no room", count: 10_000))]
            #expect(store.save(late[0]) == 2)
            #expect(store.save(late[1]) == 3)
            for _ in 0..<2 { #expect(!store.commit()) }
            #expect(store.messages(of: "p") == [early] + late)
            #expect(storage.loadMessages(of: "p") == [early])
            disk.isFull = false
            #expect(store.commit())
            #expect(store.places(of: "p") == [1, 2, 3])
            #expect(storage.loadMessages(of: "p") == [early] + late)
        }
    }

    // SQLite takes back all that was not committed when it fails to read
    @MainActor @Test func aFailedReadLosesNothing() async throws {
        try await withStorage { storage in
            storage.save(messages: (0..<3000).map { text("\($0) " + String(repeating: "x", count: 2000)) })
            let disk = TestDisk(under: storage)
            do {
                let model = AppModel(usesMulticast: false, storage: storage)
                disk.failsToRead = true
                #expect(model.textReceived("late", from: peer))
                #expect(!disk.failsToRead)
                let isInOrder = model.conversation(with: "p").places == Array(1...3001)
                #expect(isInOrder)
                #expect(model.conversation("p").last?.text == "late")
            }
            let store = storage.openMessages(), late = [text("a"), text("b")]
            store.save(late[0])
            disk.failsToRead = true
            #expect(store.message(at: 1500) == nil)
            #expect(!disk.failsToRead)
            store.save(late[1])
            #expect(store.commit())
            #expect(store.messages(of: "p").suffix(2) == late)
            #expect(storage.loadMessages(of: "p").suffix(2) == late)
        }
    }

    @MainActor @Test(arguments: [SQLITE_FULL, SQLITE_CANTOPEN, SQLITE_IOERR | 19 << 8])
    func whatIsThereShowsAtAStartOnAFullDisk(_ code: Int32) async throws {
        try await withStorage { storage in
            storage.save(messages: (0..<1000).map { text("\($0)") })
            let disk = TestDisk(under: storage)
            (disk.isFull, disk.noRoomToShare) = (true, code)
            let model = AppModel(usesMulticast: false, storage: storage)
            #expect(model.conversation("p").count == 1000)
            #expect(!model.textReceived("no room", from: peer))
            #expect(model.conversation("p").count == 1000)
            disk.isFull = false
            #expect(model.textReceived("room", from: peer))
            #expect(storage.loadMessages(of: "p").count == 1001)
        }
    }

    private var peer: DeviceInfo { DeviceInfo(alias: "A", fingerprint: "p", port: 1, protocol: "https") }

    // ios-client::REQ-006/AC-05: a text that is not kept is not shown either, and its sender learns that it failed. The
    // user is not asked about files whose messages cannot be kept.
    @MainActor @Test func whatFindsNoRoomIsNotTaken() async throws {
        try await withStorage { storage in
            let disk = TestDisk(under: storage)
            let model = AppModel(usesMulticast: false, storage: storage), files = ["f": FileMeta(id: "f", fileName: "a", size: 1, fileType: "x")]
            #expect(model.hasRoom)
            #expect(model.textReceived("first", from: peer))
            // On disk by then
            #expect(storage.loadMessages(of: "p").compactMap(\.text) == ["first"])
            disk.isFull = true
            #expect(await model.shouldAccept(files, from: peer, session: "s", asks: true) == .noRoom)
            #expect(model.incoming == nil)
            #expect(!model.textReceived("no room", from: peer))
            #expect(!model.hasRoom)
            #expect(model.conversation("p").count == 1)
            disk.isFull = false
            #expect(model.hasRoom)
            let asked = Task { await model.shouldAccept(files, from: peer, session: "s", asks: true) }
            try await until("the ask") { model.incoming != nil }
            #expect(storage.loadMessages(of: "p").map(\.status) == [.done, .awaitingAnswer])
            model.answerIncoming(accept: false)
            #expect(await asked.value == .declined)
        }
    }

    // A full disk has no room for the file that connections share, so that only the app's own connection reads
    @MainActor @Test func theFilesTabKnowsWhoSentAFileOnAFullDisk() async throws {
        try await withStorage { storage in
            let name = "\(UUID().uuidString).pdf", url = AppFolders.received.appendingPathComponent(name)
            try Data("pdf".utf8).write(to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            var arrived = file(name, .done, from: "first")
            arrived.content = .file(name: name, size: 3, path: name)
            storage.save(messages: [arrived])
            let disk = TestDisk(under: storage)
            do {
                disk.isFull = true
                let store = storage.openMessages()
                #expect(store.snapshot() == nil)
                // Shared again once something found room
                disk.isFull = false
                store.save(text("late"))
                #expect(store.commit())
                #expect(try #require(store.snapshot()?.open()).arrival(named: name)?.peer == "first")
            }
            disk.isFull = true
            let model = AppModel(usesMulticast: false, storage: storage)
            #expect(await model.receivedFiles(from: "first").map(\.name) == [name])
        }
    }

    // MARK: The app closing

    // ios-client::REQ-006/AC-06, transfer-chat::REQ-012/AC-08: the sender is told that a file arrived once both the message and the receipt say so
    @MainActor @Test func aFileThatArrivedIsOnDiskAsArrivedTogetherWithItsReceipt() async throws {
        try await withStorage { storage in
            let model = AppModel(usesMulticast: false, storage: storage)
            let autoAccept = model.autoAccept
            defer { model.autoAccept = autoAccept }
            model.autoAccept = true
            let files = ["f": FileMeta(id: "f", fileName: "a.bin", size: 1, fileType: "x")]
            #expect(await model.shouldAccept(files, from: peer, session: "s", asks: false) == .accepted)
            let receipt = KeptReceipt(sessionId: "s", fileId: "f", token: "t", size: 1)
            model.receiptsChanged([receipt], gone: [])
            #expect(storage.openMessages().receipts.isEmpty)
            model.fileReceived(session: "s", fileId: "f", at: AppFolders.received.appendingPathComponent("a.bin"))
            #expect(storage.openMessages().receipts == [receipt])
            #expect(storage.loadMessages(of: "p").map(\.status) == [.done])
        }
    }

    @MainActor @Test func aTextIsOnDiskBeforeItIsSent() async throws {
        try await withStorage { storage in
            let model = AppModel(usesMulticast: false, storage: storage)
            model.sendText("mine", to: "p")
            #expect(storage.loadMessages(of: "p").compactMap(\.text) == ["mine"])
        }
    }

    // MARK: Space

    @Test func aRemovedConversationGivesItsSpaceBackAPartAtATime() async throws {
        try await withStorage { storage in
            let store = storage.openMessages()
            for index in 0..<1000 { store.save(text(String(repeating: "x", count: 10_000), from: index == 0 ? "stays" : "goes")) }
            store.commit()
            store.removeAll(of: "goes")
            var parts = 1
            while store.giveBackSpace() { parts += 1 }
            #expect(parts > 2)
            let database = try Database(storage.folder.appendingPathComponent("messages.sqlite").path)
            try database.run("PRAGMA wal_checkpoint(TRUNCATE)")
            let size = try FileManager.default.attributesOfItem(atPath: storage.folder.appendingPathComponent("messages.sqlite").path)[.size] as? Int
            #expect(try #require(size) < 200_000)
            #expect(store.messages(of: "stays").count == 1)
        }
    }

    // ios-client::REQ-006/AC-05
    @Test func aConversationCanBeRemovedOnAFullDisk() async throws {
        try await withStorage { storage in
            let disk = TestDisk(under: storage), store = storage.openMessages(), stays = text("stays", from: "q")
            for _ in 0..<1000 { store.save(text(String(repeating: "x", count: 10_000))) }
            store.save(stays)
            store.commit()
            disk.isFull = true
            store.removeAll(of: "p")
            #expect(store.places(of: "p").isEmpty)
            #expect(!store.commit())
            disk.isFull = false
            #expect(store.commit())
            #expect(storage.loadMessages(of: "p", "q") == [stays])
        }
    }

    @Test func aFileReceivedJustNowIsFoundByItsName() async throws {
        try await withStorage { storage in
            let store = storage.openMessages()
            var arrived = file("a.pdf", .done, from: "first")
            arrived.content = .file(name: "a.pdf", size: 3, path: "a.pdf")
            store.save(arrived)
            store.commit()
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

    // A later version can have kept a message in a way that this one does not know
    @Test func aConversationThatEndsWithAMessageThatCannotBeReadIsNoEmptyOne() async throws {
        try await withStorage { storage in
            storage.save(messages: [text("known"), text("later"), text("later", from: "q")])
            let database = try Database(storage.folder.appendingPathComponent("messages.sqlite").path)
            try database.run("UPDATE messages SET status = 'later' WHERE text = 'later'")
            var devices = ["p", "q", "r"].map { Device(fingerprint: $0, name: $0, address: "", port: 1) }
            // The one without any is heard from last
            for index in devices.indices { devices[index].lastSeen = Date(timeIntervalSinceReferenceDate: Double(index)) }
            let list = MessageList(storage.openMessages(), devices)
            #expect(list.ends["p"]?.last?.content == .text("known"))
            #expect(devices.map { list.ends[$0.fingerprint]?.isEmpty } == [false, false, true])
            #expect(Device.droppable(among: devices, list).map(\.name) == ["r", "p", "q"])
        }
    }

    /// How many messages there are in a value and all it is made of, but for the store
    private func messages(in value: Any) -> Int {
        if value is Message { return 1 }
        if value is MessageStore { return 0 }
        return Mirror(reflecting: value).children.reduce(0) { $0 + messages(in: $1.value) }
    }

    // ios-client::REQ-006/AC-04
    @Test func onlyWhatIsLookedAtAllTheTimeIsInMemory() {
        let store = MessageStore.inMemory()
        for index in 0..<3000 { store.save(text("\(index)")) }
        var list = MessageList(store, [device()])
        list.show("p")
        for index in 0..<3000 { list.append(text("\(index)", from: index % 2 == 0 ? "p" : "q")) }
        list.append(file("f", .transferring))
        #expect(shown(list).count == 4501)
        // The last of each conversation, and what goes on
        #expect(messages(in: list) == 3)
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
