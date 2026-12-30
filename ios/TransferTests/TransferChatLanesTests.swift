import Foundation
import Testing
@testable import Transfer

/// The phone's two send lanes against fake senders (transfer-chat::REQ-016, ios-client::REQ-002/AC-04). Each attachment
/// send is held at its answer and at its end; each text send answers from `textAnswers`, or waits when `holdsTexts`.
@MainActor
@Suite(.serialized)
final class SendLanesTests {
    private struct Held {
        let answer: @Sendable () -> Void
        let complete: (Result<FilesResult, Error>) -> Void
        /// Ends the send: delivered without an error, failed with one
        func finish(_ error: Error?) { complete(error.map { .failure($0) } ?? .success(.done)) }
        /// Ends the send with its file waiting for its connection (transfer-chat::REQ-012/AC-01)
        func waits() {
            complete(.success(.stopped(session: "s", files: ["v": .init(token: "t", outcome: .waiting)])))
        }
    }

    private var log: [String] = []
    private var held: [Held] = []
    private var textAnswers: [Error?] = []
    private var holdsTexts = false
    private var heldTexts: [CheckedContinuation<Error?, Never>] = []
    private var marker = true
    private lazy var lanes = SendLanes(
        resolve: { [unowned self] _ in
            SendLanes.Peer(address: PeerAddress(host: "192.0.2.1", port: 1), takesTextsAlongsideFiles: marker)
        },
        sendText: { [unowned self] text, _, _ in
            log.append("text:\(text)")
            let answer: Error?
            if holdsTexts {
                answer = await withCheckedContinuation { heldTexts.append($0) }
            } else {
                answer = textAnswers.isEmpty ? nil : textAnswers.removeFirst()
            }
            if let answer { throw answer }
        },
        sendFiles: { [unowned self] files, _, _, answered in
            let names = files.map(\.id).joined(separator: ",")
            log.append("files:\(names)")
            let result: Result<FilesResult, Error> = await withCheckedContinuation { finished in
                held.append(Held(answer: answered, complete: { finished.resume(returning: $0) }))
            }
            log.append("files-over:\(names)")
            return try result.get()
        }
    )

    private func file(_ name: String) -> OutgoingFile { OutgoingFile(id: name, url: URL(fileURLWithPath: "/\(name)")) }

    // transfer-chat::REQ-016/AC-01
    @Test func attachmentsToOneDeviceGoOutOneAfterAnotherInOrder() async throws {
        let first = lanes.files([file("a")], to: "P")
        let second = lanes.files([file("b")], to: "P")
        try await until("the first attachment") { held.count == 1 }
        try await settle()
        #expect(log == ["files:a"])

        held[0].finish(nil)
        try await first.value
        try await until("the second attachment") { held.count == 2 }
        #expect(log == ["files:a", "files-over:a", "files:b"])
        held[1].finish(nil)
        try await second.value
    }

    // transfer-chat::REQ-016/AC-01
    @Test func textsToOneDeviceGoOutOneAfterAnotherInOrder() async throws {
        holdsTexts = true
        let first = lanes.text("one", to: "P")
        let second = lanes.text("two", to: "P")
        try await until("the first text") { heldTexts.count == 1 }
        try await settle()
        #expect(log == ["text:one"])

        heldTexts.removeFirst().resume(returning: nil)
        try await first.value
        try await until("the second text") { heldTexts.count == 1 }
        #expect(log == ["text:one", "text:two"])
        heldTexts.removeFirst().resume(returning: nil)
        try await second.value
    }

    // transfer-chat::REQ-016/AC-04: the receiver refused the text as busy while it takes this phone's file; the text is
    // sent again by itself once that send is over, whatever its outcome, waiting included
    @Test(arguments: [("delivered", nil), ("declined", SendFailure.rejected), ("failed", SendFailure.timeout), ("waiting", nil)] as [(String, SendFailure?)])
    func aTextRefusedAsBusyDuringThisPhonesAttachmentIsSentAgainOnceThatSendIsOver(_ outcome: String, _ ending: SendFailure?) async throws {
        textAnswers = [SendFailure.busy]
        let attachment = lanes.files([file("v")], to: "P")
        try await until("the attachment") { held.count == 1 }
        held[0].answer()
        let text = lanes.text("hi", to: "P")
        try await until("the text") { log.count == 2 }
        try await settle()
        #expect(log == ["files:v", "text:hi"])

        if outcome == "waiting" { held[0].waits() } else { held[0].finish(ending) }
        _ = await attachment.result
        try await text.value
        #expect(log == ["files:v", "text:hi", "files-over:v", "text:hi"])
    }

