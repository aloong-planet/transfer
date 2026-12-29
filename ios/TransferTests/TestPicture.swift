import ImageIO
import Testing
import UIKit
import UniformTypeIdentifiers

enum TestPicture {
    /// A 40 × 20 picture, red on the left and blue on the right, stored with the given EXIF orientation. With
    /// `transparent`, the left half is see-through instead of red.
    static func make(_ type: UTType, orientation: Int = 1, transparent: Bool = false, named name: String = UUID().uuidString) throws -> URL {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = !transparent
        let image = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 20), format: format).image { context in
            if !transparent {
                UIColor.red.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 20, height: 20))
            }
            UIColor.blue.setFill()
            context.fill(CGRect(x: 20, y: 0, width: 20, height: 20))
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(name)
        let target = try #require(CGImageDestinationCreateWithURL(url as CFURL, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(target, image.cgImage!, [kCGImagePropertyOrientation: orientation] as CFDictionary)
        try #require(CGImageDestinationFinalize(target))
        return url
    }

    /// What a picture file holds: its format, and its pixels as they are stored
    struct Content {
        let type: UTType
        let width: Int, height: Int
        let orientation: Int
        private let pixels: [UInt8]

        init(_ url: URL) throws {
            let source = try #require(CGImageSourceCreateWithURL(url as CFURL, nil))
            type = try #require(CGImageSourceGetType(source).flatMap { UTType($0 as String) })
            let properties = try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
            orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
            let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
            (width, height) = (image.width, image.height)
            var bytes = [UInt8](repeating: 0, count: width * height * 4)
            let context = try #require(CGContext(
                data: &bytes, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ))
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            pixels = bytes
        }

        /// "red", "blue", "clear" or "other"; "outside" where the picture has no pixel
        func colour(_ x: Int, _ y: Int) -> String {
            guard x < width, y < height else { return "outside" }
            let pixel = pixels[(y * width + x) * 4..<(y * width + x) * 4 + 4].map(Int.init)
            if pixel[3] < 20 { return "clear" }
            if pixel[3] > 235, pixel[0] > 180, pixel[1] < 80, pixel[2] < 80 { return "red" }
            if pixel[3] > 235, pixel[2] > 180, pixel[0] < 80, pixel[1] < 80 { return "blue" }
            return "other"
        }
    }
}
