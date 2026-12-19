import Network
import Observation
import UIKit

/// The running app: who is around, what was said, and the transfers in progress.
@MainActor
@Observable
final class AppModel: PeerServerDelegate {
    struct IncomingRequest: Identifiable {
        let id: String
        let sender: String
        let fileNames: [String]
        let totalSize: Int64
    }

    private(set) var devices: [Device] = []
    private(set) var messages: [Message] = []
    /// Message id -> fraction, for the transfers in progress
    private(set) var progress: [UUID: Double] = [:]
    private(set) var incoming: IncomingRequest?
    /// Set when the identity or the server could not be set up; nothing works then
    private(set) var startupFailed = false
    /// The conversation a tapped notification asks for
    var requestedPeer: String?
    /// The conversation on screen, whose messages count as read
    var openPeer: String? {
        didSet { if let openPeer { markRead(openPeer) } }
    }

    var deviceName: String {
        didSet { UserDefaults.standard.set(deviceName, forKey: "deviceName") }
    }
    /// The user has not named this phone yet and has not been asked to
    private(set) var asksForName: Bool
    var autoAccept: Bool {
        didSet { UserDefaults.standard.set(autoAccept, forKey: "autoAccept") }
    }

    @ObservationIgnored private let storage = Storage()
    /// Off in tests: an announcement reaches everyone on the LAN, the user's own devices included
    @ObservationIgnored private let usesMulticast: Bool
    @ObservationIgnored private let client = PeerClient()
    @ObservationIgnored private let peerServer = PeerServer(receiveDirectory: AppFolders.received)
    @ObservationIgnored private var identity: Identity?
    @ObservationIgnored private var httpServer: HTTPServer?
    @ObservationIgnored private var multicast: MulticastDiscovery?
    @ObservationIgnored private var pathMonitor: NWPathMonitor?
    @ObservationIgnored private var heartbeat: Task<Void, Never>?
    @ObservationIgnored private var starting: Task<Void, Never>?
    @ObservationIgnored private var port = LocalSend.defaultPort
    @ObservationIgnored private var probing: Set<String> = []
    @ObservationIgnored private var answer: ((Bool, Message.Status) -> Void)?
    /// "session/file" -> message, for the files being received
    @ObservationIgnored private var receiving: [String: UUID] = [:]
    @ObservationIgnored private lazy var lanes = SendLanes(
        resolve: { [weak self] peer in
            self?.device(peer).map {
                SendLanes.Peer(address: PeerAddress(host: $0.address, port: $0.port), takesTextsAlongsideFiles: $0.takesTextsAlongsideFiles)
            }
        },
        sendText: { [weak self, client] text, peer, address in
            guard let own = self?.selfInfo else { throw SendFailure.offline }
            try await client.sendText(text, to: address, fingerprint: peer, as: own)
        },
        sendFiles: { [weak self, client] files, peer, address, answered in
            guard let own = self?.selfInfo else { throw SendFailure.offline }
            try await client.sendFiles(files, to: address, fingerprint: peer, as: own, answered: answered) { fileId, fraction in
                Task { @MainActor in self?.sendProgress(fileId, fraction) }
            }
        }
    )
    @ObservationIgnored private var sendsInProgress = 0
    @ObservationIgnored private var background: UIBackgroundTaskIdentifier = .invalid
    @ObservationIgnored private var inForeground = false
    @ObservationIgnored private lazy var activity = TransferActivity { [weak self] in
        guard let self else { return TransferBatch(messages: [], progress: [:]) }
        return TransferBatch(messages: messages.filter { self.batch.contains($0.id) }, progress: progress)
    }
    /// The files moved since a transfer was last begun with none under way
    @ObservationIgnored private var batch: Set<UUID> = []
    @ObservationIgnored private var lingering: Task<Void, Never>?
    @ObservationIgnored private let notifier = Notifier()
    @ObservationIgnored private var saveTask: Task<Void, Never>?

