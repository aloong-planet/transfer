import AloongPlanetUI
import SwiftUI

/// A file's kind by its extension, with the desktop's groups; a PDF apart from other text, as it has its own colour.
struct FileKind: Equatable {
    let icon: Icon
    let tone: Tone

    init(_ name: String) {
        (icon, tone) = switch (name as NSString).pathExtension.lowercased() {
        case "png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "svg": (.fileImage, Tone(name: "kindImage"))
        case "mp4", "mov", "avi", "mkv", "webm": (.fileVideo, Tone(name: "kindVideo"))
        case "mp3", "wav", "flac", "aac", "m4a": (.fileAudio, Tone(name: "kindAudio"))
        case "zip", "rar", "7z", "tar", "gz", "dmg", "pkg", "exe", "msi": (.fileArchive, Tone(name: "kindArchive"))
        case "xls", "xlsx", "csv": (.fileSheet, Tone(name: "kindSheet"))
        case "pdf": (.fileText, Tone(name: "kindPdf"))
        case "doc", "docx", "txt", "md", "rtf": (.fileText, Tone(name: "kindText"))
        default: (.file, Tone(name: "kindOther"))
        }
    }

    var isImage: Bool { icon == .fileImage }
}

/// A file's icon on a tile in the colour of its kind
struct FileTile: View {
    let name: String
    var size: CGFloat = 40
    /// A ring around it, done this far
    var progress: Double?

    var body: some View {
        let kind = FileKind(name)
        let corner = size * 0.3
        IconView(kind.icon, size: size * 0.52)
            .foregroundStyle(.onAccentSolid)
            .frame(width: size, height: size)
            .background(kind.tone.gradient, in: .rect(cornerRadius: corner))
            .overlay {
                if let progress { ProgressRing(shape: RoundedRectangle(cornerRadius: corner + 3.5), progress: progress).padding(-3.5) }
            }
    }
}
