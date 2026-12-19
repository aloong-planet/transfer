import Foundation

/// Sends to each device in two lanes, as the desktop does (transfer-chat::REQ-016, ADR-0029): texts in the text lane,
/// files in the attachment lane. Within a lane the sends to a device go out one after another in the order they were
/// made; the lanes do not wait for each other.
@MainActor
final class SendLanes {
    /// A device as a send needs it, looked up when the send's turn comes
    struct Peer {
        let address: PeerAddress
        /// Its last device info stated `textsAlongsideFiles` (transfer-chat::REQ-016/AC-05)
        let takesTextsAlongsideFiles: Bool
    }

    typealias TextSender = @MainActor (_ text: String, _ peer: String, _ address: PeerAddress) async throws -> Void
    /// Sends the files and calls `answered` once the receiver has accepted them, before the bytes go out
    typealias FilesSender = @MainActor (
        _ files: [OutgoingFile], _ peer: String, _ address: PeerAddress, _ answered: @escaping @Sendable () -> Void
    ) async throws -> FilesResult

    private enum Lane { case text, attachment }
    private struct LaneKey: Hashable {
        let lane: Lane
        let peer: String
    }

    /// An attachment send under way: `answered` opens once the receiver accepted, `over` once it ended in any way
    @MainActor
    private final class AttachmentSend {
        let answered = Gate()
        let over = Gate()
    }

    private let resolve: @MainActor (String) -> Peer?
    private let sendText: TextSender
    private let sendFiles: FilesSender
    /// The last send in each lane
    private var lanes: [LaneKey: Task<Void, Never>] = [:]
    /// Peer -> the attachment send to it under way
    private var attachments: [String: AttachmentSend] = [:]

    init(resolve: @escaping @MainActor (String) -> Peer?, sendText: @escaping TextSender, sendFiles: @escaping FilesSender) {
        self.resolve = resolve
        self.sendText = sendText
        self.sendFiles = sendFiles
    }

    /// Queues a text in its device's text lane; the task ends when the text is delivered or has failed.
    func text(_ text: String, to peer: String) -> Task<Void, Error> {
        enqueue(.text, peer) { [self] in try await deliver(text, to: peer) }
    }

    /// Queues files, in one request, in their device's attachment lane.
    func files(_ files: [OutgoingFile], to peer: String) -> Task<FilesResult, Error> {
        enqueue(.attachment, peer) { [self] in try await deliver(files, to: peer) }
    }

    /// Queues the continuation of waiting files in their device's attachment lane, so that it does not run into an
    /// attachment send of this phone to it (transfer-chat::REQ-012/AC-02). Texts refused as busy meanwhile wait for it
    /// (transfer-chat::REQ-016/AC-04).
    func resume(to peer: String, _ work: @escaping @MainActor (PeerAddress) async -> Void) -> Task<Void, Error> {
        enqueue(.attachment, peer) { [self] in
            guard let target = resolve(peer) else { return }
            let send = AttachmentSend()
            send.answered.open()
            attachments[peer] = send
            defer {
                if attachments[peer] === send { attachments[peer] = nil }
                send.over.open()
            }
            await work(target.address)
        }
    }

    private func enqueue<T: Sendable>(_ lane: Lane, _ peer: String, _ work: @escaping @MainActor () async throws -> T) -> Task<T, Error> {
        let key = LaneKey(lane: lane, peer: peer)
        let previous = lanes[key]
        let send = Task { @MainActor () async throws -> T in
            await previous?.value
            return try await work()
        }
        lanes[key] = Task { _ = await send.result }
        return send
    }

    private func deliver(_ text: String, to peer: String) async throws {
        guard let target = resolve(peer) else { throw SendFailure.offline }
        // A receiver that does not state it would take the text as a retry of this phone's request and replace it
        // (transfer-chat::REQ-016/AC-05)
        if !target.takesTextsAlongsideFiles { await attachments[peer]?.answered.wait() }
        while true {
            let during = attachments[peer]
            do {
                return try await sendText(text, peer, target.address)
            } catch SendFailure.busy {
                // Busy with this phone's own file: sent again once that send is over (transfer-chat::REQ-016/AC-04).
                // The send under way when the text went out counts even if it ended before the answer came.
                guard let attachment = during ?? attachments[peer] else { throw SendFailure.busy }
                await attachment.over.wait()
            }
        }
    }

    /// Returns when the send is over; a file that waits for its connection does not hold the lane
    /// (transfer-chat::REQ-016/AC-02)
    private func deliver(_ files: [OutgoingFile], to peer: String) async throws -> FilesResult {
        guard let target = resolve(peer) else { throw SendFailure.offline }
        let send = AttachmentSend()
        attachments[peer] = send
        defer {
            if attachments[peer] === send { attachments[peer] = nil }
            send.answered.open()
            send.over.open()
        }
        return try await sendFiles(files, peer, target.address) { Task { @MainActor in send.answered.open() } }
    }
}

/// Opens once; everyone waiting, and everyone who waits afterwards, goes on.
@MainActor
private final class Gate {
    private var isOpen = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    func open() {
        guard !isOpen else { return }
        isOpen = true
        waiting.forEach { $0.resume() }
        waiting = []
    }

    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { waiting.append($0) }
    }
}