    init(usesMulticast: Bool = true) {
        self.usesMulticast = usesMulticast
        let defaults = UserDefaults.standard
        let chosenName = defaults.string(forKey: "deviceName")
        deviceName = chosenName ?? PhoneModel.name ?? UIDevice.current.name
        asksForName = chosenName == nil && !defaults.bool(forKey: "askedForName")
        autoAccept = defaults.bool(forKey: "autoAccept")
        devices = storage.loadDevices()
        // Devices saved before each had a colour
        for index in devices.indices where devices[index].hue == nil { devices[index].hue = Hue.spare(among: devices.compactMap(\.hue)) }
        // Whatever was under way ended with the previous run
        messages = storage.loadMessages().map { message in
            var message = message
            switch message.status {
            case .awaitingAnswer: message.status = .expired
            case .transferring:
                message.status = message.direction == .sent ? .failed(.network) : .receiveFailed(.interrupted)
            default: break
            }
            return message
        }
        // Partial files of transfers that the previous run did not finish
        for url in (try? FileManager.default.contentsOfDirectory(at: AppFolders.incoming, includingPropertiesForKeys: nil)) ?? [] {
            try? FileManager.default.removeItem(at: url)
        }
        peerServer.delegate = self
        activity.onExpired = { [weak self] in
            guard let self, !inForeground else { return }
            stopNetwork()
        }
        notifier.onOpen = { [weak self] in self?.requestedPeer = $0 }
        notifier.start()
    }

    var selfInfo: DeviceInfo {
        DeviceInfo(
            alias: deviceName, version: LocalSend.version, deviceModel: UIDevice.current.model, deviceType: "mobile",
            fingerprint: identity?.fingerprint ?? "", port: port, protocol: "https", download: false,
            textsAlongsideFiles: true
        )
    }

    /// Keeps the current name when the text is blank.
    func rename(_ text: String) {
        let name = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty, name != deviceName { deviceName = name }
    }

    func nameAsked() {
        asksForName = false
        UserDefaults.standard.set(true, forKey: "askedForName")
    }

    var ownAddress: String? {
        LANInterface.connected().first.map { port == LocalSend.defaultPort ? $0.addressText : "\($0.addressText):\(port)" }
    }

    var isRunning: Bool { httpServer != nil }

    func device(_ fingerprint: String) -> Device? { devices.first { $0.fingerprint == fingerprint } }

    func conversation(_ peer: String) -> [Message] { messages.filter { $0.peer == peer } }

    /// Changes whenever a file has arrived
    var receivedFiles: Int {
        messages.count { if case .file(_, _, _?) = $0.content { $0.direction == .received } else { false } }
    }

    var chats: [Chat] { Chat.list(devices: devices, messages: messages) }

    // MARK: Life cycle

    /// iOS suspends an app in the background and takes its sockets, so the app is on the network only while it is in
    /// front, or until the transfers it left running are over (ADR-0027).
    func enterForeground() {
        inForeground = true
        // Ends what was kept for a peer with more to send
        transfersChanged()
        notifier.clear()
        guard httpServer == nil, starting == nil else { return }
        starting = Task {
            await startNetwork()
            starting = nil
            // The app may have left the foreground meanwhile
            if !inForeground { stopIfIdle() }
        }
    }

    func enterBackground() {
        inForeground = false
        flush()
        stopIfIdle()
    }

    private var isTransferring: Bool { sendsInProgress > 0 || !receiving.isEmpty || incoming != nil }

    /// Called with the files of every transfer that begins
    private func filesBegan(_ ids: [UUID]) {
        batch.formUnion(ids)
        guard inForeground else { return }
        activity.begin()
        notifier.askPermission()
    }

