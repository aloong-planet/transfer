import Foundation
import Testing
@testable import Transfer

/// Heard from `ago` seconds ago; at a port nothing listens on
private func device(_ name: String, ago: TimeInterval) -> Device {
    var device = Device(fingerprint: name, name: name, address: "127.0.0.1", port: 1)
    device.lastSeen = Date() - ago
    return device
}

struct DroppableDevicesTests {
    // ios-client::REQ-001/AC-09
    @Test func devicesNeverUsedGoFirstThoseWithoutAMessageFromTheOneHeardFromLongestAgo() {
        var added = device("added", ago: 90), opened = device("opened", ago: 90)
        (added.typedHost, opened.readUntil) = ("127.0.0.1", Date())
        let devices = [
            device("talked", ago: 50), device("talked earlier", ago: 60), device("silent", ago: 3), device("silent earlier", ago: 4),
            device("asks", ago: 90), device("sends", ago: 90), device("waits", ago: 90), added, opened
        ]
        func message(_ peer: String, _ status: Message.Status) -> Message {
            Message(direction: .received, peer: peer, content: .file(name: "a", size: 1, path: nil), status: status)
        }
        let messages = [
            message("talked", .done), message("talked earlier", .expired), message("opened", .done),
            message("asks", .awaitingAnswer), message("sends", .transferring), message("waits", .waiting), message("waits", .done)
        ]
        var list = MessageList(.inMemory(), devices)
        for message in messages { list.append(message) }
        #expect(Device.droppable(among: devices, list).map(\.name) == ["silent earlier", "silent", "talked earlier", "talked"])
    }
}

/// The list of devices in the whole app, which any device on the network can put itself into
extension WholeApp {
    @MainActor
    @Suite struct DeviceListTests {
        /// The app in front, started on what an earlier run saved
        private func withSaved(
            _ devices: [Device] = [], _ messages: [Message] = [], _ body: (AppModel) async throws -> Void
        ) async throws {
            try await withStorage { storage in
                storage.save(devices: devices)
                storage.save(messages: messages)
                try await withApp(on: storage, body)
            }
        }

        private func withApp(on storage: Storage, _ body: (AppModel) async throws -> Void) async throws {
            let model = AppModel(usesMulticast: false, storage: storage)
            let autoAccept = model.autoAccept
            defer { model.autoAccept = autoAccept }
            model.enterForeground()
            defer { model.enterBackground() }
            try await until("the phone's server") { model.isRunning }
            try await body(model)
        }

        private func hear(_ name: String, _ model: AppModel) {
            model.peerRegistered(DeviceInfo(alias: name, fingerprint: name, port: 1), address: "127.0.0.1")
        }

        /// `count` devices the user has used
        private func used(_ count: Int) -> [Device] {
            (0..<count).map { index in
                var device = device("used\(index)", ago: 1_000_000)
                device.readUntil = Date()
                return device
            }
        }

        // ios-client::REQ-001/AC-09
        @Test func aNewDeviceTakesThePlaceOfOneThatWasNeverUsed() async throws {
            let text = Message(direction: .received, peer: "talked", content: .text("hi"), status: .done)
            let saved = used(LocalSend.maxDevices - 2) + [device("silent", ago: 1), device("talked", ago: 9)]
            try await withSaved(saved, [text]) { model in
                hear("one", model)
                #expect(model.device("silent") == nil)
                #expect(model.device("one") != nil)
                // Used from now on
                model.openPeer = "one"
                model.openPeer = nil
                hear("two", model)
                #expect(model.device("talked") == nil)
                #expect(model.conversation("talked").isEmpty)
                model.openPeer = "two"
                model.openPeer = nil
                hear("three", model)
                #expect(model.device("three") == nil)
                #expect(model.devices.count == LocalSend.maxDevices)
            }
        }

