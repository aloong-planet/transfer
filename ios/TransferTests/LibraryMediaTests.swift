import Foundation
import ImageIO
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import Transfer

// Gap: that the photo pickers hand videos over as the library stores them is not tested, since no test can drive
// PhotosPicker; it is checked on an iPhone by sending a video to a Mac and to a Windows computer.
struct LibraryMediaTests {

    private func picture(_ type: UTType, orientation: Int = 1, transparent: Bool = false) throws -> URL {
        try TestPicture.make(type, orientation: orientation, transparent: transparent, named: "\(UUID().uuidString).\(type.preferredFilenameExtension!)")
    }

    // ios-client::REQ-002/AC-02: a HEIC photo goes as a JPEG, turned as its EXIF says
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

    // ios-client::REQ-002/AC-02: a picture with transparency keeps it, and is stored upright
    @Test func aTransparentHEICGoesAsAnUprightPNG() throws {
        let heic = try picture(.heic, orientation: 6, transparent: true)
        let sent = try LibraryMedia.copyPhoto(heic)

        #expect(sent.pathExtension == "png")
        #expect(sent.deletingPathExtension().lastPathComponent == heic.deletingPathExtension().lastPathComponent)
        let content = try TestPicture.Content(sent)
        #expect(content.type == .png)
        #expect(content.width == 20 && content.height == 40)
        #expect(content.orientation == 1)
        #expect(content.colour(10, 5) == "clear")
        #expect(content.colour(10, 35) == "blue")
    }

    @Test(arguments: [UTType.jpeg, .png])
    func aJPEGOrPNGPhotoGoesAsItIs(_ type: UTType) throws {
        let original = try picture(type)
        let sent = try LibraryMedia.copyPhoto(original)

        #expect(sent.lastPathComponent == original.lastPathComponent)
        #expect(try Data(contentsOf: sent) == Data(contentsOf: original))
    }
}
