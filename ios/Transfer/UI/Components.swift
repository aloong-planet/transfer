import SwiftUI

extension Device {
    /// A computer by its system, a phone or a tablet by its shape
    var icon: Icon {
        let model = model?.lowercased() ?? ""
        if type == "mobile" { return model.contains("ipad") || model.contains("tablet") ? .tabletFilled : .phoneFilled }
        if model.contains("mac") { return .apple }
        if model.contains("windows") { return .windows }
        if model.contains("linux") { return .linux }
        return .desktopFilled
    }

    /// Its own colour while it can be reached
    var tone: Tone { isOnline ? Hue(number: hue ?? 0).tone : .idle }

    func avatar(size: CGFloat = 48, showsStatus: Bool = true, progress: Double? = nil) -> Avatar {
        Avatar(
            icon: icon, tone: tone, size: size,
            status: showsStatus ? .init(isOn: isOnline, label: isOnline ? "devices.online" : "devices.offline") : nil, progress: progress
        )
    }
}

extension Int64 {
    var fileSize: String { formatted(.byteCount(style: .file)) }
}

extension SendFailure {
    var text: LocalizedStringKey {
        switch self {
        case .offline: "failed.offline"
        case .timeout: "failed.timeout"
        case .refused: "failed.refused"
        case .certificate: "failed.certificate"
        case .busy: "failed.busy"
        case .rejected: "status.declined"
        case .protocolMismatch: "failed.protocol"
        case .pinRequired: "failed.pinRequired"
        case .rateLimited: "failed.rateLimited"
        case .peerError: "failed.peerError"
        case .fileMissing: "failed.fileMissing"
        case .localNetworkDenied: "failed.localNetworkDenied"
        case .noWiFi: "failed.noWiFi"
        case .network: "failed.network"
        case .interrupted: "failed.interrupted"
        case .cancelled: "status.cancelled"
        case .iCloudDownload: "failed.iCloudDownload"
        // As the alert when the picker could not hand a file over says it
        case .unreadable: "chat.importFailed"
        }
    }
}

extension Message {
    /// What to say under the bubble. A file under way shows its progress, and what arrived needs nothing said.
    var statusText: LocalizedStringKey? {
        switch status {
        case .transferring: if case .text = content { "status.sending" } else { nil }
        // Said in the file's card, in place of its progress (transfer-chat::REQ-012/AC-01)
        case .waiting: nil
        case .awaitingAnswer: "status.awaiting"
        case .done: nil
        case .declined: "status.declined"
        case .expired: "status.expired"
        case .failed(let failure): failure.text
        case .receiveFailed(.storage): "failed.storage"
        case .receiveFailed(.checksum): "failed.checksum"
        case .receiveFailed(.interrupted): "failed.interrupted"
        case .receiveFailed(.cancelled): "status.cancelled"
        }
    }

    var hasFailed: Bool {
        switch status {
        case .failed, .receiveFailed, .declined, .expired: true
        default: false
        }
    }
}

/// What a long press on a file offers, in a conversation and in the Files tab
struct FileMenu: ViewModifier {
    /// None while there is no file to act on
    let url: URL?
    @State private var copyFailed = false

    func body(content: Content) -> some View {
        content
            .contextMenu {
                if let url {
                    if FileKind(url.lastPathComponent).isImage {
                        Button { copyImage(url) } label: { Label { Text("chat.copyImage") } icon: { Image(Icon.copy.rawValue) } }
                    }
                    ShareLink("chat.share", item: url)
                }
            }
            .alert("chat.copyFailed", isPresented: $copyFailed) { Button("common.done") {} }
    }

    private func copyImage(_ url: URL) {
        Task {
            let item = await Task.detached { Clipboard.pasteboardItem(forImageAt: url) }.value
            if let item { UIPasteboard.general.setItems([item]) } else { copyFailed = true }
        }
    }
}
