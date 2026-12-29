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
    /// The ring around it
    enum Ring: Equatable {
        /// Done this far
        case moving(Double)
        /// Stopped at this point
        case waiting(Double)
        /// Under way, no telling how far
        case busy
    }

    var ring: Ring?

    var body: some View {
        let kind = FileKind(name)
        let corner = size * 0.3
        IconView(kind.icon, size: size * 0.52)
            .foregroundStyle(.onAccentSolid)
            .frame(width: size, height: size)
            .background(kind.tone.gradient, in: .rect(cornerRadius: corner))
            .overlay {
                let outline = RoundedRectangle(cornerRadius: corner + 3.5)
                Group {
                    switch ring {
                    case .moving(let done): ProgressRing(shape: outline, progress: done)
                    case .waiting(let done): ProgressRing(shape: outline, progress: done, isStill: true)
                    case .busy: BusyRing(shape: outline)
                    case nil: EmptyView()
                    }
                }
                .padding(-3.5)
            }
    }
}

/// A piece that runs along the edge of a shape for as long as the view is there. It stands still where the user wants
/// less motion.
private struct BusyRing<S: Shape>: View {
    private static var length: Double { 0.22 }

    let shape: S
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(paused: reduceMotion)) { time in
            let start = reduceMotion ? 0 : (time.date.timeIntervalSinceReferenceDate / 1.3).truncatingRemainder(dividingBy: 1)
            ZStack {
                shape.stroke(.ringTrack, lineWidth: 3)
                piece(from: start, to: min(start + Self.length, 1))
                // What runs past the end of the outline goes on at its beginning
                if start + Self.length > 1 { piece(from: 0, to: start + Self.length - 1) }
            }
        }
        .accessibilityHidden(true)
    }

    private func piece(from start: Double, to end: Double) -> some View {
        shape.trim(from: start, to: end).stroke(.ringDone, style: StrokeStyle(lineWidth: 3, lineCap: .round))
    }
}
