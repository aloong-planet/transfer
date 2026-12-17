import Foundation
import UniformTypeIdentifiers

/// The phone's model, as in "iPhone 15 Pro". iOS tells an app only the model's code ("iPhone16,1") and, since iOS 16,
/// the name "iPhone" whatever the owner called it. The name comes from the system's own type declarations, so models
/// newer than this app are known as soon as their iOS is. Apple does not document that use: nil has to be expected.
enum PhoneModel {
    static var name: String? { name(ofCode: code) }

    static func name(ofCode code: String) -> String? {
        UTType(tag: code, tagClass: UTTagClass(rawValue: "com.apple.device-model-code"), conformingTo: nil)?.localizedDescription
    }

    private static var code: String {
        // A simulator reports the Mac's processor instead
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return simulated }
        var system = utsname()
        uname(&system)
        return withUnsafeBytes(of: &system.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }
}
