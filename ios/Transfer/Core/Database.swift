import Foundation
import SQLite3

/// A connection to an SQLite database, used by one thread at a time.
final class Database {
    struct Failure: Error {
        let code: Int32
        /// The file is not whole, or is no database
        var isDamage: Bool { [SQLITE_CORRUPT, SQLITE_NOTADB].contains(code & 0xff) }
    }

    enum Value {
        case text(String)
        case integer(Int64)
        case real(Double)
        case none

        init(_ text: String?) { self = text.map(Self.text) ?? .none }
        init(_ date: Date?) { self = date.map { .real($0.timeIntervalSinceReferenceDate) } ?? .none }
    }

    /// A row of a result, read by the number of the column
    struct Row {
        fileprivate let statement: OpaquePointer

        func text(_ column: Int32) -> String? {
            // By its length, as a text can hold a zero
            guard let start = sqlite3_column_text(statement, column) else { return nil }
            return String(decoding: UnsafeBufferPointer(start: start, count: Int(sqlite3_column_bytes(statement, column))), as: UTF8.self)
        }

        func integer(_ column: Int32) -> Int64? { isNull(column) ? nil : sqlite3_column_int64(statement, column) }
        func date(_ column: Int32) -> Date? {
            isNull(column) ? nil : Date(timeIntervalSinceReferenceDate: sqlite3_column_double(statement, column))
        }

        /// All columns as they are
        var values: [Value] {
            (0..<sqlite3_column_count(statement)).map { column in
                switch sqlite3_column_type(statement, column) {
                case SQLITE_INTEGER: .integer(sqlite3_column_int64(statement, column))
                case SQLITE_FLOAT: .real(sqlite3_column_double(statement, column))
                case SQLITE_TEXT: .init(text(column))
                default: .none
                }
            }
        }

        private func isNull(_ column: Int32) -> Bool { sqlite3_column_type(statement, column) == SQLITE_NULL }
    }

    private let handle: OpaquePointer
    private var statements: [String: OpaquePointer] = [:]

    init(_ path: String, readOnly: Bool = false) throws {
        var opened: OpaquePointer?
        let code = sqlite3_open_v2(path, &opened, readOnly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil)
        guard code == SQLITE_OK, let opened else {
            sqlite3_close_v2(opened)
            throw Failure(code: code)
        }
        handle = opened
        sqlite3_busy_timeout(handle, 1000)
    }

    deinit {
        statements.values.forEach { sqlite3_finalize($0) }
        sqlite3_close_v2(handle)
    }

    var isInTransaction: Bool { sqlite3_get_autocommit(handle) == 0 }
    /// The key of the row inserted last
    var lastRow: Int64 { sqlite3_last_insert_rowid(handle) }

    /// Runs a statement, and hands over the rows of its result until `read` returns false
    func run(_ sql: String, _ values: [Value] = [], _ read: (Row) -> Bool = { _ in true }) throws {
        let statement = try prepared(sql)
        defer {
            sqlite3_reset(statement)
            // Lets go of long texts
            sqlite3_clear_bindings(statement)
        }
        for (index, value) in values.enumerated() {
            let place = Int32(index + 1)
            let code = switch value {
            case .text(var text): text.withUTF8 { bytes in
                sqlite3_bind_text64(
                    statement, place, UnsafeRawPointer(bytes.baseAddress ?? UnsafePointer(Self.nothing)).assumingMemoryBound(to: CChar.self),
                    UInt64(bytes.count), Self.copies, UInt8(SQLITE_UTF8)
                )
            }
            case .integer(let number): sqlite3_bind_int64(statement, place, number)
            case .real(let number): sqlite3_bind_double(statement, place, number)
            case .none: sqlite3_bind_null(statement, place)
            }
            guard code == SQLITE_OK else { throw Failure(code: code) }
        }
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW: if !read(Row(statement: statement)) { return }
            case SQLITE_DONE: return
            case let code: throw Failure(code: code)
            }
        }
    }

    /// What `read` makes of each row of a statement's result
    func rows<T>(_ sql: String, _ values: [Value] = [], _ read: (Row) -> T?) throws -> [T] {
        var result: [T] = []
        try run(sql, values) { row in
            if let one = read(row) { result.append(one) }
            return true
        }
        return result
    }

    /// What `read` makes of the first row that it makes something of
    func first<T>(_ sql: String, _ values: [Value] = [], _ read: (Row) -> T?) throws -> T? {
        var result: T?
        try run(sql, values) { row in
            result = read(row)
            return result == nil
        }
        return result
    }

    private func prepared(_ sql: String) throws -> OpaquePointer {
        if let statement = statements[sql] { return statement }
        var statement: OpaquePointer?
        let code = sqlite3_prepare_v2(handle, sql, -1, &statement, nil)
        guard code == SQLITE_OK, let statement else { throw Failure(code: code) }
        statements[sql] = statement
        return statement
    }

    /// Tells SQLite to copy a text, which is gone after the call
    private static let copies = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    /// Where an empty text starts: without an address it would be stored as none
    private static let nothing: UnsafeMutablePointer<UInt8> = {
        let byte = UnsafeMutablePointer<UInt8>.allocate(capacity: 1)
        byte.pointee = 0
        return byte
    }()
}
