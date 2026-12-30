import Foundation

/// A device as the chat list shows it.
struct Chat: Identifiable, Equatable {
    let device: Device
    /// The file being transferred, or else the last message
    let shown: Message?
    let lastDate: Date?
    let unread: Int

    var id: String { device.fingerprint }

    /// Devices that can be sent to come first, then the latest conversation.
    static func list(devices: [Device], _ messages: MessageList) -> [Chat] {
        let inTransfer = messages.inTransfer
        return devices.map { device in
            let end = messages.ends[device.fingerprint]
            return Chat(device: device, shown: inTransfer[device.fingerprint] ?? end?.last, lastDate: end?.last?.date, unread: end?.unread ?? 0)
        }
        .sorted { one, other in
            if one.device.isOnline != other.device.isOnline { return one.device.isOnline }
            let dates = (one.lastDate ?? .distantPast, other.lastDate ?? .distantPast)
            if dates.0 != dates.1 { return dates.0 > dates.1 }
            return one.device.name.localizedStandardCompare(other.device.name) == .orderedAscending
        }
    }
}

/// A message with what the conversation shows around it.
struct ConversationRow: Identifiable, Equatable {
    /// Messages this close together share one time
    static let pause: TimeInterval = 5 * 60

    let message: Message
    let showsTime: Bool
    /// The other side's turn begins
    let changesSide: Bool
    /// The last message that arrived says so, for all before it
    let showsDelivered: Bool

    var id: UUID { message.id }

    /// `before` is the message above it; the last message that arrived `showsDelivered`
    init(_ message: Message, after before: Message?, showsDelivered: Bool, calendar: Calendar = .current) {
        self.message = message
        self.showsDelivered = showsDelivered
        showsTime = before.map {
            abs(message.date.timeIntervalSince($0.date)) >= Self.pause || !calendar.isDate(message.date, inSameDayAs: $0.date)
        } ?? true
        changesSide = before.map { $0.direction != message.direction } ?? false
    }
}

extension Message {
    var isFileInTransfer: Bool {
        if case .file = content { status == .transferring } else { false }
    }
}

/// Dates as the lists show them: the day in words where it has one.
enum DayText {
    static func day(_ date: Date, wide: Bool = false, now: Date = Date(), calendar: Calendar = .current) -> String {
        if calendar.isDate(date, inSameDayAs: now) || calendar.date(byAdding: .day, value: -1, to: now).map({ calendar.isDate(date, inSameDayAs: $0) }) == true {
            let formatter = DateFormatter()
            formatter.dateStyle = .medium
            formatter.doesRelativeDateFormatting = true
            return formatter.string(from: date)
        }
        let style = Date.FormatStyle.dateTime.month(wide ? .wide : .abbreviated).day()
        return date.formatted(calendar.isDate(date, equalTo: now, toGranularity: .year) ? style : style.year())
    }

    static func time(_ date: Date) -> String { date.formatted(.dateTime.hour().minute()) }

    /// For a row: the time today, the day before that
    static func short(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        calendar.isDate(date, inSameDayAs: now) ? time(date) : day(date, now: now, calendar: calendar)
    }
}