    // transfer-chat::REQ-016/AC-02: a file waiting for its connection does not hold its device's attachment lane; its
    // continuation queues in that lane behind the attachments already in it
    @Test func aWaitingFileDoesNotHoldTheAttachmentLane() async throws {
        let first = lanes.files([file("v")], to: "P")
        let second = lanes.files([file("w")], to: "P")
        try await until("the first attachment") { held.count == 1 }
        held[0].waits()
        let outcome = try await first.value
        try await until("the second attachment") { held.count == 2 }
        let resumed = lanes.resume(to: "P") { [unowned self] _ in log.append("resume") }
        try await settle()
        #expect(log == ["files:v", "files-over:v", "files:w"])
        held[1].finish(nil)
        _ = try await second.value
        try await resumed.value
        #expect(log == ["files:v", "files-over:v", "files:w", "files-over:w", "resume"])
        #expect(outcome == .stopped(session: "s", files: ["v": .init(token: "t", outcome: .waiting)]))
    }

    // transfer-chat::REQ-016/AC-04: the attachment send was under way when the text went out and is over by the time the
    // busy answer comes
    @Test func aTextRefusedAsBusyIsSentAgainWhenTheAttachmentUnderWayAtItsSendingEndedBeforeTheAnswer() async throws {
        holdsTexts = true
        let attachment = lanes.files([file("v")], to: "P")
        try await until("the attachment") { held.count == 1 }
        held[0].answer()
        let text = lanes.text("hi", to: "P")
        try await until("the text") { heldTexts.count == 1 }
        held[0].finish(nil)
        try await attachment.value

        heldTexts.removeFirst().resume(returning: SendFailure.busy)
        try await until("the text sent again") { heldTexts.count == 1 }
        #expect(log == ["files:v", "text:hi", "files-over:v", "text:hi"])
        heldTexts.removeFirst().resume(returning: nil)
        try await text.value
    }

    // transfer-chat::REQ-016/AC-04: no attachment send was under way when the text went out, but this phone's file
    // request reached the receiver first and the text was refused as busy for it
    @Test func aTextRefusedAsBusyForAnAttachmentStartedWhileItWasInFlightIsSentAgainOnceThatSendIsOver() async throws {
        holdsTexts = true
        let text = lanes.text("hi", to: "P")
        try await until("the text") { heldTexts.count == 1 }
        let attachment = lanes.files([file("v")], to: "P")
        try await until("the attachment") { held.count == 1 }
        held[0].answer()

        heldTexts.removeFirst().resume(returning: SendFailure.busy)
        try await settle()
        #expect(log == ["text:hi", "files:v"])
        held[0].finish(nil)
        try await attachment.value
        try await until("the text sent again") { heldTexts.count == 1 }
        #expect(log == ["text:hi", "files:v", "files-over:v", "text:hi"])
        heldTexts.removeFirst().resume(returning: nil)
        try await text.value
    }

    // transfer-chat::REQ-016/AC-04: with no attachment send of this phone to that receiver, busy fails the text
    @Test(arguments: [false, true])
    func busyFailsATextWhenNoAttachmentOfThisPhoneGoesToThatReceiver(_ oneToAnotherDevice: Bool) async throws {
        textAnswers = [SendFailure.busy]
        var other: Task<FilesResult, Error>?
        if oneToAnotherDevice {
            other = lanes.files([file("v")], to: "Q")
            try await until("the other device's attachment") { held.count == 1 }
            held[0].answer()
        }
        let text = lanes.text("hi", to: "P")
        await #expect(throws: SendFailure.busy) { try await text.value }
        #expect(log.filter { $0.hasPrefix("text:") } == ["text:hi"])
        if oneToAnotherDevice {
            held[0].finish(nil)
            _ = try await other?.value
        }
    }

