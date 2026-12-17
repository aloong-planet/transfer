import UserNotifications

/// Tells the user what arrives while the app is running but not in front.
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    /// The user tapped a notification about this peer
    var onOpen: ((String) -> Void)?
    private var center: UNUserNotificationCenter { .current() }

    func start() { center.delegate = self }

    /// iOS asks the user the first time only
    func askPermission() {
        Task { _ = try? await center.requestAuthorization(options: [.alert, .sound]) }
    }

    func post(_ text: String, from sender: String, peer: String) {
        let content = UNMutableNotificationContent()
        content.title = sender
        content.body = text
        content.sound = .default
        content.threadIdentifier = peer
        content.userInfo = ["peer": peer]
        center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }

    func clear() { center.removeAllDeliveredNotifications() }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        guard let peer = response.notification.request.content.userInfo["peer"] as? String else { return }
        await MainActor.run { onOpen?(peer) }
    }
}
