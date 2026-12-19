import CryptoKit
import Foundation
import Security

/// This phone's identity on the LAN: an EC P-256 key with a self-signed certificate. The certificate's SHA-256 is the
/// device's fingerprint (ADR-0002), which peers pin (ADR-0004). Both live in the keychain, so the phone stays the same
/// device across updates and reinstalls.
struct Identity {
    let secIdentity: SecIdentity
    let fingerprint: String

    private static let label = "Transfer LAN identity"
    private static let tag = Data("com.aloongplanet.transfer.ios.identity".utf8)

    static func loadOrCreate() throws -> Identity {
        try loadOrCreate(tag: tag, label: label)
    }

    /// An identity of its own under another keychain tag and label, such as a test's stand-in for a peer
    static func loadOrCreate(tag: Data, label: String) throws -> Identity {
        if let existing = try load(tag) { return existing }
        // A key without its certificate is left over from an interrupted creation
        SecItemDelete([kSecClass: kSecClassKey, kSecAttrApplicationTag: tag] as CFDictionary)
        SecItemDelete([kSecClass: kSecClassCertificate, kSecAttrLabel: label] as CFDictionary)
        try create(tag, label)
        guard let created = try load(tag) else { throw IdentityError.keychain(errSecItemNotFound) }
        return created
    }

    private static func load(_ tag: Data) throws -> Identity? {
        var result: CFTypeRef?
        let status = SecItemCopyMatching([
            kSecClass: kSecClassIdentity,
            kSecAttrApplicationTag: tag,
            kSecReturnRef: true
        ] as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let result else { throw IdentityError.keychain(status) }
        let identity = result as! SecIdentity
        var certificate: SecCertificate?
        let copied = SecIdentityCopyCertificate(identity, &certificate)
        guard copied == errSecSuccess, let certificate else { throw IdentityError.keychain(copied) }
        return Identity(secIdentity: identity, fingerprint: fingerprint(of: certificate))
    }

    private static func create(_ tag: Data, _ label: String) throws {
        var error: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey([
            kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits: 256,
            kSecPrivateKeyAttrs: [
                kSecAttrIsPermanent: true,
                kSecAttrApplicationTag: tag,
                kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            ] as [CFString: Any]
        ] as CFDictionary, &error) else { throw error!.takeRetainedValue() }

        let der = try SelfSignedCertificate.make(commonName: "Transfer", key: key)
        guard let certificate = SecCertificateCreateWithData(nil, der as CFData) else {
            throw IdentityError.invalidCertificate
        }
        let status = SecItemAdd([
            kSecClass: kSecClassCertificate,
            kSecValueRef: certificate,
            kSecAttrLabel: label,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ] as CFDictionary, nil)
        guard status == errSecSuccess || status == errSecDuplicateItem else { throw IdentityError.keychain(status) }
    }

    /// SHA-256 of the whole DER certificate as colon-separated upper-case hex. The desktop compares it as text with
    /// Node's `fingerprint256`, so the spelling is part of the contract.
    static func fingerprint(of certificate: SecCertificate) -> String {
        SHA256.hash(data: SecCertificateCopyData(certificate) as Data)
            .map { String(format: "%02X", $0) }
            .joined(separator: ":")
    }
}

enum IdentityError: Error {
    case keychain(OSStatus)
    case invalidCertificate
}

/// The smallest X.509 certificate a TLS server needs. iOS has no API that creates one.
enum SelfSignedCertificate {
    static func make(commonName: String, key: SecKey, now: Date = Date()) throws -> Data {
        var error: Unmanaged<CFError>?
        guard let publicKey = SecKeyCopyPublicKey(key),
              let point = SecKeyCopyExternalRepresentation(publicKey, &error) as Data?
        else { throw IdentityError.invalidCertificate }

        let ecdsaWithSHA256 = sequence([0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02])
        let ecPublicKey: [UInt8] = [0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01]
        let prime256v1: [UInt8] = [0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07]
        let commonNameOID: [UInt8] = [0x06, 0x03, 0x55, 0x04, 0x03]

        // Positive and without a leading zero byte
        var serial = (0..<16).map { _ in UInt8.random(in: 0...255) }
        serial[0] = (serial[0] & 0x7F) | 0x40

        let name = sequence(tlv(0x31, sequence(commonNameOID + tlv(0x0C, Array(commonName.utf8)))))
        // A day back, so a peer whose clock runs behind does not see a certificate from the future
        let notBefore = now.addingTimeInterval(-86_400)
        let notAfter = now.addingTimeInterval(3650 * 86_400)
        let tbs = sequence(
            tlv(0xA0, tlv(0x02, [0x02])) // version 3
                + tlv(0x02, serial)
                + ecdsaWithSHA256
                + name
                + sequence(time(notBefore) + time(notAfter))
                + name
                + sequence(sequence(ecPublicKey + prime256v1) + tlv(0x03, [0x00] + [UInt8](point)))
        )
        guard let signature = SecKeyCreateSignature(
            key, .ecdsaSignatureMessageX962SHA256, Data(tbs) as CFData, &error
        ) as Data? else { throw error!.takeRetainedValue() }
        return Data(sequence(tbs + ecdsaWithSHA256 + tlv(0x03, [0x00] + [UInt8](signature))))
    }

    private static func sequence(_ content: [UInt8]) -> [UInt8] { tlv(0x30, content) }

    private static func tlv(_ tag: UInt8, _ content: [UInt8]) -> [UInt8] {
        if content.count < 0x80 { return [tag, UInt8(content.count)] + content }
        if content.count < 0x100 { return [tag, 0x81, UInt8(content.count)] + content }
        return [tag, 0x82, UInt8(content.count >> 8), UInt8(content.count & 0xFF)] + content
    }

    /// UTCTime, or GeneralizedTime from 2050 on as X.509 requires
    private static func time(_ date: Date) -> [UInt8] {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyyMMddHHmmss'Z'"
        let text = formatter.string(from: date)
        return text < "2050" ? tlv(0x17, Array(text.dropFirst(2).utf8)) : tlv(0x18, Array(text.utf8))
    }
}
