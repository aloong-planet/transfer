import Foundation

/// Makes a file name received from a peer safe to create in the receive folder (same rules as src/shared/safe-name.ts).
func sanitizeFileName(_ raw: String, fallback: String = "file") -> String {
    // Both separators count, whichever system the name came from
    let last = raw.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
    let forbidden = Set<Unicode.Scalar>("<>:\"/\\|?*".unicodeScalars)
    var scalars = String.UnicodeScalarView()
    scalars.append(contentsOf: last.unicodeScalars.filter { $0.value >= 0x20 && !forbidden.contains($0) })
    var name = String(scalars)
    while let c = name.last, c == "." || c == " " { name.removeLast() }
    name = name.trimmingCharacters(in: .whitespaces)
    // A leading dot would hide the file in the Files app
    while name.hasPrefix(".") { name.removeFirst() }
    return name.isEmpty ? fallback : name
}

/// Creates an empty file named `name`, or `name (1)`, `name (2)`… when taken, and returns its URL. Creation is
/// exclusive, so two uploads of the same name that arrive together get different files.
func reserveFile(named name: String, in directory: URL) throws -> URL {
    let ext = (name as NSString).pathExtension
    let stem = (name as NSString).deletingPathExtension
    var index = 0
    while true {
        let candidate = index == 0 ? name : (ext.isEmpty ? "\(stem) (\(index))" : "\(stem) (\(index)).\(ext)")
        let url = directory.appendingPathComponent(candidate)
        let fd = open(url.path, O_CREAT | O_EXCL | O_WRONLY, 0o644)
        if fd >= 0 {
            close(fd)
            return url
        }
        guard errno == EEXIST else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        index += 1
    }
}
