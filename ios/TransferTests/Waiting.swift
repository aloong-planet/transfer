import Foundation
import Testing

/// Waits on the main actor until `done` holds, for at most ten seconds.
@MainActor
func until(_ what: String, _ done: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(10)
    while ContinuousClock.now < deadline {
        if done() { return }
        try await Task.sleep(for: .milliseconds(2))
    }
    Issue.record("timed out waiting for \(what)")
    throw CancellationError()
}

/// Lets every task that can run, run.
@MainActor
func settle() async throws { try await Task.sleep(for: .milliseconds(50)) }
