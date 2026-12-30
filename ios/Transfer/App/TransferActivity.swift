import BackgroundTasks

/// The progress that iOS is told. iOS ends a task whose progress stands still for about 30 seconds, also while the other
/// side's user is deciding, so every tick moves it a little. A transfer that is really stuck ends by its own idle
/// timeout (ADR-0020).
struct ActivityUnits {
    static let total: Int64 = 10_000
    private static let transferred = 9_000.0
    private(set) var completed: Int64 = 0

    mutating func tick(fraction: Double) {
        completed = min(Self.total - 1, max(completed + 1, Int64(fraction * Self.transferred)))
    }
}

/// The files that one activity covers, as they stand
struct TransferBatch {
    var fraction = 0.0
    var remaining = 0
    var hasFailed = false

    /// A file as far as it counts here
    struct File {
        let size: Int64
        let isUnfinished: Bool
        let hasFailed: Bool

        init?(_ message: Message) {
            guard case .file(_, let size, _) = message.content else { return nil }
            (self.size, isUnfinished) = (size, message.isUnfinished)
            hasFailed = switch message.status {
            case .failed, .receiveFailed: true
            default: false
            }
        }
    }

    init(files: [UUID: File], progress: [UUID: Double]) {
        var (total, moved) = (0.0, 0.0)
        for (id, file) in files {
            // An empty file counts too
            let weight = Double(max(file.size, 1))
            total += weight
            moved += weight * (file.isUnfinished ? progress[id] ?? 0 : 1)
            if file.isUnfinished { remaining += 1 }
            if file.hasFailed { hasFailed = true }
        }
        if total > 0 { fraction = moved / total }
    }
}

/// What keeps the app running in the background while files go over
@MainActor
protocol BackgroundActivity: AnyObject {
    /// iOS or the user ended it before the transfers were over
    var onExpired: (() -> Void)? { get set }
    /// iOS keeps the app running
    var isRunning: Bool { get }
    func begin()
    func end()
}

/// Keeps the app running in the background while files go over, with the progress iOS shows for it (iOS 26 and later).
/// It can only begin in the foreground, so one activity covers everything until no transfer is left (ADR-0027).
@MainActor
final class TransferActivity: BackgroundActivity {
    /// iOS or the user ended it before the transfers were over
    var onExpired: (() -> Void)?
    /// iOS keeps the app running
    var isRunning: Bool { task != nil }

    private let state: () -> TransferBatch
    private var identifier: String?
    private var task: BGTask?
    private var reporting: Task<Void, Never>?

    init(state: @escaping () -> TransferBatch) {
        self.state = state
    }

    func begin() {
        guard #available(iOS 26, *), identifier == nil else { return }
        // Every activity needs an identifier of its own: registering one twice ends the app
        let identifier = "\(Bundle.main.bundleIdentifier ?? "").transfer.\(UUID().uuidString)"
        let registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) { [weak self] task in
            MainActor.assumeIsolated {
                guard let self, let task = task as? BGContinuedProcessingTask, self.identifier == identifier else {
                    return task.setTaskCompleted(success: true)
                }
                self.run(task)
            }
        }
        guard registered else { return }
        self.identifier = identifier
        let request = BGContinuedProcessingTaskRequest(
            identifier: identifier, title: String(localized: "activity.title"), subtitle: Self.subtitle(state())
        )
        Task {
            do { try await Self.submit(request) } catch {
                // Without it the app still has the short time iOS gives every app
                if self.identifier == identifier, task == nil { self.identifier = nil }
            }
        }
    }

    func end() {
        guard let identifier else { return }
        self.identifier = nil
        guard let task else { return BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier) }
        let success = !state().hasFailed
        stopReporting()
        if #available(iOS 26, *), success, let task = task as? BGContinuedProcessingTask {
            task.progress.completedUnitCount = task.progress.totalUnitCount
        }
        task.setTaskCompleted(success: success)
    }

    @available(iOS 26, *)
    private func run(_ task: BGContinuedProcessingTask) {
        self.task = task
        task.progress.totalUnitCount = ActivityUnits.total
        task.expirationHandler = { [weak self] in
            Task { @MainActor in
                task.setTaskCompleted(success: false)
                guard let self, self.task === task else { return }
                self.identifier = nil
                self.stopReporting()
                self.onExpired?()
            }
        }
        reporting = Task { [weak self] in
            var units = ActivityUnits()
            var shown = ""
            while !Task.isCancelled, let self {
                let state = state()
                units.tick(fraction: state.fraction)
                task.progress.completedUnitCount = units.completed
                let subtitle = Self.subtitle(state)
                if subtitle != shown { task.updateTitle(task.title, subtitle: subtitle) }
                shown = subtitle
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    private func stopReporting() {
        reporting?.cancel()
        reporting = nil
        task = nil
    }

    private static func subtitle(_ state: TransferBatch) -> String {
        String(localized: "activity.remaining \(state.remaining)")
    }

    /// Off the main thread, which submitting can block
    @available(iOS 26, *)
    private nonisolated static func submit(_ request: BGContinuedProcessingTaskRequest) async throws {
        if #available(iOS 27, *) {
            try await BGTaskScheduler.shared.submitTaskRequest(request)
        } else {
            try BGTaskScheduler.shared.submit(request)
        }
    }
}
