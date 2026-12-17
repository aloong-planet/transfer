import SwiftUI

/// The desktop theme's colours (src/renderer/src/theme.css), each with its light and dark value in the asset catalog
extension ShapeStyle where Self == Color {
    static var accent: Color { Color("accent") }
    static var accentSoft: Color { Color("accentSoft") }
    static var appBackground: Color { Color("appBackground") }
    static var card: Color { Color("card") }
    static var ink: Color { Color("ink") }
    static var inkSecondary: Color { Color("inkSecondary") }
    static var muted: Color { Color("muted") }
    static var line: Color { Color("line") }
    static var bubbleMe: Color { Color("bubbleMe") }
    static var bubbleYou: Color { Color("bubbleYou") }
    static var online: Color { Color("online") }
    static var offline: Color { Color("offline") }
    static var danger: Color { Color("danger") }
}

/// The app's icons: Lucide's, like the desktop's (src/renderer/src/icons.tsx). The SVG files are Lucide's own, with
/// the stroke colour made fixed so that the asset catalog can tint them.
enum Icon: String {
    case send, paperclip, settings, plus, monitor, smartphone, radar, image, copy
    case file
    case fileText = "file-text"
    case fileImage = "file-image"
    case fileVideo = "file-video-camera"
    case fileAudio = "file-music"
    case fileArchive = "file-archive"
    case fileSheet = "file-spreadsheet"
    case messageCircle = "message-circle"
    case triangleAlert = "triangle-alert"
    case folderOpen = "folder-open"
}

struct IconView: View {
    let icon: Icon
    var size: CGFloat = 20

    init(_ icon: Icon, size: CGFloat = 20) {
        self.icon = icon
        self.size = size
    }

    var body: some View {
        Image(icon.rawValue).resizable().frame(width: size, height: size).accessibilityHidden(true)
    }
}

/// A file's kind by its extension, with the desktop's groups
struct FileKind {
    let icon: Icon

    init(_ name: String) {
        icon = switch (name as NSString).pathExtension.lowercased() {
        case "png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "svg": .fileImage
        case "mp4", "mov", "avi", "mkv", "webm": .fileVideo
        case "mp3", "wav", "flac", "aac", "m4a": .fileAudio
        case "zip", "rar", "7z", "tar", "gz", "dmg", "pkg", "exe", "msi": .fileArchive
        case "xls", "xlsx", "csv": .fileSheet
        case "pdf", "doc", "docx", "txt", "md", "rtf": .fileText
        default: .file
        }
    }

    var isImage: Bool { icon == .fileImage }
}

extension Device {
    var icon: Icon { type == "mobile" ? .smartphone : .monitor }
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
        }
    }
}

extension Message {
    /// What to say under the bubble. A received text needs nothing said.
    var statusText: LocalizedStringKey? {
        switch status {
        case .transferring: direction == .sent ? "status.sending" : "status.receiving"
        case .awaitingAnswer: "status.awaiting"
        case .done:
            if direction == .sent { "status.delivered" } else if case .file = content { "status.received" } else { nil }
        case .declined: "status.declined"
        case .expired: "status.expired"
        case .failed(let failure): failure.text
        case .receiveFailed(.storage): "failed.storage"
        case .receiveFailed(.checksum): "failed.checksum"
        case .receiveFailed(.interrupted): "failed.interrupted"
        }
    }

    var hasFailed: Bool {
        switch status {
        case .failed, .receiveFailed, .declined, .expired: true
        default: false
        }
    }
}
