import Foundation

/// The messages, each in the store, and in memory only those the app looks at all the time: so that what other devices
/// send does not fill it (ios-client::REQ-006/AC-04).
struct MessageList {
    /// What the list of chats shows of a conversation
    struct End: Equatable {
        /// The last message, of a long text the beginning
        fileprivate(set) var last: Message?
        /// There is no message, not even one that cannot be read
        fileprivate(set) var isEmpty = true
        fileprivate(set) var unread = 0
        fileprivate var readUntil: Date?
    }

    /// A conversation as its places in the store: the messages themselves are read as they come on screen
    struct Conversation {
        let peer: String
        fileprivate(set) var places: [Int64]
        /// The last message that arrived at the device
        fileprivate(set) var delivered: Int64?
    }

    let store: MessageStore
    /// Those that a transfer goes on with, that wait, or that the user is asked about
    private var under: [Message.ID: MessageStore.Stored] = [:]
    private(set) var ends: [String: End] = [:]
    /// The one on screen
    private var open: Conversation?
    private let recent = Recent()
    /// The store's when it was last read
    private var generation = 0
    /// Those the store could not take in yet, at places behind all others
    private var missed: [Message.ID: MessageStore.Stored] = [:]
    private var nextMissed = MessageStore.unused

    init(_ store: MessageStore, _ devices: [Device] = []) {
        self.store = store
        readAgain()
        devices.forEach { meet($0) }
    }

    /// Whether the store holds other messages than it did: they come from another database, or it took in what it missed
    var isOutdated: Bool { store.generation != generation || !missed.isEmpty && !store.isBehind }

    /// Reads what is in memory anew
    mutating func readAgain() {
        generation = store.generation
        // What this run holds is newer than what a repair could read, or all that is left of it
        let ofThisRun = under.merging(missed) { $1 }
        (missed, under) = ([:], [:])
        recent.removeAll()
        for stored in ofThisRun.values.sorted(by: { $0.place < $1.place }) where store[stored.message.id]?.message != stored.message {
            if store.save(stored.message) == nil { miss(stored.message) }
        }
        for stored in store.unfinished {
            under[stored.message.id] = stored
            if ofThisRun[stored.message.id] == nil { update(stored.message.id) { $0 = $0.endedWithPreviousRun } }
        }
        ends.keys.forEach { renewEnd(of: $0) }
        open = open.map { read($0.peer) }
    }

    /// Keeps one here that the store cannot take in
    @discardableResult
    private mutating func miss(_ message: Message) -> Int64 {
        nextMissed += 1
        let stored = MessageStore.Stored(place: nextMissed, message: message)
        missed[message.id] = stored
        if message.isUnfinished { under[message.id] = stored }
        return stored.place
    }

    var unfinished: some Collection<Message> { under.values.lazy.map(\.message) }

    /// The file being transferred with each device, the last when there are several
    var inTransfer: [String: Message] {
        var last: [String: MessageStore.Stored] = [:]
        for one in under.values where one.message.isFileInTransfer && one.place > last[one.message.peer]?.place ?? .min {
            last[one.message.peer] = one
        }
        return last.mapValues(\.message)
    }

    subscript(id: Message.ID) -> Message? { stored(id)?.message }

    private func stored(_ id: Message.ID) -> MessageStore.Stored? { under[id] ?? missed[id] ?? store[id] }

    // MARK: Devices

    /// A device came into the list
    mutating func meet(_ device: Device) {
        ends[device.fingerprint] = End(readUntil: device.readUntil)
        renewEnd(of: device.fingerprint)
    }

    /// The messages of a device count as read until a moment
    mutating func read(_ peer: String, until date: Date) {
        let unread = store.received(from: peer, since: date)
        ends[peer, default: End()].readUntil = date
        ends[peer]?.unread = unread
    }

    private mutating func renewEnd(of peer: String) {
        guard var end = ends[peer] else { return }
        end.last = (missed(of: peer).last?.message ?? store.last(of: peer))?.shortened
        end.isEmpty = end.last == nil && store.isEmpty(peer)
        end.unread = store.received(from: peer, since: end.readUntil ?? .distantPast)
        ends[peer] = end
    }

    // MARK: Changes

    /// False when the store could not take it in: it is only here until a commit puts it there
    @discardableResult
    mutating func append(_ message: Message) -> Bool {
        let taken = store.save(message), place = taken ?? miss(message)
        if message.isUnfinished { under[message.id] = .init(place: place, message: message) }
        ends[message.peer, default: End()].last = message.shortened
        ends[message.peer]?.isEmpty = false
        if message.direction == .received, message.date > ends[message.peer]?.readUntil ?? .distantPast { ends[message.peer]?.unread += 1 }
        if open?.peer == message.peer { open?.places.append(place) }
        return taken != nil
    }