    /// Called whenever transfers begin or end
    private func transfersChanged() {
        UIApplication.shared.isIdleTimerDisabled = isTransferring
        lingering?.cancel()
        // Asked for again in the background, once the time is used up, it makes iOS kill the app
        if isTransferring, inForeground, background == .invalid {
            background = UIApplication.shared.beginBackgroundTask { [weak self] in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    if !self.activity.isRunning { self.stopNetwork() }
                    self.flush()
                    self.endBackgroundTask()
                }
            }
        }
        guard !isTransferring else { return }
        if inForeground { return transfersOver() }
        // A peer with more to send begins again at once, and needs to find the phone still there
        lingering = Task {
            try? await Task.sleep(for: .seconds(5))
            if Task.isCancelled { return }
            stopIfIdle()
            transfersOver()
        }
    }

    private func transfersOver() {
        flush()
        activity.end()
        batch = []
        endBackgroundTask()
    }

    private func endBackgroundTask() {
        guard background != .invalid else { return }
        let task = background
        background = .invalid
        UIApplication.shared.endBackgroundTask(task)
    }

    private func stopIfIdle() {
        if !isTransferring { stopNetwork() }
    }

    private func startNetwork() async {
        do {
            let identity = try self.identity ?? Identity.loadOrCreate()
            self.identity = identity
            let server = HTTPServer(identity: identity.secIdentity) { [peerServer] in await peerServer.handle($0) }
            server.onFailure = { [weak self] in Task { @MainActor in self?.restartNetwork() } }
            port = try await server.start(port: LocalSend.defaultPort)
            httpServer = server
            startupFailed = false
        } catch {
            startupFailed = true
            return
        }
        peerServer.startSweeping()
        startDiscovery()
        let monitor = NWPathMonitor()
        let first = Once()
        monitor.pathUpdateHandler = { [weak self] _ in
            // Reports the current network once at the start, then every change
            if first.claim() { return }
            Task { @MainActor in self?.startDiscovery() }
        }
        monitor.start(queue: .main)
        pathMonitor = monitor
    }

    private func startDiscovery() {
        guard httpServer != nil else { return }
        multicast?.stop()
        if usesMulticast {
            let discovery = MulticastDiscovery { [weak self] info, address in
                Task { @MainActor in self?.announced(info, address: address) }
            }
            discovery.start()
            multicast = discovery
        }
        heartbeat?.cancel()
        heartbeat = Task { [weak self] in
            while !Task.isCancelled {
                self?.beat()
                try? await Task.sleep(for: .seconds(LocalSend.heartbeat))
            }
        }
    }

    private func stopNetwork() {
        heartbeat?.cancel()
        heartbeat = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        multicast?.stop()
        multicast = nil
        answer?(false, .expired)
        peerServer.stop()
        httpServer?.stop()
        httpServer = nil
        client.reset()
    }

    private func restartNetwork() {
        stopNetwork()
        if inForeground { enterForeground() }
    }

    // MARK: Devices

    private func beat() {
        multicast?.announce(selfInfo)
        for index in devices.indices where devices[index].isOnline {
            // Three missed beats, like the desktop
            if Date().timeIntervalSince(devices[index].lastSeen ?? .distantPast) > 15 { devices[index].isOnline = false }
        }
        for device in devices where probing.insert(device.fingerprint).inserted {
            Task {
                await probe(device)
                probing.remove(device.fingerprint)
            }
        }
    }

    /// Registers with a saved device, which both tells it where this phone is and shows whether it is there.
    private func probe(_ device: Device) async {
        for host in device.isOnline ? [device.address] : device.hosts {
            guard let info = try? await client.register(
                at: PeerAddress(host: host, port: device.port), fingerprint: device.fingerprint, as: selfInfo
            ) else { continue }
            // A register response has no port, so the one that just worked stays
            return saw(info, as: device.fingerprint, at: host, port: device.port)
        }
    }

    private func saw(_ info: DeviceInfo, as fingerprint: String, at address: String, port: Int, typedHost: String? = nil) {
        guard let own = identity?.fingerprint, !Fingerprint.matches(fingerprint, own) else { return }
        var device = device(fingerprint) ?? Device(
            fingerprint: fingerprint, name: info.alias, address: address, port: port, hue: Hue.spare(among: devices.compactMap(\.hue))
        )
        let before = device
        (device.name, device.model, device.type) = (info.alias, info.deviceModel, info.deviceType)
        device.takesTextsAlongsideFiles = info.textsAlongsideFiles == true
        (device.address, device.port) = (address, port)
        device.typedHost = typedHost ?? device.typedHost
        device.lastSeen = Date()
        device.isOnline = true
        if let index = devices.firstIndex(where: { $0.fingerprint == fingerprint }) {
            devices[index] = device
        } else {
            devices.append(device)
        }
        var unchanged = before
        (unchanged.lastSeen, unchanged.isOnline) = (device.lastSeen, true)
        if unchanged != device || before.lastSeen == nil { scheduleSave() }
    }

    private func announced(_ info: DeviceInfo, address: String) {
        guard let own = identity?.fingerprint, !Fingerprint.matches(info.fingerprint, own) else { return }
        let port = info.port ?? LocalSend.defaultPort
        saw(info, as: info.fingerprint, at: address, port: port)
        guard info.announce == true else { return }
        let target = PeerAddress(host: address, port: port)
        Task { _ = try? await client.register(at: target, fingerprint: info.fingerprint, as: selfInfo) }
    }

    func peerRegistered(_ info: DeviceInfo, address: String) {
        saw(info, as: info.fingerprint, at: address, port: info.port ?? LocalSend.defaultPort)
    }

    /// Adds the device at an address the user typed and returns its fingerprint.
    func addDevice(_ input: HostInput) async throws -> String {
        var failure: Error = SendFailure.offline
        for host in HostInput.candidates(input.host) {
            do {
                let info = try await client.discover(at: PeerAddress(host: host, port: input.port), as: selfInfo)
                guard let own = identity?.fingerprint, !Fingerprint.matches(info.fingerprint, own) else {
                    throw SendFailure.protocolMismatch
                }
                saw(info, as: info.fingerprint, at: host, port: input.port, typedHost: input.host)
                return info.fingerprint
            } catch { failure = error }
        }
        throw failure
    }

    func removeDevice(_ device: Device) {
        devices.removeAll { $0.fingerprint == device.fingerprint }
        for message in conversation(device.fingerprint) where message.direction == .sent { discardOutgoing(message) }
        messages.removeAll { $0.peer == device.fingerprint }
        scheduleSave()
    }

    private func markRead(_ peer: String) {
        guard let index = devices.firstIndex(where: { $0.fingerprint == peer }) else { return }
        devices[index].readUntil = Date()
        scheduleSave()
    }

    // MARK: Sending

    func sendText(_ text: String, to peer: String) {
        guard text.utf8.count <= LocalSend.maxSendTextBytes else {
            // Over the limit of a text message: the peer gets the same text as a file
            let stamp = Int(Date().timeIntervalSince1970 * 1000)
            let name = "\(String(localized: "file.textPrefix"))_\(stamp).txt"
            guard let url = try? OutgoingFiles.create(named: name, Data(text.utf8)) else { return }
            return sendFiles([url], to: peer)
        }
        let message = Message(direction: .sent, peer: peer, content: .text(text), status: .transferring)
        append(message)
        track([message.id], lanes.text(text, to: peer))
    }

    /// Sends files that are already copies in the outgoing folder.
    func sendFiles(_ urls: [URL], to peer: String) {
        guard !urls.isEmpty else { return }
        let items = urls.map { url in
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            let content = Message.Content.file(name: url.lastPathComponent, size: Int64(size), path: OutgoingFiles.path(of: url))
            return (Message(direction: .sent, peer: peer, content: content, status: .transferring), url)
        }
        items.forEach { append($0.0) }
        filesBegan(items.map(\.0.id))
        let files = items.map { OutgoingFile(id: $0.0.id.uuidString.lowercased(), url: $0.1) }
        track(items.map(\.0.id), lanes.files(files, to: peer))
    }

    /// Sends what failed once more
    func resend(_ message: Message) {
        switch message.content {
        case .text(let text):
            remove(message)
            sendText(text, to: message.peer)
        case .file:
            guard let url = message.fileURL else { return }
            remove(message)
            sendFiles([url], to: message.peer)
        }
    }

    func canResend(_ message: Message) -> Bool {
        guard message.direction == .sent else { return false }
        switch message.status {
        case .failed, .declined:
            if case .file = message.content { return message.fileURL != nil }
            return true
        default: return false
        }
    }

    /// Shows how a queued send ends on its messages
    private func track(_ ids: [UUID], _ send: Task<Void, Error>) {
        sendsInProgress += 1
        transfersChanged()
        Task {
            var status = Message.Status.done
            do {
                try await send.value
            } catch {
                let failure = error as? SendFailure ?? .network
                status = failure == .rejected ? .declined : .failed(failure)
            }
            for id in ids { finish(id, status) }
            sendsInProgress -= 1
            transfersChanged()
        }
    }

    private func sendProgress(_ fileId: String, _ fraction: Double) {
        guard let id = UUID(uuidString: fileId), messages.contains(where: { $0.id == id && $0.isUnfinished }) else { return }
        progress[id] = fraction
    }

    // MARK: Receiving

    func textReceived(_ text: String, from info: DeviceInfo) {
        append(Message(direction: .received, peer: info.fingerprint, content: .text(text), status: .done))
        if !inForeground { notifier.post(text, from: info.alias, peer: info.fingerprint) }
    }

    func shouldAccept(_ files: [String: FileMeta], from info: DeviceInfo, session: String) async -> Bool {
        // A retry replaces the sender's earlier request
        answer?(false, .expired)
        let items = files.sorted { $0.value.fileName < $1.value.fileName }.map { fileId, meta in
            let content = Message.Content.file(name: sanitizeFileName(meta.fileName), size: meta.size, path: nil)
            let status = autoAccept ? Message.Status.transferring : .awaitingAnswer
            return (fileId, Message(direction: .received, peer: info.fingerprint, content: content, status: status))
        }
        items.forEach { append($0.1) }
        let totalSize = files.values.reduce(0) { $0 + $1.size }
        if !inForeground {
            let text = autoAccept
                ? String(localized: "notification.receiving \(files.count) \(totalSize.fileSize)")
                : String(localized: "notification.offer \(files.count) \(totalSize.fileSize)")
            notifier.post(text, from: info.alias, peer: info.fingerprint)
        }

        if !autoAccept {
            incoming = IncomingRequest(
                id: session, sender: info.alias, fileNames: items.map { files[$0.0]!.fileName },
                totalSize: totalSize
            )
            transfersChanged()
            let accepted = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                let timeout = Task {
                    try? await Task.sleep(for: .seconds(LocalSend.acceptWindow))
                    if !Task.isCancelled, incoming?.id == session { answer?(false, .expired) }
                }
                answer = { [weak self] accepted, status in
                    timeout.cancel()
                    self?.answer = nil
                    self?.incoming = nil
                    for (_, message) in items { self?.update(message.id) { $0.status = status } }
                    continuation.resume(returning: accepted)
                }
            }
            guard accepted else {
                transfersChanged()
                return false
            }
        }
        filesBegan(items.map(\.1.id))
        for (fileId, message) in items { receiving["\(session)/\(fileId)"] = message.id }
        transfersChanged()
        return true
    }

    func answerIncoming(accept: Bool) {
        answer?(accept, accept ? .transferring : .declined)
    }

    func fileProgress(session: String, fileId: String, received: Int64, total: Int64) {
        guard let id = receiving["\(session)/\(fileId)"], total > 0 else { return }
        progress[id] = min(1, Double(received) / Double(total))
    }

    func fileReceived(session: String, fileId: String, at url: URL) {
        guard let id = receiving.removeValue(forKey: "\(session)/\(fileId)") else { return }
        update(id) { message in
            guard case .file(_, let size, _) = message.content else { return }
            // The name on disk can differ, when the sender's was taken
            message.content = .file(name: url.lastPathComponent, size: size, path: url.lastPathComponent)
        }
        finish(id, .done)
        transfersChanged()
    }

    func fileFailed(session: String, fileId: String, _ failure: ReceiveFailure) {
        guard let id = receiving.removeValue(forKey: "\(session)/\(fileId)") else { return }
        let problem: Message.ReceiveProblem = switch failure {
        case .storage: .storage
        case .checksum: .checksum
        case .interrupted: .interrupted
        }
        finish(id, .receiveFailed(problem))
        transfersChanged()
    }

    // MARK: Messages

    private func append(_ message: Message) {
        messages.append(message)
        if openPeer == message.peer { markRead(message.peer) }
        scheduleSave()
    }

    private func update(_ id: UUID, _ change: (inout Message) -> Void) {
        guard let index = messages.firstIndex(where: { $0.id == id }) else { return }
        change(&messages[index])
        scheduleSave()
    }

    private func finish(_ id: UUID, _ status: Message.Status) {
        progress[id] = nil
        update(id) { $0.status = status }
        // A delivered copy is only worth its space while the conversation shows it as a picture
        if status == .done, let message = messages.first(where: { $0.id == id }), message.direction == .sent,
           let url = message.fileURL, !FileKind(url.lastPathComponent).isImage {
            discardOutgoing(message)
        }
    }

    func remove(_ message: Message) {
        messages.removeAll { $0.id == message.id }
        scheduleSave()
    }

    private func discardOutgoing(_ message: Message) {
        if let url = message.fileURL { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    }

    private func scheduleSave() {
        guard saveTask == nil else { return }
        saveTask = Task {
            try? await Task.sleep(for: .milliseconds(500))
            flush()
        }
    }

    private func flush() {
        saveTask?.cancel()
        saveTask = nil
        storage.save(devices: devices)
        storage.save(messages: messages)
    }
}

/// Copies of the files being sent. A picked photo or document is only readable for a moment, and a send can wait its turn.
/// Each copy has a folder of its own, so it keeps its name.
enum OutgoingFiles {
    static func copy(of source: URL, named name: String? = nil) throws -> URL {
        let target = try newFolder().appendingPathComponent(name ?? source.lastPathComponent)
        try FileManager.default.copyItem(at: source, to: target)
        return target
    }

    static func create(named name: String, _ data: Data) throws -> URL {
        let target = try newFolder().appendingPathComponent(name)
        try data.write(to: target)
        return target
    }

    static func path(of url: URL) -> String {
        "\(url.deletingLastPathComponent().lastPathComponent)/\(url.lastPathComponent)"
    }

    private static func newFolder() throws -> URL {
        let folder = AppFolders.outgoing.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }
}
