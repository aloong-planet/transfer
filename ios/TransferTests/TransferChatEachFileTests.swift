import Foundation
import Testing
@testable import Transfer

extension WholeApp {
    /// Each file of a send ends on its own, as soon as its own upload ends (transfer-chat::REQ-018).
    @MainActor
    @Suite struct AppEachFileTests {
        private func send(_ names: [String], _ model: AppModel, to peer: String) throws -> [String: UUID] {
            model.sendFiles(try names.map { try OutgoingFiles.create(named: $0, Data(count: 100_000)) }, to: peer)
            return Dictionary(uniqueKeysWithValues: model.conversation(peer).compactMap { message in
                message.fileURL.map { ($0.lastPathComponent, message.id) }
            })
        }

        private func status(_ id: UUID?, _ model: AppModel, _ peer: String) -> Message.Status? {
            model.conversation(peer).first { $0.id == id }?.status
        }

        // transfer-chat::REQ-018/AC-01
        @Test func aFileThatArrivedShowsDeliveredWhileAnotherOfItsSendStillGoesOut() async throws {
            try await withApp(statesMarker: true) { model, stub, peer in
                let ids = try send(["first.bin", "second.bin"], model, to: peer)
                stub.holdsFile = ids["second.bin"]?.uuidString.lowercased()
                try await until("the ask") { stub.asks.count == 1 }
                stub.answer(0, true)
                try await until("the first file delivered") { status(ids["first.bin"], model, peer) == .done }
                #expect(status(ids["second.bin"], model, peer) == .transferring)
                try await until("the second upload held") { stub.heldUploads.count == 1 }
                stub.releaseUploads()
                try await until("the second file delivered") { status(ids["second.bin"], model, peer) == .done }
            }
        }

        // transfer-chat::REQ-018/AC-03
        @Test func aFileTheReceiverDidNotAcceptShowsDeclinedAtItsAnswer() async throws {
            try await withApp(statesMarker: true) { model, stub, peer in
                let ids = try send(["kept.bin", "left.bin"], model, to: peer)
                stub.holdsFile = ids["kept.bin"]?.uuidString.lowercased()
                stub.declinesFile = ids["left.bin"]?.uuidString.lowercased()
                try await until("the ask") { stub.asks.count == 1 }
                stub.answer(0, true)
                try await until("the file left out declined") { status(ids["left.bin"], model, peer) == .declined }
                #expect(status(ids["kept.bin"], model, peer) == .transferring)
                try await until("the kept upload held") { stub.heldUploads.count == 1 }
                stub.releaseUploads()
                try await until("the kept file delivered") { status(ids["kept.bin"], model, peer) == .done }
                try await settle()
                #expect(status(ids["left.bin"], model, peer) == .declined)
            }
        }

        // transfer-chat::REQ-012/AC-06, transfer-chat::REQ-018/AC-01: a file shown waiting while another of its send
        // still goes out can be cancelled, and stays cancelled once the send ends
        @Test func aFileWaitingWhileItsSendGoesOnCanBeCancelledAndStaysCancelled() async throws {
            try await withApp(statesMarker: true) { model, stub, peer in
                let ids = try send(["cut.bin", "held.bin"], model, to: peer)
                stub.cutsFile = ids["cut.bin"]?.uuidString.lowercased()
                stub.holdsFile = ids["held.bin"]?.uuidString.lowercased()
                try await until("the ask") { stub.asks.count == 1 }
                stub.answer(0, true)
                try await until("the cut file waiting") { status(ids["cut.bin"], model, peer) == .waiting }
                try await until("the other upload held") { stub.heldUploads.count == 1 }
                let waiting = try #require(model.conversation(peer).first { $0.id == ids["cut.bin"] })
                model.cancel(waiting)
                #expect(status(ids["cut.bin"], model, peer) == .failed(.cancelled))
                stub.releaseUploads()
                try await until("the other file delivered") { status(ids["held.bin"], model, peer) == .done }
                try await settle()
                #expect(status(ids["cut.bin"], model, peer) == .failed(.cancelled))
            }
        }
    }
}