    /// Changes a message, and returns it as it is then; nil when it is gone
    @discardableResult
    mutating func update(_ id: Message.ID, _ change: (inout Message) -> Void) -> Message? {
        guard let before = stored(id) else { return nil }
        var message = before.message
        change(&message)
        guard message != before.message else { return message }
        store.save(message)
        recent[before.place] = nil
        let after = MessageStore.Stored(place: before.place, message: message)
        if missed[id] != nil { missed[id] = after }
        under[id] = message.isUnfinished ? after : nil
        if ends[message.peer]?.last?.id == id { ends[message.peer]?.last = message.shortened }
        if open?.peer == message.peer, message.isDelivered, before.place > open?.delivered ?? .min { open?.delivered = before.place }
        return message
    }

    mutating func remove(_ ids: Set<Message.ID>) {
        let gone = ids.compactMap(stored)
        // Also one there was no room for yet
        store.remove(ids)
        for one in gone {
            under[one.message.id] = nil
            missed[one.message.id] = nil
            recent[one.place] = nil
        }
        for peer in Set(gone.map(\.message.peer)) {
            renewEnd(of: peer)
            if open?.peer == peer { open = read(peer) }
        }
    }

    /// Removes a device's conversation
    mutating func removeAll(of peer: String) {
        store.removeAll(of: peer)
        under = under.filter { $0.value.message.peer != peer }
        missed = missed.filter { $0.value.message.peer != peer }
        recent.removeAll()
        ends[peer] = nil
        if open?.peer == peer { open = read(peer) }
        if isOutdated { readAgain() }
    }

    // MARK: Conversations

    /// Keeps the places of the conversation that is on screen; nil lets go of them
    mutating func show(_ peer: String?) {
        if peer != open?.peer { open = peer.map(read) }
    }

    func conversation(with peer: String) -> Conversation {
        if let open, open.peer == peer { return open }
        return read(peer)
    }

    private func read(_ peer: String) -> Conversation {
        let missed = missed(of: peer), delivered = missed.last { $0.message.isDelivered }?.place
        return Conversation(peer: peer, places: store.places(of: peer) + missed.map(\.place), delivered: delivered ?? store.delivered(to: peer))
    }

    /// Those of a device that the store could not take in yet, in their order
    private func missed(of peer: String) -> [MessageStore.Stored] {
        missed.values.filter { $0.message.peer == peer }.sorted { $0.place < $1.place }
    }

    /// A message of a conversation with what is shown around it; nil when it is gone
    func row(_ place: Int64, in conversation: Conversation) -> ConversationRow? {
        guard let message = message(at: place) else { return nil }
        let index = conversation.places.firstIndex(from: place)
        let before = index > 0 ? self.message(at: conversation.places[index - 1]) : nil
        return ConversationRow(message, after: before, showsDelivered: place == conversation.delivered)
    }

    private func message(at place: Int64) -> Message? {
        if let message = recent[place] { return message }
        let message = place < MessageStore.unused ? store.message(at: place) : missed.values.first { $0.place == place }?.message
        recent[place] = message
        return message
    }

    /// The messages read last, for as long as there is memory for them
    private final class Recent {
        private final class Entry {
            let message: Message
            init(_ message: Message) { self.message = message }
        }
        private let entries = NSCache<NSNumber, Entry>()

        init() {
            entries.countLimit = 200
            // In UTF-16 code units
            entries.totalCostLimit = 1_000_000
        }

        subscript(place: Int64) -> Message? {
            get { entries.object(forKey: place as NSNumber)?.message }
            set {
                guard let newValue else { return entries.removeObject(forKey: place as NSNumber) }
                entries.setObject(Entry(newValue), forKey: place as NSNumber, cost: newValue.length)
            }
        }

        func removeAll() { entries.removeAllObjects() }
    }
}

private extension [Int64] {
    /// Where the first number from `value` on is in ascending ones
    func firstIndex(from value: Int64) -> Int {
        var (low, high) = (0, count)
        while low < high {
            let middle = (low + high) / 2
            if self[middle] < value { low = middle + 1 } else { high = middle }
        }
        return low
    }
}

private extension Message {
    var isDelivered: Bool { direction == .sent && status == .done }

    /// How much there is of its text or name, in UTF-16 code units
    var length: Int {
        switch content {
        case .text(let text): text.utf16.count
        case .file(let name, _, _): name.utf16.count
        }
    }

    /// With no more of a text than a line of the list of chats can show
    var shortened: Message {
        guard case .text(let text) = content else { return self }
        var message = self
        // By scalars: a character can be of any number of them
        message.content = .text(String(text.unicodeScalars.prefix(1_000)))
        return message
    }
}
