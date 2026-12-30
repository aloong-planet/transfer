import Foundation
import Testing
import UIKit
@testable import Transfer

private func message(
    _ peer: String, _ direction: Message.Direction = .received, _ content: Message.Content = .text("x"),
    _ status: Message.Status = .done, at seconds: TimeInterval
) -> Message {
    Message(direction: direction, peer: peer, content: content, status: status, date: Date(timeIntervalSince1970: seconds))
}

struct ChatListTests {
    private func device(_ id: String, online: Bool, readUntil: TimeInterval? = nil) -> Device {
        var device = Device(fingerprint: id, name: id, address: "", port: 1)
        device.isOnline = online
        device.readUntil = readUntil.map(Date.init(timeIntervalSince1970:))
        return device
    }

    private func chats(_ devices: [Device], _ messages: [Message]) -> [Chat] {
        var list = MessageList(.inMemory(), devices)
        for message in messages { list.append(message) }
        return Chat.list(devices: devices, list)
    }

    @Test func onlineFirstThenTheLatestThenByName() {
        let devices = [
            device("off-new", online: false), device("b-silent", online: true), device("on-old", online: true),
            device("a-silent", online: true), device("on-new", online: true)
        ]
        let messages = [message("on-old", at: 1), message("on-new", at: 2), message("off-new", at: 3)]
        #expect(chats(devices, messages).map(\.id) == ["on-new", "on-old", "a-silent", "b-silent", "off-new"])
    }

    @Test func aTransferUnderWayIsShownBeforeTheLastMessage() throws {
        let file = message("p", .sent, .file(name: "a", size: 1, path: nil), .transferring, at: 1), text = message("p", at: 2)
        let sending = message("p", .sent, .text("y"), .transferring, at: 0)
        let chat = try #require(chats([device("p", online: true)], [sending, file, text]).first)
        #expect(chat.shown == file)
        #expect(chat.lastDate == text.date)
        #expect(chats([device("p", online: true)], [sending, text]).first?.shown == text)
    }

    @Test func countsWhatWasReceivedSinceLastRead() {
        let messages = [message("p", at: 1), message("p", at: 5), message("p", .sent, at: 6), message("p", at: 7), message("q", at: 8)]
        #expect(chats([device("p", online: true, readUntil: 1)], messages).first?.unread == 2)
        #expect(chats([device("p", online: true)], messages).first?.unread == 3)
    }
}

struct ConversationRowTests {
    private let utc: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        return calendar
    }()

    private func rows(_ messages: [Message]) -> [ConversationRow] {
        messages.indices.map { index in
            ConversationRow(messages[index], after: index > 0 ? messages[index - 1] : nil, showsDelivered: false, calendar: utc)
        }
    }

    @Test func aTimeStandsAboveTheFirstAndAfterAPauseOrMidnight() {
        let day: TimeInterval = 86_400
        let messages = [0, 299, 599, day - 10, day + 10].map { message("p", at: $0) }
        #expect(rows(messages).map(\.showsTime) == [true, false, true, true, true])
    }

    @Test func knowsWhereTheOtherSidesTurnBegins() {
        let messages = [message("p", .sent, at: 1), message("p", .sent, at: 2), message("p", at: 3), message("p", at: 4)]
        #expect(rows(messages).map(\.changesSide) == [false, false, true, false])
    }
}

struct DayTextTests {
    @Test func namesTheDay() throws {
        let calendar = Calendar.current
        let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 17, hour: 12)))
        let earlier = try #require(calendar.date(from: DateComponents(year: 2026, month: 3, day: 5, hour: 9)))
        let lastYear = try #require(calendar.date(from: DateComponents(year: 2025, month: 12, day: 17, hour: 12)))
        #expect(DayText.short(now, now: now) == DayText.time(now))
        #expect(!DayText.day(earlier, now: now).contains("2026"))
        #expect(DayText.day(lastYear, now: now).contains("2025"))
    }

    @Test func callsTodayAndYesterdayByName() throws {
        let now = Date()
        let yesterday = try #require(Calendar.current.date(byAdding: .day, value: -1, to: now))
        let words = [DayText.day(now, now: now), DayText.day(yesterday, now: now), DayText.short(yesterday, now: now)]
        #expect(words.allSatisfy { $0.rangeOfCharacter(from: .decimalDigits) == nil })
        #expect(words[0] != words[1])
    }
}

struct ReceivedFileTests {
    private let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

    private func write(_ path: String, _ size: Int) throws {
        let url = folder.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(count: size).write(to: url)
    }

    private func record(_ name: String, _ peer: String, _ status: Message.Status = .done, size: Int64 = 3, at seconds: TimeInterval) -> Message {
        message(peer, .received, .file(name: name, size: size, path: name), status, at: seconds)
    }

    private func list(_ messages: [Message]) -> [ReceivedFile] {
        let store = MessageStore.inMemory()
        for message in messages { store.save(message) }
        return ReceivedFile.list(in: folder, arrival: store.arrival)
    }

