import Foundation
import Testing
@testable import Transfer

/// Session negotiation in the whole app (transfer-chat section A): what the phone does with the requests a sender
/// makes while it asks the user about one.
extension WholeApp {
    @MainActor
    @Suite struct AppSessionTests {
        // transfer-chat section A on the phone as receiver: a request from the same sender that replaces the one still
        // asked about closes that ask at once as expired, and the new one is asked about and can be accepted
        @Test func aRetryOfTheSameSenderClosesTheEarlierAskAsExpired() async throws {
            let model = AppModel(usesMulticast: false, storage: .temporary())
            let autoAccept = model.autoAccept
            model.autoAccept = false
            defer { model.autoAccept = autoAccept }
            model.enterForeground()
            defer { model.enterBackground() }
            try await until("the phone's server") { model.isRunning }
            let own = DeviceInfo(alias: "Sender", fingerprint: "retry-ask-sender", port: 1, protocol: "https")
            let sender = RawSender(port: model.port, as: own)
            let asks = { model.conversation(own.fingerprint) }
            defer { for message in asks() { model.remove(message) } }
            let data = Data(repeating: 1, count: 10)
            let first = Task { try? await sender.prepare(data) }
            try await until("the first ask") { asks().count == 1 }
            let second = Task { try? await sender.prepare(data) }
            try await until("the second ask") { asks().count == 2 }
            #expect(asks().map(\.status) == [.expired, .awaitingAnswer])
            model.answerIncoming(accept: true)
            let accepted = await second.value
            #expect(accepted?.files["f"] != nil)
            #expect(await first.value == nil)
            // the sender ends the transfer it was given, so that the next test finds the phone free
            if let accepted { _ = try await sender.send(sender.cancelRequest(accepted)) }
        }
    }
}
