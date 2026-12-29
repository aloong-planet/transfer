import ImageIO
import UniformTypeIdentifiers

/// Photos and videos picked from the photo library, which the pickers hand over as the library stores them
/// (ios-client::REQ-002/AC-02), and pictures pasted from the clipboard (ios-client::REQ-008/AC-07).
enum LibraryMedia {
    /// Copies a picture, in a format the desktop shows: one that is no JPEG, PNG or GIF (a HEIC, say) as a JPEG, or as a
    /// PNG when it has transparency, which a JPEG would fill with black.
    static func copyPhoto(_ source: URL, named name: String? = nil) throws -> URL {
        let name = name ?? source.lastPathComponent
        guard let image = CGImageSourceCreateWithURL(source as CFURL, nil),
              let type = CGImageSourceGetType(image).flatMap({ UTType($0 as String) }),
              isConverted(type) else { return try OutgoingFiles.copy(of: source, named: name) }
        let properties = CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [CFString: Any] ?? [:]
        let format: UTType = properties[kCGImagePropertyHasAlpha] as? Bool == true ? .png : .jpeg
        return try OutgoingFiles.create(named: rename(name, to: format)) { target in
            guard let destination = CGImageDestinationCreateWithURL(target as CFURL, format.identifier as CFString, 1, nil) else {
                throw CocoaError(.fileWriteUnknown)
            }
            if format == .png {
                CGImageDestinationAddImage(destination, try upright(image, properties), nil)
            } else {
                // The EXIF data, its orientation included, goes with it
                CGImageDestinationAddImageFromSource(destination, image, 0, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
            }
            guard CGImageDestinationFinalize(destination) else { throw CocoaError(.fileWriteUnknown) }
        }
    }

    /// The name a photo of this type is expected to go under, before it is read: whether it has transparency, and so
    /// goes as a PNG, is known only then
    static func sentPhotoName(_ name: String, type: UTType?) -> String {
        guard let type, isConverted(type) else { return name }
        return rename(name, to: .jpeg)
    }

    private static func isConverted(_ type: UTType) -> Bool { ![UTType.jpeg, .png, .gif].contains(type) }

    private static func rename(_ name: String, to format: UTType) -> String {
        ((name as NSString).deletingPathExtension as NSString).appendingPathExtension(format.preferredFilenameExtension!) ?? name
    }

    /// The picture at its full size, turned by its EXIF orientation: the desktop reads the orientation of a JPEG only
    private static func upright(_ image: CGImageSource, _ properties: [CFString: Any]) throws -> CGImage {
        let sides = [kCGImagePropertyPixelWidth, kCGImagePropertyPixelHeight].compactMap { properties[$0] as? Int }
        let options = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: sides.max() ?? 0
        ] as CFDictionary
        guard let upright = CGImageSourceCreateThumbnailAtIndex(image, 0, options) else { throw CocoaError(.fileReadCorruptFile) }
        return upright
    }
}
