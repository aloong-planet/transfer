import Foundation
import Testing
@testable import Transfer

extension WholeApp {
    /// A sent file says 准备中… / Preparing… until the phone has read it for its hash and the request goes out
    /// (transfer-chat::REQ-017).
    @MainActor
    @Suite struct AppPreparingTests {
        // transfer-chat::REQ-017/AC-01
        @Test func aSentFileIsPreparingUntilItsRequestGoesOut() async throws {
            try await withApp(statesMarker: true) { model, stub, peer in
                model.sendFiles([try OutgoingFiles.create(named: "video.bin", Data(count: 100_000))], to: peer)
                let id = try #require(model.conversation(peer).last?.id)
                #expect(model.preparing.contains(id))
                try await until("the ask") { stub.asks.count == 1 }
                #expect(!model.preparing.contains(id))
                stub.answer(0, true)
                try await until("the file done") { model.conversation(peer).last?.status == .done }
            }
        }

        // transfer-chat::REQ-017/AC-02
        @Test func aFileThatCannotBeReadStopsPreparingAndFails() async throws {
            try await withApp(statesMarker: true) { model, stub, peer in
                let url = try OutgoingFiles.create(named: "gone.bin", Data(count: 10))
                try FileManager.default.removeItem(at: url)
                model.sendFiles([url], to: peer)
                let id = try #require(model.conversation(peer).last?.id)
                try await until("the file failed") {
                    if case .failed = model.conversation(peer).last?.status { return true }
                    return false
                }
                #expect(!model.preparing.contains(id))
                #expect(stub.asks.isEmpty)
            }
        }
    }
}
