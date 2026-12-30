import Foundation
import Testing
@testable import Transfer

struct ActivityUnitsTests {
    @Test func followsTheBytes() {
        var units = ActivityUnits()
        units.tick(fraction: 0.5)
        #expect(units.completed == 4_500)
        units.tick(fraction: 1)
        #expect(units.completed == 9_000)
    }

    /// iOS ends a task that reports nothing new for about 30 seconds, and a peer's user may take 5 minutes to answer
    @Test func movesWhileNothingArrives() {
        var units = ActivityUnits()
        for _ in 0..<360 {
            let before = units.completed
            units.tick(fraction: 0)
            #expect(units.completed > before)
        }
        #expect(units.completed < ActivityUnits.total / 20)
    }

    @Test func neverGoesBackWhenMoreFilesJoinAndNeverFinishesByItself() {
        var units = ActivityUnits()
        units.tick(fraction: 0.8)
        units.tick(fraction: 0.2)
        #expect(units.completed == 7_201)
        for _ in 0..<5_000 { units.tick(fraction: 1) }
        #expect(units.completed < ActivityUnits.total)
    }
}

@MainActor
struct BatchTests {
    private func file(_ size: Int64, _ status: Message.Status) -> Message {
        Message(direction: .sent, peer: "p", content: .file(name: "f", size: size, path: nil), status: status)
    }

    private func batch(_ messages: [Message], _ progress: [UUID: Double] = [:]) -> TransferBatch {
        let files = messages.map { ($0.id, TransferBatch.File($0)!) }
        return TransferBatch(files: Dictionary(uniqueKeysWithValues: files), progress: progress)
    }

    @Test func weighsFilesBySize() {
        let done = file(100, .done), running = file(300, .transferring)
        let state = batch([done, running], [running.id: 0.5])
        #expect(state.fraction == 0.625)
        #expect(state.remaining == 1)
        #expect(!state.hasFailed)
    }

    @Test func countsFailuresAsOverAndADeclineAsNoFailure() {
        #expect(batch([file(1, .declined)]).hasFailed == false)
        let failed = batch([file(1, .failed(.network)), file(0, .receiveFailed(.interrupted))])
        #expect(failed.hasFailed)
        #expect(failed.remaining == 0)
        #expect(failed.fraction == 1)
        #expect(batch([]).fraction == 0)
    }
}
