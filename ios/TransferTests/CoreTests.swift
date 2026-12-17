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
        #expect(manager.idleSession(now: start + 120) == nil) // the user is still deciding
        _ = manager.accept(id, now: start + 120)
        manager.touch(id, now: start + 145)
        #expect(manager.idleSession(now: start + 174) == nil)
        #expect(manager.idleSession(now: start + 175) == id)
        let received = manager.markReceived(id, fileId: "a", now: start + 175)
        let missing = manager.end(id)
        let late = manager.markReceived(id, fileId: "b", now: start + 176)
        #expect(received)
        #expect(missing == ["b"])
        #expect(!late)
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