        // ios-client::REQ-006/AC-05, AC-06: without its device in the list, a message would show nowhere after a restart
        @Test func aNewDeviceIsOnDiskBeforeWhatItSendsIsTaken() async throws {
            try await withStorage { storage in
                // No file can take its place
                let list = storage.folder.appendingPathComponent("devices.json")
                try FileManager.default.createDirectory(at: list, withIntermediateDirectories: true)
                try await withApp(on: storage) { model in
                    let info = DeviceInfo(alias: "new", fingerprint: "new", port: 1)
                    #expect(model.lists(info, address: "127.0.0.1"))
                    #expect(!model.textReceived("lost", from: info))
                    let files = ["f": FileMeta(id: "f", fileName: "a", size: 1, fileType: "x")]
                    #expect(await model.shouldAccept(files, from: info, session: "s", asks: true) == .noRoom)
                    #expect(model.conversation("new").isEmpty)
                    // A save that failed is made up for by the next
                    model.enterBackground()
                    try FileManager.default.removeItem(at: list)
                    model.enterBackground()
                    #expect(storage.loadDevices().map(\.fingerprint) == ["new"])
                    let other = DeviceInfo(alias: "other", fingerprint: "other", port: 1)
                    #expect(model.lists(other, address: "127.0.0.1"))
                    #expect(model.textReceived("kept", from: other))
                    #expect(storage.loadDevices().map(\.fingerprint) == ["new", "other"])
                    #expect(storage.loadMessages(of: "other").count == 1)
                }
            }
        }

