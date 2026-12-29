import ImageIO
import UIKit
import UniformTypeIdentifiers

/// What the system clipboard holds, told apart into files and text, and pictures put on it.
enum Clipboard {
    /// The copied files and pictures. Copied text, styled text and links are none.
    static func files(in providers: [NSItemProvider]) -> [NSItemProvider] { providers.filter(isFile) }

    private static func isFile(_ provider: NSItemProvider) -> Bool {
        // The Files app offers the file itself, which tells a copied .txt file from copied text
        if !provider.registeredContentTypesForOpenInPlace.isEmpty { return true }
        // Types come richest first: a picture may carry its address as well, and styled text a picture of itself
        for type in provider.registeredContentTypes {
            if [.image, .audiovisualContent, .pdf].contains(where: type.conforms(to:)) { return true }
            if [.text, .url].contains(where: type.conforms(to:)) { return false }
        }
        return provider.suggestedName != nil
    }

    /// The picture in `url` in a format other apps can paste, or nil when it cannot be read.
    static func pasteboardItem(forImageAt url: URL) -> [String: Data]? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let type = CGImageSourceGetType(source).flatMap({ UTType($0 as String) }) else { return nil }
        if type == .jpeg || type == .png { return (try? Data(contentsOf: url)).map { [type.identifier: $0] } }
        guard let image = UIImage(contentsOfFile: url.path), let alpha = image.cgImage?.alphaInfo else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = [.none, .noneSkipFirst, .noneSkipLast].contains(alpha)
        // Drawing turns the picture by the orientation in its EXIF data
        let renderer = UIGraphicsImageRenderer(size: image.size, format: format)
        let draw = { (_: UIGraphicsImageRendererContext) in image.draw(at: .zero) }
        return format.opaque
            ? [UTType.jpeg.identifier: renderer.jpegData(withCompressionQuality: 0.95, actions: draw)]
            : [UTType.png.identifier: renderer.pngData(actions: draw)]
    }
}

extension OutgoingFiles {
    /// Copies a file picked or pasted from the Files app.
    static func copyDocument(_ source: URL) throws -> URL {
        let scoped = source.startAccessingSecurityScopedResource()
        defer { if scoped { source.stopAccessingSecurityScopedResource() } }
        // Coordinated, so a file still in iCloud is downloaded first
        var copied: Result<URL, Error> = .failure(CocoaError(.fileReadUnknown))
        var failure: NSError?
        NSFileCoordinator().coordinate(readingItemAt: source, error: &failure) { url in
            copied = Result { try copy(of: url) }
        }
        if let failure { throw failure }
        return try copied.get()
    }

    /// Copies a file or picture from the clipboard, a picture in a format the desktop shows (ios-client::REQ-008/AC-07).
    static func copy(of provider: NSItemProvider) async throws -> URL {
        // A folder has no data, and the app sends files only
        let types = provider.registeredContentTypesForOpenInPlace + provider.registeredContentTypes
        guard let type = types.first(where: { $0.conforms(to: .data) && !$0.conforms(to: .url) }) else {
            throw CocoaError(.fileReadUnknown)
        }
        let isNameless = provider.suggestedName == nil
        // What was copied in the Files app is a file, which always has a name, and goes as it is
        let isPicture = type.conforms(to: .image) && (isNameless || provider.registeredContentTypesForOpenInPlace.isEmpty)
        return try await withCheckedThrowingContinuation { done in
            // The file is gone once the handler returns
            _ = provider.loadFileRepresentation(for: type, openInPlace: true) { url, inPlace, error in
                done.resume(with: Result {
                    guard let url else { throw error ?? CocoaError(.fileReadUnknown) }
                    if inPlace { return try copyDocument(url) }
                    var name = url.lastPathComponent
                    if isNameless, type.conforms(to: .image) {
                        let stamp = Int(Date().timeIntervalSince1970 * 1000)
                        name = "\(String(localized: "file.imagePrefix"))_\(stamp).\(url.pathExtension)"
                    }
                    return isPicture ? try LibraryMedia.copyPhoto(url, named: name) : try copy(of: url, named: name)
                })
            }
        }
    }
}
