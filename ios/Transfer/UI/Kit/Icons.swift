import SwiftUI

/// The icons, as SVG files in the asset catalog with the colour made fixed so that the catalog can tint them.
/// Lucide's (ISC), like the desktop's (src/renderer/src/icons.tsx), but for the ones marked as Tabler's (MIT):
/// the brands, which Lucide does not draw, and the filled ones, which Lucide does not have.
enum Icon: String {
    case send, paperclip, settings, plus, x, monitor, smartphone, radar, image, copy, inbox, check, pencil, download
    case file
    case fileText = "file-text"
    case fileImage = "file-image"
    case fileVideo = "file-video-camera"
    case fileAudio = "file-music"
    case fileArchive = "file-archive"
    case fileSheet = "file-spreadsheet"
    case messageCircle = "message-circle"
    case triangleAlert = "triangle-alert"
    case circleAlert = "circle-alert"
    case chevronRight = "chevron-right"
    case folderOpen = "folder-open"
    // Tabler's
    case apple = "brand-apple"
    case windows = "brand-windows"
    case linux = "brand-linux"
    case phoneFilled = "device-mobile"
    case tabletFilled = "device-tablet"
    case desktopFilled = "device-desktop"
    case inboxFilled = "inbox-filled"
    case settingsFilled = "settings-filled"
    case messageCircleFilled = "message-circle-filled"
}

extension Image {
    init(_ icon: Icon) { self.init(icon.rawValue) }
}

struct IconView: View {
    let icon: Icon
    var size: CGFloat = 20

    init(_ icon: Icon, size: CGFloat = 20) {
        self.icon = icon
        self.size = size
    }

    var body: some View {
        Image(icon).resizable().frame(width: size, height: size).accessibilityHidden(true)
    }
}