        // ios-client::REQ-001/AC-06, AC-09: with its conversation goes what is kept of the files that did not arrive
        @Test func whatIsKeptOfAFileGoesWithItsDevice() async throws {
            let kept = AppFolders.incoming.appendingPathComponent(UUID().uuidString)
            try Data("half".utf8).write(to: kept)
            defer { try? FileManager.default.removeItem(at: kept) }
            var file = Message(direction: .received, peer: "p", content: .file(name: "a", size: 9, path: nil), status: .receiveFailed(.interrupted))
            (file.partialPath, file.stoppedAt) = (kept.lastPathComponent, Date())
            try await withSaved([device("p", ago: 1)], [file]) { model in
                #expect(FileManager.default.fileExists(atPath: kept.path))
                model.removeDevice(try #require(model.device("p")))
                #expect(!FileManager.default.fileExists(atPath: kept.path))
            }
        }

        // ios-client::REQ-001/AC-04, ios-client::REQ-004/AC-01
        @Test func onlySoManyDevicesAreLookedForAtATimeAndNoneOffTheNetwork() async throws {
            let identity = try Identity.loadOrCreate(
                tag: Data("com.aloongplanet.transfer.ios.tests.stub-receiver".utf8), label: "Transfer test stub receiver"
            )
            var (came, now, most) = (0, 0, 0)
            let server = HTTPServer(identity: identity.secIdentity) { @MainActor _ in
                came += 1
                now += 1
                most = max(most, now)
                try? await Task.sleep(for: .milliseconds(100))
                now -= 1
                return HTTPResponse(status: 200)
            }
            let port = try await server.start(port: 54_617)
            defer { server.stop() }
            // One certificate goes by many spellings of its fingerprint
            let plain = Fingerprint.normalized(identity.fingerprint)
            let saved = [plain.lowercased(), plain.uppercased()].flatMap { spelling in
                (0..<60).map { spelling + String(repeating: ":", count: $0) }
            }.map { Device(fingerprint: $0, name: $0, address: "127.0.0.1", port: port) }
            try await withSaved(saved) { model in
                try await until("the first ones") { came >= 20 }
                model.enterBackground()
                let before = came
                try await Task.sleep(for: .milliseconds(800))
                #expect(most <= 32)
                // Those on their way at the time can still come; the others would all have by now
                #expect(came <= before + 32)
                #expect(came < saved.count)
            }
        }

        // ios-client::REQ-001/AC-04: a device that is there is asked again while the many that do not answer still take
        // their turns
        @Test func aDeviceThatIsThereDoesNotWaitForThoseThatAreNot() async throws {
            let identity = try Identity.loadOrCreate(tag: Data("com.aloongplanet.transfer.ios.tests.other".utf8), label: "Transfer test other")
            var asked = 0
            let silent = HTTPServer(identity: identity.secIdentity) { @MainActor _ in
                asked += 1
                try? await Task.sleep(for: .seconds(30))
                return HTTPResponse(status: 200)
            }
            let port = try await silent.start(port: 54_617)
            defer { silent.stop() }
            let stub = try StubReceiver(statesMarker: true)
            var there = device(stub.selfInfo.fingerprint, ago: 1)
            there.port = try await stub.start()
            defer { stub.stop() }
            // One certificate goes by many spellings of its fingerprint
            let others = (0..<200).map { identity.fingerprint + String(repeating: ":", count: $0) }
                .map { Device(fingerprint: $0, name: $0, address: "127.0.0.1", port: port) }
            try await withSaved([there] + others) { _ in
                try await until("the first time") { stub.registrations == 1 }
                try await until("the second time") { stub.registrations == 2 }
                #expect(asked < others.count)
            }
        }

        // ios-client::REQ-001/AC-09: nothing comes from a device the full list has no room for, but the user can add it
        @Test func aListFullOfUsedDevicesTakesOnlyWhatTheUserAdds() async throws {
            let stub = try StubReceiver(statesMarker: true)
            let port = try await stub.start()
            defer { stub.stop() }
            try await withSaved(used(LocalSend.maxDevices)) { model in
                let sender = RawSender(port: model.port, as: DeviceInfo(alias: "New", fingerprint: "new", port: 1))
                let text = FileMeta(id: "f", fileName: "f.txt", size: 2, fileType: "text", preview: "hi")
                #expect(try await sender.offer(text).status == 403)
                #expect(model.conversation("new").isEmpty)
                let added = try await model.addDevice(#require(HostInput("127.0.0.1:\(port)")))
                #expect(model.device(added) != nil)
                #expect(model.devices.count == LocalSend.maxDevices + 1)
            }
        }

        // ios-client::REQ-001/AC-03
        @Test func aDeviceThatSendsSomethingIsListed() async throws {
            try await withSaved { model in
                let sender = RawSender(port: model.port, as: DeviceInfo(alias: "New", fingerprint: "new", port: 1))
                let text = FileMeta(id: "f", fileName: "f.txt", size: 2, fileType: "text", preview: "hi")
                let answer = try await sender.offer(text)
                #expect(answer.status == 204)
                #expect(model.device("new")?.name == "New")
                #expect(model.conversation("new").count == 1)
            }
        }

        // discovery::REQ-006/AC-01: no port a device states, or that an earlier version kept of one, stops the app
        @Test func aPortThatIsNoneIsTakenForTheUsualOne() async throws {
            var earlier = device("earlier", ago: 1)
            earlier.port = -1
            try await withSaved([earlier]) { model in
                #expect(model.device("earlier")?.port == LocalSend.defaultPort)
                var request = URLRequest(url: URL(string: "https://127.0.0.1:\(model.port)\(LocalSend.register)")!)
                request.httpMethod = "POST"
                let sender = RawSender(port: model.port, as: model.selfInfo)
                let status = try await sender.send(request, Data(#"{"alias":"Odd","fingerprint":"odd","port":-1}"#.utf8)).statusCode
                #expect(status == 200)
                #expect(model.device("odd")?.port == LocalSend.defaultPort)
            }
        }

        // discovery::REQ-006/AC-06: no sizes a request states stop the app, whatever they come to together
        @Test func sizesThatComeToMoreThanTheLargestNumberAreAskedAbout() async throws {
            try await withSaved { model in
                model.autoAccept = false
                let own = DeviceInfo(alias: "New", fingerprint: "new", port: 1)
                let files = Dictionary(uniqueKeysWithValues: (0..<1100).map { index in
                    ("f\(index)", FileMeta(id: "", fileName: "\(index)", size: 9_007_199_254_740_991, fileType: "x"))
                })
                let ask = Task { await model.shouldAccept(files, from: own, session: "s", asks: false) }
                try await until("the ask") { model.incoming != nil }
                #expect(model.incoming?.totalSize == .max)
                #expect(model.incoming?.fileNames.count == 1100)
                model.answerIncoming(accept: false)
                #expect(await ask.value == .declined)
                #expect(model.conversation("new").allSatisfy { $0.status == .declined })
            }
        }

        // discovery::REQ-006/AC-07
        @Test func filesAreAskedAboutThatAreNotToBeTakenUnasked() async throws {
            try await withSaved { model in
                model.autoAccept = true
                let own = DeviceInfo(alias: "New", fingerprint: "new", port: 1)
                let files = ["f": FileMeta(id: "f", fileName: "a", size: 1, fileType: "x")]
                let ask = Task { await model.shouldAccept(files, from: own, session: "s", asks: true) }
                try await until("the ask") { model.incoming != nil }
                #expect(model.conversation("new").map(\.status) == [.awaitingAnswer])
                model.answerIncoming(accept: false)
                #expect(await ask.value == .declined)
                #expect(await model.shouldAccept(files, from: own, session: "s", asks: false) == .accepted)
            }
        }
    }
}