    @Test func listsTheFolderNewestFirstWithWhoSentWhat() throws {
        for name in ["old.pdf", "new.pdf", "again.txt"] { try write(name, 3) }
        let messages = [
            record("again.txt", "first", at: 1), record("old.pdf", "p", at: 10), record("new.pdf", "q", at: 20),
            record("again.txt", "second", at: 30), record("gone.pdf", "p", at: 40)
        ]
        let files = list(messages)
        #expect(files.map(\.name) == ["again.txt", "new.pdf", "old.pdf"])
        #expect(files.map(\.peer) == ["second", "q", "p"])
        #expect(files.map(\.size) == [3, 3, 3])
    }

    @Test func keepsAFileWhoseSenderIsGoneAndOneTheUserMoved() throws {
        try write("orphan.zip", 5)
        try write("Work/moved.pdf", 5)
        let files = list([record("moved.pdf", "p", at: 1)])
        #expect(Set(files.map(\.name)) == ["orphan.zip", "moved.pdf"])
        #expect(files.allSatisfy { $0.peer == nil })
        #expect(files.allSatisfy { abs($0.date.timeIntervalSinceNow) < 60 })
    }

    @Test func leavesOutAFileStillBeingReceivedButNotAnEmptyOne() throws {
        for name in ["arriving.mov", "again.mov"] { try write(name, 0) }
        try write("empty.txt", 0)
        try write(".hidden", 4)
        let messages = [
            record("empty.txt", "p", size: 0, at: 1), record("arriving.mov", "p", .transferring, at: 2),
            // Received before, deleted, and now on its way again
            record("again.mov", "p", at: 3)
        ]
        #expect(list(messages).map(\.name) == ["empty.txt"])
    }

    @Test(arguments: [
        ("a.JPG", FileCategory.media), ("a.mov", .media), ("a.tiff", .media), ("a.svg", .media),
        ("a.pdf", .documents), ("a.xlsx", .documents), ("a.pptx", .documents), ("a.zip", .documents), ("a.dmg", .documents), ("a.json", .documents),
        ("a.m4a", .other), ("a.sketchy", .other), ("README", .other)
    ])
    func tellsKindsApart(_ name: String, _ category: FileCategory) {
        #expect(FileCategory(name) == category)
        let file = ReceivedFile(url: URL(filePath: "/\(name)"), size: 1, date: Date(), peer: nil)
        #expect(FileCategory.allCases.filter { $0.includes(file) } == [.all, category])
    }
}

struct DeviceLookTests {
    @Test func aNewDeviceGetsAColourNoOtherHas() {
        #expect(Hue.spare(among: []) == 0)
        #expect(Hue.spare(among: [0, 1, 3]) == 2)
        #expect(Hue.spare(among: [1, 2, 3, 4, 5]) == 0)
    }

    @Test func whenEveryColourIsTakenTheRarestIsGivenAgain() {
        let everyColourOnce = Array(Hue.allCases.indices)
        #expect(Hue.spare(among: everyColourOnce + [0, 1]) == 2)
        // A number beyond the colours counts as the colour it is shown in
        #expect(Hue.spare(among: everyColourOnce + [Hue.allCases.count]) == 1)
    }

    @Test func aDeviceSavedBeforeColoursIsReadAndKeepsItsColourOnceGiven() throws {
        let old = #"{"fingerprint":"AA","name":"Mac","address":"1.2.3.4","port":53317}"#
        var device = try JSONDecoder().decode(Device.self, from: Data(old.utf8))
        #expect(device.hue == nil)
        device.hue = 3
        #expect(try JSONDecoder().decode(Device.self, from: JSONEncoder().encode(device)).hue == 3)
    }

    @Test(arguments: [
        ("macOS", "desktop", Icon.apple), ("Windows", "desktop", .windows), ("Linux", "desktop", .linux), ("FreeBSD", "desktop", .desktopFilled),
        ("iPhone", "mobile", .phoneFilled), ("iPad", "mobile", .tabletFilled), ("Pixel 9", "mobile", .phoneFilled)
    ])
    func aComputerIsShownByItsSystemAPhoneByItsShape(_ model: String, _ type: String, _ icon: Icon) {
        var device = Device(fingerprint: "AA", name: "x", address: "", port: 1)
        (device.model, device.type) = (model, type)
        #expect(device.icon == icon)
    }

    @Test func anOfflineDeviceLosesItsColour() {
        var device = Device(fingerprint: "AA", name: "x", address: "", port: 1, hue: 1)
        #expect(device.tone == .idle)
        device.isOnline = true
        #expect(device.tone == Hue.blue.tone)
    }

    @Test func aPDFHasItsOwnColourAmongTexts() {
        #expect(FileKind("a.pdf").icon == FileKind("a.docx").icon)
        #expect(FileKind("a.pdf").tone != FileKind("a.docx").tone)
        #expect(FileKind("a.PDF") == FileKind("a.pdf"))
    }

    /// A colour named in code but missing from the catalog draws as nothing, with no error
    @Test func everyToneIsInTheCatalog() {
        let names = Hue.allCases.map(\.rawValue) + [Tone.idle.name] + ["a.png", "a.mov", "a.mp3", "a.zip", "a.csv", "a.pdf", "a.txt", "a"].map { FileKind($0).tone.name }
        for name in names {
            #expect(UIColor(named: name + "Top") != nil, "\(name)Top")
            #expect(UIColor(named: name + "Bottom") != nil, "\(name)Bottom")
        }
    }
}
