import CryptoKit
import Foundation
import Testing
@testable import Transfer

/// The phone's side of ios/interop/desktop.test.ts, which runs the desktop's own code and starts these tests with its port.
/// The desktop answers every text it gets with "text:<text>", every file with "file:<name>:<sha256>", and follows the
/// commands "send-file", "offer-file" and "long-text".
@MainActor
@Suite(.serialized, .enabled(if: ProcessInfo.processInfo.environment["TRANSFER_INTEROP_PORT"] != nil))
struct DesktopInteropTests {
    private func wait<T>(_ what: String, _ value: () -> T?) async throws -> T {
        for _ in 0..<300 {
            if let found = value() { return found }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw Timeout(what: what)
    }
    private struct Timeout: Error { let what: String }

    private func sha256(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

    @Test func talksToTheDesktop() async throws {
        let port = try #require(Int(ProcessInfo.processInfo.environment["TRANSFER_INTEROP_PORT"] ?? ""))
        let model = AppModel(usesMulticast: false, storage: .temporary())
        model.autoAccept = true
        model.enterForeground()
        defer { model.enterBackground() }
        _ = try await wait("the phone's server") { model.isRunning ? true : nil }

        let peer = try await model.addDevice(#require(HostInput("127.0.0.1:\(port)")))
        let start = model.conversation(peer).count
        func texts() -> [String] {
            model.conversation(peer).dropFirst(start).compactMap {
                if $0.direction == .received, case .text(let text) = $0.content { text } else { nil }
            }
        }
        #expect(model.device(peer)?.name == "Desktop")
        #expect(model.device(peer)?.isOnline == true)

        // Phone to desktop: texts and files, with the desktop telling what arrived
        model.sendText("你好 👋\nsecond line", to: peer)
        _ = try await wait("the text's echo") { texts().contains("text:你好 👋\nsecond line") ? true : nil }

        let big = Data((0..<20_000_000).map { UInt8(truncatingIfNeeded: $0 &* 131 &+ $0 >> 9) })
        let small = Data("small".utf8)
        model.sendFiles([
            try OutgoingFiles.create(named: "大文件.bin", big), try OutgoingFiles.create(named: "small.txt", small)
        ], to: peer)
        _ = try await wait("the files' echo") {
            texts().contains("file:大文件.bin:\(sha256(big))") && texts().contains("file:small.txt:\(sha256(small))") ? true : nil
        }

        let long = String(repeating: "长", count: 20_000)
        model.sendText(long, to: peer)
        _ = try await wait("the long text as a file") {
            texts().contains { $0.hasSuffix(".txt:\(sha256(Data(long.utf8)))") } ? true : nil
        }
        let mine = model.conversation(peer).dropFirst(start).filter { $0.direction == .sent }
        #expect(mine.allSatisfy { $0.status == .done })

        // Desktop to phone: a file taken automatically, then one the user declines
        model.sendText("send-file", to: peer)
        let file = try await wait("the desktop's file") {
            model.conversation(peer).dropFirst(start).last { $0.direction == .received && $0.status == .done && $0.fileURL != nil }
        }
        let url = try #require(file.fileURL)
        #expect(url.lastPathComponent.hasPrefix("from-desktop"))
        _ = try await wait("the checksum of the desktop's file") { texts().contains("sent:\(sha256(try! Data(contentsOf: url)))") ? true : nil }
        try FileManager.default.removeItem(at: url)

        model.autoAccept = false
        model.sendText("offer-file", to: peer)
        let request = try await wait("the request") { model.incoming }
        #expect(request.sender == "Desktop")
        model.answerIncoming(accept: false)
        _ = try await wait("the desktop to see the decline") { texts().contains("offer:rejected") ? true : nil }

        model.removeDevice(try #require(model.device(peer)))
    }
}
