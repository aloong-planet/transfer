import Foundation
import SQLite3
@testable import Transfer

/// The disk under the databases of one folder, which can be full. It stands between SQLite and the files; the databases of
/// other folders do not notice it.
final class TestDisk: @unchecked Sendable {
    private struct File {
        let disk: TestDisk
        let name: String
        let methods: sqlite3_io_methods
    }

    private static let lock = NSRecursiveLock()
    nonisolated(unsafe) private static var disks: [String: TestDisk] = [:]
    nonisolated(unsafe) private static var files: [UnsafeMutablePointer<sqlite3_file>: File] = [:]
    nonisolated(unsafe) private static let system = sqlite3_vfs_find(nil)!

    /// Nothing more can be written
    var isFull = false
    /// What SQLite learns when there is no room for the file that connections share: that depends on how full a disk is
    var noRoomToShare = SQLITE_IOERR | 19 << 8
    /// The next read fails
    var failsToRead = false
    /// The files that hold something a phone losing power would lose
    private(set) var unsynced: Set<String> = []

    init(under storage: Storage) {
        _ = Self.installed
        Self.lock.withLock { Self.disks[storage.folder.lastPathComponent] = self }
    }

    private static func file(_ file: UnsafeMutablePointer<sqlite3_file>?) -> File { lock.withLock { files[file!]! } }

    private static let installed: Void = {
        let vfs = UnsafeMutablePointer<sqlite3_vfs>.allocate(capacity: 1)
        vfs.initialize(to: system.pointee)
        vfs.pointee.zName = UnsafePointer(strdup("test"))
        vfs.pointee.xOpen = { _, path, file, flags, opened in
            let code = TestDisk.system.pointee.xOpen(TestDisk.system, path, file, flags, opened)
            if code == SQLITE_OK, let path, let file { TestDisk.stand(before: file, URL(fileURLWithPath: String(cString: path))) }
            return code
        }
        sqlite3_vfs_register(vfs, 1)
    }()

    private static func stand(before file: UnsafeMutablePointer<sqlite3_file>, _ url: URL) {
        lock.withLock {
            guard let disk = disks[url.deletingLastPathComponent().lastPathComponent], let methods = file.pointee.pMethods else { return }
            files[file] = File(disk: disk, name: url.lastPathComponent, methods: methods.pointee)
            // Stays for as long as the tests run
            let own = UnsafeMutablePointer<sqlite3_io_methods>.allocate(capacity: 1)
            own.initialize(to: methods.pointee)
            own.pointee.xWrite = { file, bytes, count, offset in
                let under = TestDisk.file(file)
                guard !under.disk.isFull else { return SQLITE_FULL }
                _ = TestDisk.lock.withLock { under.disk.unsynced.insert(under.name) }
                return under.methods.xWrite(file, bytes, count, offset)
            }
            own.pointee.xRead = { file, bytes, count, offset in
                let under = TestDisk.file(file)
                guard !under.disk.failsToRead else {
                    under.disk.failsToRead = false
                    return SQLITE_IOERR | 1 << 8
                }
                return under.methods.xRead(file, bytes, count, offset)
            }
            own.pointee.xSync = { file, flags in
                let under = TestDisk.file(file)
                if flags & 0xf == SQLITE_SYNC_FULL { _ = TestDisk.lock.withLock { under.disk.unsynced.remove(under.name) } }
                return under.methods.xSync(file, flags)
            }
            // The file that connections share
            own.pointee.xShmMap = { file, region, size, extends, mapped in
                let under = TestDisk.file(file)
                let code = under.methods.xShmMap(file, region, size, under.disk.isFull ? 0 : extends, mapped)
                return code == SQLITE_OK && extends != 0 && mapped?.pointee == nil ? under.disk.noRoomToShare : code
            }
            own.pointee.xClose = { file in
                let under = TestDisk.file(file)
                _ = TestDisk.lock.withLock { TestDisk.files.removeValue(forKey: file!) }
                return under.methods.xClose(file)
            }
            file.pointee.pMethods = UnsafePointer(own)
        }
    }
}
