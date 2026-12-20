import ImageIO
import UniformTypeIdentifiers

/// Photos and videos picked from the photo library, which the pickers hand over as the library stores them
/// (ios-client::REQ-002/AC-02).
enum LibraryMedia {
    /// Copies a picked photo, as a JPEG when it is in a format other than JPEG, PNG or GIF (a HEIC, say), so the
    /// desktop gets a picture in a format it shows. The EXIF data, its orientation included, goes with it.
    static func copyPhoto(_ source: URL) throws -> URL {
        guard let image = CGImageSourceCreateWithURL(source as CFURL, nil),
              let type = CGImageSourceGetType(image).flatMap({ UTType($0 as String) }),
              goesAsJPEG(type) else { return try OutgoingFiles.copy(of: source) }
        let name = sentPhotoName(source.lastPathComponent, type: type)
        return try OutgoingFiles.create(named: name) { target in
            guard let destination = CGImageDestinationCreateWithURL(target as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
                throw CocoaError(.fileWriteUnknown)
            }
            CGImageDestinationAddImageFromSource(destination, image, 0, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
            guard CGImageDestinationFinalize(destination) else { throw CocoaError(.fileWriteUnknown) }
        }
    }

    /// The name a photo of this type goes under: a JPEG's in place of any other format but PNG and GIF
    static func sentPhotoName(_ name: String, type: UTType?) -> String {
        guard let type, goesAsJPEG(type) else { return name }
        return ((name as NSString).deletingPathExtension as NSString).appendingPathExtension(UTType.jpeg.preferredFilenameExtension ?? "jpeg") ?? name
    }

    private static func goesAsJPEG(_ type: UTType) -> Bool { ![UTType.jpeg, .png, .gif].contains(type) }
}
