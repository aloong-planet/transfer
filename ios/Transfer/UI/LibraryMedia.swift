import ImageIO
import UniformTypeIdentifiers

/// Photos and videos picked from the photo library (ios-client::REQ-002/AC-02).
enum LibraryMedia {
    /// Whether the device gets videos as the library stores them (HEVC included) instead of converted to H.264,
    /// which takes as long as the video plays out. Only a Mac, the `deviceModel` Transfer for macOS states, is
    /// sure to play them; every other device, or one that states none, gets the converted ones.
    static func keepsStoredFormat(for model: String?) -> Bool { model == "macOS" }

    /// Copies a picked photo, as a JPEG when it is in a format other than JPEG, PNG or GIF (a HEIC, say), since the
    /// desktop shows a picture only for those. The EXIF data, its orientation included, goes with it.
    static func copyPhoto(_ source: URL) throws -> URL {
        guard let image = CGImageSourceCreateWithURL(source as CFURL, nil),
              let type = CGImageSourceGetType(image).flatMap({ UTType($0 as String) }),
              ![UTType.jpeg, .png, .gif].contains(type) else { return try OutgoingFiles.copy(of: source) }
        let name = source.deletingPathExtension().appendingPathExtension(UTType.jpeg.preferredFilenameExtension ?? "jpeg").lastPathComponent
        return try OutgoingFiles.create(named: name) { target in
            guard let destination = CGImageDestinationCreateWithURL(target as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
                throw CocoaError(.fileWriteUnknown)
            }
            CGImageDestinationAddImageFromSource(destination, image, 0, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
            guard CGImageDestinationFinalize(destination) else { throw CocoaError(.fileWriteUnknown) }
        }
    }
}