    // transfer-chat::REQ-016/AC-05: toward a receiver that states it, a text goes out while this phone's file request
    // awaits the answer; toward one that does not, only once the answer came
    @Test(arguments: [true, false])
    func aTextWhileThisPhonesFileRequestAwaitsTheAnswer(_ statesIt: Bool) async throws {
        marker = statesIt
        let attachment = lanes.files([file("v")], to: "P")
        try await until("the attachment") { held.count == 1 }
        let text = lanes.text("hi", to: "P")
        if statesIt {
            try await text.value
            #expect(log == ["files:v", "text:hi"])
        } else {
            try await settle()
            #expect(log == ["files:v"])
            held[0].answer()
            try await text.value
            #expect(log == ["files:v", "text:hi"])
        }
        held[0].finish(nil)
        try await attachment.value
    }
}

extension WholeApp {
    /// The phone states in its device info, which its announcements, register bodies and register answers carry, that it
    /// takes texts alongside files (transfer-chat::REQ-016/AC-05, discovery::REQ-001/AC-02).
    @MainActor
    @Suite struct DeviceInfoMarkerTests {
        @Test func thePhoneStatesItTakesTextsAlongsideFiles() throws {
            let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(AppModel(usesMulticast: false, storage: .temporary()).selfInfo))
            #expect((json as? [String: Any])?["textsAlongsideFiles"] as? Bool == true)
        }

        // transfer-chat::REQ-016/AC-05: a device info without the field, or with any value other than true, does not state
        // it, and is still read
        @Test(arguments: [#""textsAlongsideFiles":true"#, #""textsAlongsideFiles":"yes""#, #""textsAlongsideFiles":1"#,
                          #""textsAlongsideFiles":false"#, #""textsAlongsideFiles":null"#, #""port":53317"#])
        func aPeersDeviceInfoStatesItOnlyWithTrue(_ field: String) throws {
            let info = try JSONDecoder().decode(DeviceInfo.self, from: Data(#"{"alias":"Mac","fingerprint":"AB",\#(field)}"#.utf8))
            #expect(info.alias == "Mac")
            #expect((info.textsAlongsideFiles == true) == (field == #""textsAlongsideFiles":true"#))
        }
    }

    /// The whole app sending to a stand-in receiver: the lanes, the marker it reads and the answer it passes on are wired.
    @MainActor
    @Suite struct AppLanesTests {
        private func sentAreDone(_ model: AppModel, _ peer: String, count: Int) -> Bool {
            let sent = model.conversation(peer).filter { $0.direction == .sent }
            return sent.count == count && sent.allSatisfy { $0.status == .done }
        }

        // transfer-chat::REQ-016/AC-01, section E: with the phone's file request awaiting the answer, a short text reaches the
        // receiver at once, and a text over 32 KiB, sent as a file, waits in the attachment lane behind the file
        @Test func aShortTextGoesOutDuringTheAskAndALongTextWaitsBehindTheFile() async throws {
            try await withApp(statesMarker: true) { model, stub, peer in
                model.sendFiles([try OutgoingFiles.create(named: "video.bin", Data(count: 100_000))], to: peer)
                try await until("the ask") { stub.answers.count == 1 }
                model.sendText(String(repeating: "长", count: 12_000), to: peer)
                model.sendText("short", to: peer)
                try await until("the short text") { stub.texts == ["short"] }
                #expect(stub.asks == [["video.bin"]])

                stub.answer(0, true)
                try await until("the long text's ask") { stub.answers.count == 2 }
                #expect(stub.asks.count == 2)
                #expect(stub.asks.last?.first?.hasSuffix(".txt") == true)
                stub.answer(1, true)
                try await until("every send done") { sentAreDone(model, peer, count: 3) }
            }
        }

        // transfer-chat::REQ-016/AC-05: toward a receiver whose device info lacks the marker, a text waits for the answer to
        // the phone's file request, and goes out once it is accepted, while the file is still to be uploaded
        @Test func towardAReceiverWithoutTheMarkerATextWaitsForTheAnswerNotForTheUpload() async throws {
            try await withApp(statesMarker: false) { model, stub, peer in
                stub.holds = false
                #expect(model.device(peer)?.takesTextsAlongsideFiles == false)
                model.sendFiles([try OutgoingFiles.create(named: "video.bin", Data(count: 100_000))], to: peer)
                try await until("the ask") { stub.asks.count == 1 }
                model.sendText("meanwhile", to: peer)
                try await until("every send done") { sentAreDone(model, peer, count: 2) }
                #expect(stub.events == ["answer", "text", "upload"])
            }
        }
    }
}
