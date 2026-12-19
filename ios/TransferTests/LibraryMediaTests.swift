import Foundation
import ImageIO
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import Transfer

// Gap: which encoding the photo picker is given for which conversation is not tested, since no test can drive
// PhotosPicker; it is checked on an iPhone by sending a video to a Mac and to a Windows computer.
struct LibraryMediaTests {
    // ios-client::REQ-002/AC-02: only a Mac gets the library's own formats
    @Test(arguments: [("macOS", true), ("Windows", false), ("Linux", false), (nil, false), ("iPhone 15 Pro", false)] as [(String?, Bool)])
    func onlyAMacGetsVideosAsStored(_ model: String?, _ keeps: Bool) {
        #expect(LibraryMedia.keepsStoredFormat(for: model) == keeps)
    }

    private func picture(_ type: UTType, orientation: Int = 1) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).\(type.preferredFilenameExtension!)")
        let image = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 20), format: {
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            return format
        }()).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 40, height: 20))
        }
        let target = try #require(CGImageDestinationCreateWithURL(url as CFURL, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(target, image.cgImage!, [kCGImagePropertyOrientation: orientation] as CFDictionary)
        try #require(CGImageDestinationFinalize(target))
        return url
    }

    // ios-client::REQ-002/AC-02: a photo to a Mac still goes as a JPEG, turned as its EXIF says
    @Test func aHEICPhotoGoesAsAJPEGKeepingItsOrientation() throws {
        let heic = try picture(.heic, orientation: 6)
        let sent = try LibraryMedia.copyPhoto(heic)

        let source = try #require(CGImageSourceCreateWithURL(sent as CFURL, nil))
        #expect(CGImageSourceGetType(source) as String? == UTType.jpeg.identifier)
        #expect(sent.pathExtension == "jpeg")
        #expect(sent.deletingPathExtension().lastPathComponent == heic.deletingPathExtension().lastPathComponent)
        let properties = try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        #expect(properties[kCGImagePropertyPixelWidth] as? Int == 40)
        #expect(properties[kCGImagePropertyPixelHeight] as? Int == 20)
        #expect(properties[kCGImagePropertyOrientation] as? Int == 6)
    }

    @Test(arguments: [UTType.jpeg, .png])
    func aJPEGOrPNGPhotoGoesAsItIs(_ type: UTType) throws {
        let original = try picture(type)
        let sent = try LibraryMedia.copyPhoto(original)

        #expect(sent.lastPathComponent == original.lastPathComponent)
        #expect(try Data(contentsOf: sent) == Data(contentsOf: original))
    }
}
