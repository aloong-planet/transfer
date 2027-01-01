import Network
import Observation
import UIKit

/// The running app: who is around, what was said, and the transfers in progress.
@MainActor
@Observable
final class AppModel: PeerServerDelegate {
    struct IncomingRequest: Identifiable {
        let id: String
        /// The sender's fingerprint
        let peer: String
        let sender: String
        let fileNames: [String]
        let totalSize: Int64
    }

    private(set) var devices: [Device] = []
    private var list: MessageList
    /// Changes whenever a file has arrived, its sender was removed, or the messages come from another database
    private(set) var arrivals = 0
    /// Message id -> fraction, for the transfers in progress
    private(set) var progress: [UUID: Double] = [:]
    /// Sent files not yet read for their hash, whose request has not gone out (transfer-chat::REQ-017); not saved
    private(set) var preparing: Set<UUID> = []
    /// Picked photos and videos being taken from the library (ios-client::REQ-002/AC-08); not saved
    private(set) var taking: [UUID: TakingStep] = [:]
    /// Device -> picks whose items the system picker is handing over (ios-client::REQ-002/AC-10)
    private(set) var handingOver: [String: Int] = [:]
    private(set) var incoming: IncomingRequest?
    /// Set when the identity or the server could not be set up; nothing works then
    private(set) var startupFailed = false
    /// The conversation a tapped notification asks for
    var requestedPeer: String?
    /// The conversation on screen, whose messages count as read
    var openPeer: String? {
        didSet {
            list.show(openPeer)
            if let openPeer { markRead(openPeer) }
        }
    }

    var deviceName: String {
        didSet { UserDefaults.standard.set(deviceName, forKey: "deviceName") }
    }
    /// The user has not named this phone yet and has not been asked to
    private(set) var asksForName: Bool
    var autoAccept: Bool {
        didSet { UserDefaults.standard.set(autoAccept, forKey: "autoAccept") }
    }

    @ObservationIgnored private let storage: Storage
    @ObservationIgnored private let library: PhotoLibrary
    /// The tasks taking picked items from the library, by message
    @ObservationIgnored private var takes: [UUID: Task<URL, Error>] = [:]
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
    @ObservationIgnored private(set) var port = LocalSend.defaultPort
    @ObservationIgnored private var probing: Set<String> = []
    /// This many devices are looked for at a time, those the user never used apart: any device can put itself, and made-up
    /// ones, in the list
    @ObservationIgnored private let probes = (used: Slots(32), unused: Slots(32))
    /// The announcements being answered
    @ObservationIgnored private var replies = 0
    @ObservationIgnored private var answer: ((Bool, Message.Status) -> Void)?
    /// "session/file" -> message, for the files being received
    @ObservationIgnored private var receiving: [String: UUID] = [:]
    /// "session/file" -> message, for received files that wait for their connection
    @ObservationIgnored private var waitingReceives: [String: UUID] = [:]
    /// Message -> where it goes on, for sent files that wait for their receiver
    @ObservationIgnored private var waitingSends: [UUID: WaitingSend] = [:]
    /// Sent files that ended before the rest of their send did (transfer-chat::REQ-018), until it ends
    @ObservationIgnored private var endedEarly: Set<UUID> = []
    /// Waiting sent files being sent again, and the devices whose waiting files are being looked at
    @ObservationIgnored private var flowing: Set<UUID> = []
    @ObservationIgnored private var resumingPeers: Set<String> = []
    @ObservationIgnored private var resumer: Task<Void, Never>?
    /// Files the user cancelled while they waited, by "session\nfile", until the other side knows of it
    /// (transfer-chat::REQ-012/AC-06); saved at every change, so that a restart keeps them
    @ObservationIgnored private var keptCancels: [String: KeptCancel] = [:]
    /// The kept cancels of sent files whose receiver is being told
    @ObservationIgnored private var telling: Set<String> = []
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
            let ids = files.compactMap { UUID(uuidString: $0.id) }
            return try await client.sendFiles(
                files, to: address, fingerprint: peer, as: own,
                prepared: { await self?.endPreparing(ids) }, answered: answered,
                accepted: { accepted in await self?.decline(files.map(\.id).filter { !accepted.contains($0) }) },
                ended: { session, fileId, file in
                    guard let url = files.first(where: { $0.id == fileId })?.url else { return }
                    await self?.fileEnded(fileId, file.outcome, WaitingSend(
                        peer: peer, session: session, fileId: fileId, token: file.token, url: url, stoppedAt: Date()
                    ))
                }
            ) { fileId, fraction in
                Task { @MainActor in self?.sendProgress(fileId, fraction) }
            }
        }
    )
    @ObservationIgnored private var sendsInProgress = 0
    /// Picked items whose messages show and that have not been taken, cancelled or failed yet
    @ObservationIgnored private var picksUnderWay = 0
    @ObservationIgnored private var background: UIBackgroundTaskIdentifier = .invalid
    @ObservationIgnored private var inForeground = false
    @ObservationIgnored private let makeActivity: @MainActor (@escaping () -> TransferBatch) -> BackgroundActivity
    @ObservationIgnored private lazy var activity = makeActivity { [weak self] in
        guard let self else { return TransferBatch(files: [:], progress: [:]) }
        return TransferBatch(files: batch, progress: progress)
    }
    /// The files moved since a transfer was last begun with none under way
    @ObservationIgnored private var batch: [UUID: TransferBatch.File] = [:]
    @ObservationIgnored private var lingering: Task<Void, Never>?
    @ObservationIgnored private let notifier = Notifier()
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var savedDevices: [Device] = []

    /// `activity` makes what keeps the app running in the background, from the state of the files it covers
    init(
        usesMulticast: Bool = true, storage: Storage = Storage(), library: PhotoLibrary = PhotoKitLibrary(),
        activity makeActivity: @escaping @MainActor (@escaping () -> TransferBatch) -> BackgroundActivity = { TransferActivity(state: $0) }
    ) {
        self.usesMulticast = usesMulticast
        self.storage = storage
        self.library = library
        self.makeActivity = makeActivity
        let defaults = UserDefaults.standard
        let chosenName = defaults.string(forKey: "deviceName")
        deviceName = chosenName ?? PhoneModel.name ?? UIDevice.current.name
        asksForName = chosenName == nil && !defaults.bool(forKey: "askedForName")
        autoAccept = defaults.bool(forKey: "autoAccept")
        var devices = storage.loadDevices()
        savedDevices = devices
        // Devices saved before each had a colour
        for index in devices.indices where devices[index].hue == nil { devices[index].hue = Hue.spare(among: devices.compactMap(\.hue)) }
        let messages = storage.openMessages()
        (self.devices, list) = (devices, MessageList(messages, devices))
        messages.onDamage = { [weak self] in MainActor.assumeIsolated { self?.scheduleSave() } }
        commit()
        // Kept bytes outlive a restart for their 24 hours; the partial files of other transfers go
        // (transfer-chat::REQ-013/AC-01)
        dropExpiredPartials(now: Date())
        if let kept = messages.partialPaths {
            for url in (try? FileManager.default.contentsOfDirectory(at: AppFolders.incoming, includingPropertiesForKeys: nil)) ?? []
            where !kept.contains(url.lastPathComponent) {
                try? FileManager.default.removeItem(at: url)
            }
        }
        // A cancel the other side did not learn of yet outlives the restart for its 24 hours (transfer-chat section B)
        let cancels = storage.loadCancels()
        let now = Date()
        for cancel in cancels where !cancel.isOver(at: now) {
            keptCancels[cancel.key] = cancel
            if cancel.direction == .received {
                peerServer.rememberCancel(session: cancel.sessionId, fileId: cancel.fileId, token: cancel.token, stoppedAt: cancel.stoppedAt)
            }
        }
        if keptCancels.count != cancels.count { saveCancels() }
        takeUpReceipts()
        commit()
        peerServer.delegate = self
        activity.onExpired = { [weak self] in self?.backgroundTimeEnded() }
        notifier.onOpen = { [weak self] in self?.requestedPeer = $0 }
        notifier.start()
    }

    /// A file that arrived whole stays confirmable to its sender across a restart for its 24 hours; one whose transfer had
    /// not ended counts from this start (transfer-chat::REQ-012/AC-08). Of those of this run, what is in memory counts.
    private func takeUpReceipts() {
        let stored = list.store.receipts, known = peerServer.receipts
        let restored = KeptReceipt.restored(stored.filter { known[$0.key] == nil }, at: Date())
        restored.forEach(peerServer.rememberReceipt)
        let all = restored + known.values
        guard Set(all) != Set(stored) else { return }
        stored.forEach(list.store.drop)
        all.forEach(list.store.keep)
    }

    /// Deletes the kept bytes of failed received files that stopped more than 24 hours ago (transfer-chat::REQ-013/AC-01):
    /// at the start, on every retry round while the app runs, and before a resend claims them. Those of a file still
    /// waiting go with its transfer, at the server.
    private func dropExpiredPartials(now: Date) {
        for message in list.store.partial {
            guard case .receiveFailed = message.status else { continue }
            if let stopped = message.stoppedAt, !LocalSend.waitIsOver(since: stopped, at: now) { continue }
            discardPartial(message)
            update(message.id) { $0.partialPath = nil }
        }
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

    var chats: [Chat] { Chat.list(devices: devices, list) }

    func conversation(with peer: String) -> MessageList.Conversation { list.conversation(with: peer) }

    func row(_ place: Int64, in conversation: MessageList.Conversation) -> ConversationRow? { list.row(place, in: conversation) }

    /// The files in the receive folder, of one sender when `peer` names it
    func receivedFiles(from peer: String?) async -> [ReceivedFile] {
        commit()
        let messages = list.store.snapshot()
        let (found, isDamaged) = await Task.detached { () -> ([ReceivedFile]?, Bool) in
            guard let store = messages?.open() else { return (nil, false) }
            return (ReceivedFile.list(in: AppFolders.received, arrival: store.arrival), store.isDamaged)
        }.value
        // Once it is repaired, `arrivals` has them read again
        if isDamaged, let messages { list.store.foundDamage(in: messages) }
        let files = found ?? ReceivedFile.list(in: AppFolders.received, arrival: list.store.arrival)
        return files.filter { peer == nil || $0.peer == peer }
    }

    // MARK: Life cycle

    /// iOS suspends an app in the background and takes its sockets, so the app is on the network only while it is in
    /// front, or until the transfers it left running are over (ADR-0027).
    func enterForeground() {
        inForeground = true
        dropExpiredPartials(now: Date())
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

    /// The time iOS gave the transfers in the background is over: what was under way waits for the phone's return
    /// (ios-client::REQ-011/AC-02)
    func backgroundTimeEnded() {
        guard !inForeground else { return }
        interruptTakes()
        stopNetwork()
    }

    /// The time in the background is over: what is still taken from the library cannot go on (ios-client::REQ-004/AC-05)
    private func interruptTakes() {
        for id in takes.keys { stopTaking(id, .failed(.interrupted)) }
    }

    /// A picked item counts as a transfer from when its message shows, its taking from the library included
    /// (ios-client::REQ-004/AC-05), until its own request is sent
    private var isTransferring: Bool { sendsInProgress > 0 || picksUnderWay > 0 || !receiving.isEmpty || incoming != nil }

    /// Called with the files of every transfer that begins
    private func filesBegan(_ ids: [UUID]) {
        for id in ids { batch[id] = list[id].flatMap(TransferBatch.File.init) }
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
                    if !self.activity.isRunning {
                        self.interruptTakes()
                        self.stopNetwork()
                    }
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
        batch = [:]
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
        resumer?.cancel()
        resumer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(LocalSend.resumeRetry))
                if !Task.isCancelled { self?.resumeRound() }
            }
        }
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
            let discovery = MulticastDiscovery { [weak self] info, address in await self?.announced(info, address: address) }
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
        resumer?.cancel()
        resumer = nil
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
                await (device.isUsed ? probes.used : probes.unused).run(first: device.isOnline) { await self.probe(device.fingerprint) }
                probing.remove(device.fingerprint)
            }
        }
    }

    /// Registers with a saved device, which both tells it where this phone is and shows whether it is there.
    private func probe(_ fingerprint: String) async {
        guard let device = device(fingerprint) else { return }
        for host in device.isOnline ? [device.address] : device.hosts {
            // It waited its turn, and the last address its time: the phone can have left the network meanwhile
            // (ios-client::REQ-004/AC-01), and the device the list
            guard httpServer != nil, self.device(fingerprint) != nil else { return }
            guard let info = try? await client.register(
                at: PeerAddress(host: host, port: device.port), fingerprint: device.fingerprint, as: selfInfo
            ) else { continue }
            // A register response has no port, so the one that just worked stays
            return saw(info, as: device.fingerprint, at: host, port: device.port)
        }
    }

    private func saw(_ info: DeviceInfo, as fingerprint: String, at address: String, port: Int, typedHost: String? = nil) {
        guard let own = identity?.fingerprint, !Fingerprint.matches(fingerprint, own) else { return }
        // The one the user adds is taken into a full list too
        guard device(fingerprint) != nil || makeRoom() || typedHost != nil else { return }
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
            list.meet(device)
        }
        var unchanged = before
        (unchanged.lastSeen, unchanged.isOnline) = (device.lastSeen, true)
        if unchanged != device || before.lastSeen == nil { scheduleSave() }
    }

    /// Drops devices until the list has room for one more; false when none can go (ios-client::REQ-001/AC-09)
    private func makeRoom() -> Bool {
        let excess = devices.count - LocalSend.maxDevices + 1
        guard excess > 0 else { return true }
        let gone = Device.droppable(among: devices, list).prefix(excess)
        guard gone.count == excess else { return false }
        remove(Array(gone))
        return true
    }

    private func announced(_ info: DeviceInfo, address: String) {
        guard let own = identity?.fingerprint, !Fingerprint.matches(info.fingerprint, own) else { return }
        let port = info.port ?? LocalSend.defaultPort
        saw(info, as: info.fingerprint, at: address, port: port)
        // Its next announcement can be answered (discovery::REQ-006/AC-04)
        guard info.announce == true, device(info.fingerprint) != nil, replies < LocalSend.maxReplies else { return }
        replies += 1
        Task {
            _ = try? await client.register(at: PeerAddress(host: address, port: port), fingerprint: info.fingerprint, as: selfInfo)
            replies -= 1
        }
    }

    func peerRegistered(_ info: DeviceInfo, address: String) {
        saw(info, as: info.fingerprint, at: address, port: info.port ?? LocalSend.defaultPort)
    }

    func lists(_ info: DeviceInfo, address: String) -> Bool {
        if device(info.fingerprint) == nil { peerRegistered(info, address: address) }
        return device(info.fingerprint) != nil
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

    func removeDevice(_ device: Device) { remove([device]) }

    private func remove(_ gone: [Device]) {
        let gone = Set(gone.map(\.fingerprint))
        devices.removeAll { gone.contains($0.fingerprint) }
        for message in Array(list.unfinished) where gone.contains(message.peer) { forget(message.id) }
        for message in list.store.partial where gone.contains(message.peer) {
            if case .receiveFailed = message.status { discardPartial(message) }
        }
        for peer in gone {
            list.store.outgoing(to: peer).forEach(discardOutgoing)
            list.removeAll(of: peer)
        }
        arrivals += 1
        scheduleSave()
        // A part at a time, so that the app goes on meanwhile
        Task { while commit(), list.store.giveBackSpace() { try? await Task.sleep(for: .milliseconds(5)) } }
    }

    private func markRead(_ peer: String) {
        guard let index = devices.firstIndex(where: { $0.fingerprint == peer }) else { return }
        let now = Date()
        devices[index].readUntil = now
        list.read(peer, until: now)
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
        // On disk before it is on its way
        commit()
        track([message.id], lanes.text(text, to: peer))
    }

    /// Sends files that are already copies in the outgoing folder, each as a new send (transfer-chat::REQ-014/AC-06).
    func sendFiles(_ urls: [URL], to peer: String) {
        sendFiles(urls.map { ($0, nil) }, to: peer)
    }

    /// Sends files, a resent one with the `resumeKey` it was first sent with, so that its receiver continues from the
    /// bytes it holds (transfer-chat::REQ-014/AC-04); any other with a new one
    private func sendFiles(_ files: [(url: URL, resumeKey: String?)], to peer: String) {
        guard !files.isEmpty else { return }
        let items = files.map { url, resumeKey in (sentFile(url, resumeKey: resumeKey, to: peer), url) }
        items.forEach { append($0.0) }
        // Preparing until the request goes out, waiting in the attachment lane included (transfer-chat::REQ-017/AC-01)
        preparing.formUnion(items.map(\.0.id))
        filesBegan(items.map(\.0.id))
        let files = items.map { OutgoingFile(id: $0.0.id.uuidString.lowercased(), url: $0.1, resumeKey: $0.0.resumeKey!) }
        trackFiles(items.map { ($0.0.id, $0.1) }, to: peer, lanes.files(files, to: peer))
    }

    /// The message of a file in the outgoing folder as it is sent, with its own resume key unless it has one
    private func sentFile(_ url: URL, resumeKey: String? = nil, to peer: String) -> Message {
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        let content = Message.Content.file(name: url.lastPathComponent, size: Int64(size), path: OutgoingFiles.path(of: url))
        var message = Message(direction: .sent, peer: peer, content: content, status: .transferring)
        message.resumeKey = resumeKey ?? UUID().uuidString.lowercased()
        return message
    }

    /// Sends what failed once more
    func resend(_ message: Message) {
        switch message.content {
        case .text(let text):
            remove(message)
            sendText(text, to: message.peer)
        case .file:
            if let url = message.fileURL {
                remove(message)
                sendFiles([(url, message.resumeKey)], to: message.peer)
            } else if let item = message.libraryItem, case .file(let name, _, _) = message.content {
                // Never taken, or its copy is gone: taken from the library again (ios-client::REQ-002/AC-14)
                remove(message)
                sendFromLibrary([(item, nil)], names: [item: name], to: message.peer)
            }
        }
    }

    func canResend(_ message: Message) -> Bool {
        guard message.direction == .sent else { return false }
        switch message.status {
        case .failed, .declined:
            if case .file = message.content { return message.fileURL != nil || message.libraryItem != nil }
            return true
        default: return false
        }
    }

    /// Sends photos and videos picked from the library (ios-client::REQ-002/AC-08 to ios-client::REQ-002/AC-11). Each
    /// carries its library identifier, when the picker gave one, and how the picker hands it over. Items the library can
    /// give are taken from it; the others the picker hands over first, and only then do the messages of the pick appear,
    /// in the order picked. Throws when the picker could not hand an item over, and then nothing of the pick is sent.
    func sendPicked(_ items: [(item: String?, handOver: () async throws -> URL)], to peer: String) async throws {
        guard !items.isEmpty else { return }
        var names: [Int: String] = [:]
        if await library.requestAccess() {
            for (index, picked) in items.enumerated() {
                if let item = picked.item, let name = await library.name(of: item) { names[index] = name }
            }
        }
        var handed: [Int: URL] = [:]
        let handOvers = items.indices.filter { names[$0] == nil }
        if !handOvers.isEmpty {
            handingOver[peer, default: 0] += 1
            defer {
                handingOver[peer, default: 1] -= 1
                if handingOver[peer] == 0 { handingOver[peer] = nil }
            }
            for index in handOvers { handed[index] = try await items[index].handOver() }
        }
        sendFromLibrary(items.indices.map { index in
            if let url = handed[index] { return (nil, url) }
            return (items[index].item, nil)
        }, names: names.reduce(into: [:]) { result, entry in
            if let item = items[entry.key].item { result[item] = entry.value }
        }, to: peer)
    }

    /// Shows the messages of a pick at once, in the order picked, and sends each item in a request of its own as soon as
    /// it has been handed over or taken from the library (ios-client::REQ-002/AC-11).
    /// `names` holds the name each library item goes under. An item gone from the library, or out of reach since it was
    /// picked, fails when it is taken (ios-client::REQ-002/AC-13).
    private func sendFromLibrary(_ entries: [(item: String?, url: URL?)], names: [String: String], to peer: String) {
        var began: [UUID] = []
        var handedOver: [(id: UUID, url: URL)] = []
        for entry in entries {
            if let url = entry.url {
                let message = sentFile(url, to: peer)
                append(message)
                preparing.insert(message.id)
                began.append(message.id)
                handedOver.append((message.id, url))
            } else if let item = entry.item {
                var message = Message(direction: .sent, peer: peer, content: .file(name: names[item] ?? "", size: 0, path: nil), status: .transferring)
                message.resumeKey = UUID().uuidString.lowercased()
                message.libraryItem = item
                append(message)
                taking[message.id] = .reading
                let id = message.id
                let take = Task { [library, weak self] in
                    try await library.take(item) { fraction in
                        Task { @MainActor [weak self] in
                            guard self?.taking[id] != nil else { return }
                            self?.taking[id] = .downloading(fraction)
                        }
                    }
                }
                takes[id] = take
                began.append(id)
                picksUnderWay += 1
                Task {
                    // Its request, once sent, is a transfer of its own
                    defer {
                        picksUnderWay -= 1
                        transfersChanged()
                    }
                    if let url = await taken(id, take, to: peer) { sendTaken(id, url, to: peer) }
                }
            }
        }
        filesBegan(began)
        for (id, url) in handedOver { sendTaken(id, url, to: peer) }
        transfersChanged()
    }

    /// Shows how the taking of a library item ended, as soon as it has: the file taken, or nil
    private func taken(_ id: UUID, _ take: Task<URL, Error>, to peer: String) async -> URL? {
        let result = await take.result
        // Cancelled, interrupted or removed meanwhile: its outcome is already shown
        guard takes[id] == take else {
            if case .success(let url) = result { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
            return nil
        }
        takes[id] = nil
        taking[id] = nil
        defer { transfersChanged() }
        switch result {
        case .success(let url):
            let content = sentFile(url, to: peer).content
            update(id) { $0.content = content }
            // Read for its hash before its request goes out (transfer-chat::REQ-017/AC-01)
            preparing.insert(id)
            return url
        case .failure(let error):
            finish(id, .failed(.ofTaking(error)))
            return nil
        }
    }

    /// Sends a picked item in a request of its own, under its message's resume key
    private func sendTaken(_ id: UUID, _ url: URL, to peer: String) {
        guard let message = list[id] else { return }
        let outgoing = OutgoingFile(id: id.uuidString.lowercased(), url: url, resumeKey: message.resumeKey!)
        trackFiles([(id, url)], to: peer, lanes.files([outgoing], to: peer))
    }

    /// Ends the taking of a picked item with `status`
    private func stopTaking(_ id: UUID, _ status: Message.Status) {
        guard let task = takes.removeValue(forKey: id) else { return }
        task.cancel()
        taking[id] = nil
        finish(id, status)
        transfersChanged()
    }

    /// A waiting file, and a picked item while it is taken from the library (ios-client::REQ-002/AC-12)
    func canCancel(_ message: Message) -> Bool {
        message.canBeCancelled || taking[message.id] != nil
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

    /// A file of a send the receiver did not accept is declined at its answer (transfer-chat::REQ-018/AC-03)
    private func decline(_ fileIds: [String]) {
        for case let id? in fileIds.map({ UUID(uuidString: $0) }) where list[id] != nil {
            endedEarly.insert(id)
            finish(id, .declined)
        }
    }

    /// A file of a send ends as soon as its own upload does, while the others go on (transfer-chat::REQ-018/AC-01).
    /// A waiting one goes on in the retry rounds, which run in its device's attachment lane: after this send.
    private func fileEnded(_ fileId: String, _ outcome: FileOutcome, _ waiting: WaitingSend) {
        guard let id = UUID(uuidString: fileId), list[id] != nil else { return }
        endedEarly.insert(id)
        settle(id, outcome, waiting)
    }

    /// Shows how a queued send of files ends on its messages, each file by its own outcome; a file that ended on its
    /// own before keeps how it ended
    private func trackFiles(_ items: [(id: UUID, url: URL)], to peer: String, _ send: Task<FilesResult, Error>) {
        sendsInProgress += 1
        transfersChanged()
        Task {
            defer { endedEarly.subtract(items.map(\.id)) }
            do {
                let result = try await send.value
                let items = items.filter { !endedEarly.contains($0.id) }
                switch result {
                case .done:
                    for item in items { finish(item.id, .done) }
                case .stopped(let session, let files):
                    for item in items {
                        // A file the receiver did not accept
                        guard let file = files[item.id.uuidString.lowercased()] else {
                            finish(item.id, .declined)
                            continue
                        }
                        settle(item.id, file.outcome, WaitingSend(
                            peer: peer, session: session, fileId: item.id.uuidString.lowercased(), token: file.token,
                            url: item.url, stoppedAt: Date()
                        ))
                    }
                }
            } catch {
                let failure = error as? SendFailure ?? .network
                for item in items where !endedEarly.contains(item.id) {
                    finish(item.id, failure == .rejected ? .declined : .failed(failure))
                }
            }
            sendsInProgress -= 1
            transfersChanged()
        }
    }

    /// Ends a sent file as its outcome says; a waiting one is kept for the retry rounds
    private func settle(_ id: UUID, _ outcome: FileOutcome, _ waiting: WaitingSend) {
        switch outcome {
        case .done:
            waitingSends[id] = nil
            finish(id, .done)
        case .failed(let failure):
            waitingSends[id] = nil
            finish(id, failure == .rejected ? .declined : .failed(failure))
        case .waiting:
            waitingSends[id] = waiting
            // The bar stays where it stopped (transfer-chat::REQ-012/AC-01)
            update(id) { message in
                message.status = .waiting
                message.stoppedAt = waiting.stoppedAt
            }
        }
    }

    /// One retry round (transfer-chat::REQ-012/AC-02, transfer-chat::REQ-012/AC-05): a file past its 24 hours fails as
    /// interrupted; the waiting files of each device that is online go on in that device's attachment lane.
    func resumeRound(now: Date = Date()) {
        tellCancels(now: now)
        dropExpiredPartials(now: now)
        for (id, waiting) in waitingSends where !flowing.contains(id) && waiting.isOver(at: now) {
            waitingSends[id] = nil
            finish(id, .failed(.interrupted))
        }
        let byPeer = Dictionary(grouping: waitingSends.filter { !flowing.contains($0.key) }, by: \.value.peer)
        for (peer, files) in byPeer where !resumingPeers.contains(peer) && device(peer)?.isOnline == true {
            resumingPeers.insert(peer)
            // They share a link: once the device is found out of reach, each of those left would otherwise try for
            // `connectTimeout` in its turn
            let resumed = lanes.resume(to: peer) { [weak self, client] address in
                await client.linked(to: address, peer) { link in
                    _ = await results(of: files.map { ($0.key, $0.value) }, atATime: PeerClient.filesAtATime) { id, waiting in
                        await self?.resumeOne(id, waiting, over: link)
                    }
                }
            }
            Task {
                _ = await resumed.result
                resumingPeers.remove(peer)
            }
        }
    }

    private func resumeOne(_ id: UUID, _ waiting: WaitingSend, over link: PeerLink) async {
        guard waitingSends[id] == waiting, httpServer != nil else { return }
        // A file that can no longer be read fails here, before its receiver is taken back for it
        guard FileManager.default.fileExists(atPath: waiting.url.path) else {
            waitingSends[id] = nil
            return finish(id, .failed(.fileMissing))
        }
        let target = PeerClient.Target(link: link, session: waiting.session)
        let held = await client.heldBytes(target, fileId: waiting.fileId, token: waiting.token)
        guard waitingSends[id] == waiting else { return }
        let offset: Int64
        switch held.step {
        case .sendRest(let bytes): offset = bytes
        case .fail(let failure):
            waitingSends[id] = nil
            return finish(id, .failed(failure))
        case .waitForNextRound: return
        }
        flowing.insert(id)
        sendsInProgress += 1
        update(id) { message in
            message.status = .transferring
            message.stoppedAt = nil
        }
        filesBegan([id])
        transfersChanged()
        let before = progress[id] ?? 0
        let outcome = await client.sendRest(
            of: waiting.url, target, fileId: waiting.fileId, token: waiting.token, from: offset
        ) { [weak self] fraction in
            Task { @MainActor in self?.sendProgress(waiting.fileId, fraction) }
        }
        flowing.remove(id)
        sendsInProgress -= 1
        // Bytes flowed: a later stop counts its 24 hours from then
        var next = waiting
        if (progress[id] ?? 0) > before { next.stoppedAt = Date() }
        settle(id, outcome, next)
        transfersChanged()
    }

    // MARK: Cancelling

    /// Cancels a waiting file (transfer-chat::REQ-012/AC-06). A sent one's receiver is told once it is reachable; a
    /// received one's kept bytes go at once (transfer-chat::REQ-013/AC-02) and its sender learns it when it asks.
    func cancel(_ message: Message) {
        if taking[message.id] != nil { return stopTaking(message.id, .failed(.cancelled)) }
        guard message.canBeCancelled else { return }
        switch message.direction {
        case .sent:
            guard let waiting = waitingSends[message.id], !flowing.contains(message.id) else { return }
            waitingSends[message.id] = nil
            finish(message.id, .failed(.cancelled))
            keep(KeptCancel(
                direction: .sent, peer: waiting.peer, sessionId: waiting.session, fileId: waiting.fileId,
                token: waiting.token, stoppedAt: waiting.stoppedAt
            ))
            tellCancels(now: Date())
        case .received:
            guard let key = waitingReceives.first(where: { $0.value == message.id })?.key,
                  let slash = key.firstIndex(of: "/") else { return }
            let session = String(key[..<slash]), fileId = String(key[key.index(after: slash)...])
            guard let cancel = peerServer.cancelWaiting(session: session, fileId: fileId) else { return }
            waitingReceives[key] = nil
            update(message.id) { $0.partialPath = nil }
            finish(message.id, .receiveFailed(.cancelled))
            keep(KeptCancel(
                direction: .received, peer: message.peer, sessionId: session, fileId: fileId, token: cancel.token,
                stoppedAt: cancel.stoppedAt
            ))
        }
    }

    /// Tells the receivers that can be reached of the sent files cancelled meanwhile; a kept cancel past the file's 24
    /// hours goes (transfer-chat::REQ-012/AC-05)
    private func tellCancels(now: Date) {
        for (key, cancel) in keptCancels where cancel.isOver(at: now) && !telling.contains(key) {
            keptCancels[key] = nil
            saveCancels()
        }
        for (key, cancel) in keptCancels where cancel.direction == .sent && !telling.contains(key) {
            guard let device = device(cancel.peer), device.isOnline else { continue }
            telling.insert(key)
            Task {
                let answer = await client.linked(to: PeerAddress(host: device.address, port: device.port), cancel.peer) { link in
                    await client.cancel(.init(link: link, session: cancel.sessionId), fileId: cancel.fileId, token: cancel.token)
                }
                telling.remove(key)
                if answer.isTold, keptCancels[key] == cancel {
                    keptCancels[key] = nil
                    saveCancels()
                }
            }
        }
    }

    private func keep(_ cancel: KeptCancel) {
        keptCancels[cancel.key] = cancel
        saveCancels()
    }

    private func saveCancels() {
        storage.save(cancels: keptCancels.values.sorted { $0.key < $1.key })
    }

    private func sendProgress(_ fileId: String, _ fraction: Double) {
        guard let id = UUID(uuidString: fileId), list[id]?.isUnfinished == true else { return }
        progress[id] = fraction
    }

    // MARK: Receiving

    var hasRoom: Bool { commit() }

    func textReceived(_ text: String, from info: DeviceInfo) -> Bool {
        let message = Message(direction: .received, peer: info.fingerprint, content: .text(text), status: .done)
        append(message)
        // On disk before its sender counts it as delivered
        guard keeps(info.fingerprint), commit() else {
            remove(message)
            return false
        }
        if !inForeground { notifier.post(text, from: info.alias, peer: info.fingerprint) }
        return true
    }

    func shouldAccept(_ files: [String: FileMeta], from info: DeviceInfo, session: String, asks: Bool) async -> Acceptance {
        let takesUnasked = autoAccept && !asks
        // A retry replaces the sender's earlier request
        answer?(false, .expired)
        let items = files.sorted { $0.value.fileName < $1.value.fileName }.map { fileId, meta in
            let content = Message.Content.file(name: sanitizeFileName(meta.fileName), size: meta.size, path: nil)
            let status = takesUnasked ? Message.Status.transferring : .awaitingAnswer
            var message = Message(direction: .received, peer: info.fingerprint, content: content, status: status)
            (message.resumeKey, message.sha256) = (meta.resumeKey, meta.sha256)
            return (fileId, message)
        }
        items.forEach { append($0.1) }
        guard keeps(info.fingerprint), commit() else {
            list.remove(Set(items.map(\.1.id)))
            scheduleSave()
            return .noRoom
        }
        let totalSize = files.values.lazy.map(\.size).total
        if !inForeground {
            let text = takesUnasked
                ? String(localized: "notification.receiving \(files.count) \(totalSize.fileSize)")
                : String(localized: "notification.offer \(files.count) \(totalSize.fileSize)")
            notifier.post(text, from: info.alias, peer: info.fingerprint)
        }

        if !takesUnasked {
            incoming = IncomingRequest(
                id: session, peer: info.fingerprint, sender: info.alias, fileNames: items.map { files[$0.0]!.fileName },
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
                return .declined
            }
        }
        filesBegan(items.map(\.1.id))
        for (fileId, message) in items { receiving["\(session)/\(fileId)"] = message.id }
        transfersChanged()
        return .accepted
    }

    func answerIncoming(accept: Bool) {
        answer?(accept, accept ? .transferring : .declined)
    }

    func fileProgress(session: String, fileId: String, received: Int64, total: Int64) {
        guard let id = receiving["\(session)/\(fileId)"], total > 0 else { return }
        progress[id] = min(1, Double(received) / Double(total))
    }

    func fileReceived(session: String, fileId: String, at url: URL) {
        let key = "\(session)/\(fileId)"
        // One whose transfer went waiting while it was being completed waits here
        guard let id = receiving.removeValue(forKey: key) ?? waitingReceives.removeValue(forKey: key) else { return }
        update(id) { message in
            message.partialPath = nil
            message.stoppedAt = nil
            guard case .file(_, let size, _) = message.content else { return }
            // The name on disk can differ, when the sender's was taken
            message.content = .file(name: url.lastPathComponent, size: size, path: url.lastPathComponent)
        }
        finish(id, .done)
        // Together with its receipt, before its sender is told that it arrived
        commit()
        arrivals += 1
        transfersChanged()
    }

    func filesFailed(session: String, fileIds: [String], _ failure: ReceiveFailure) {
        let problem: Message.ReceiveProblem = switch failure {
        case .storage: .storage
        case .checksum, .larger: .checksum
        case .interrupted: .interrupted
        case .cancelled: .cancelled
        }
        for fileId in fileIds {
            let key = "\(session)/\(fileId)"
            guard let id = receiving.removeValue(forKey: key) ?? waitingReceives.removeValue(forKey: key) else { continue }
            // The server deletes the bytes of a file that fails while the app runs
            update(id) { $0.partialPath = nil }
            finish(id, .receiveFailed(problem))
        }
        // Once for all of them: it puts them on disk
        transfersChanged()
    }

    func partialKept(session: String, fileId: String, at url: URL) {
        let key = "\(session)/\(fileId)"
        guard let id = receiving[key] ?? waitingReceives[key] else { return }
        update(id) { $0.partialPath = url.lastPathComponent }
    }

    func filesWaiting(session: String, fileIds: [String], since: Date) {
        for fileId in fileIds {
            let key = "\(session)/\(fileId)"
            guard let id = receiving.removeValue(forKey: key) else { continue }
            waitingReceives[key] = id
            // The bar stays where it stopped (transfer-chat::REQ-012/AC-01)
            update(id) { message in
                message.status = .waiting
                message.stoppedAt = since
            }
        }
        transfersChanged()
    }

    func filesResumed(session: String, fileIds: [String]) {
        var resumed: [UUID] = []
        for fileId in fileIds {
            let key = "\(session)/\(fileId)"
            guard let id = waitingReceives.removeValue(forKey: key) else { continue }
            receiving[key] = id
            resumed.append(id)
            update(id) { message in
                message.status = .transferring
                message.stoppedAt = nil
            }
        }
        filesBegan(resumed)
        transfersChanged()
    }

    func filesTakenOver(_ files: [(session: String, fileId: String)]) {
        // Their kept bytes go on with the resend's messages, which are the ones that remain
        let gone = Set(files.compactMap { waitingReceives.removeValue(forKey: "\($0.session)/\($0.fileId)") })
        for id in gone { (progress[id], batch[id]) = (nil, nil) }
        list.remove(gone)
        scheduleSave()
        transfersChanged()
    }

    func receiptsChanged(_ kept: [KeptReceipt], gone: [KeptReceipt]) {
        kept.forEach(list.store.keep)
        gone.forEach(list.store.drop)
        scheduleSave()
    }

    func keptFiles(fingerprint: String, _ files: [String: FileMeta]) -> [String: Message.ID] {
        dropExpiredPartials(now: Date())
        var kept: [SameFile: [Message.ID]] = [:]
        for message in list.store.partial where message.direction == .received && message.peer == fingerprint {
            if case .receiveFailed = message.status, let file = message.sameFile { kept[file, default: []].append(message.id) }
        }
        return kept.isEmpty ? [:] : files.compactMapValues { meta in meta.sameFile.flatMap { kept[$0]?.popLast() } }
    }

    func claimKept(_ file: Message.ID) -> URL? {
        guard let message = list[file], case .receiveFailed = message.status, let path = message.partialPath else { return nil }
        // The failed message stays failed, without its bytes
        update(file) { $0.partialPath = nil }
        return AppFolders.incoming.appendingPathComponent(path)
    }

    // MARK: Messages

    private func append(_ message: Message) {
        // A damaged database cannot take it in before it is repaired
        if !list.append(message) { commit() }
        if openPeer == message.peer { markRead(message.peer) }
        scheduleSave()
    }

    @discardableResult
    private func update(_ id: UUID, _ change: (inout Message) -> Void) -> Message? {
        let message = list.update(id, change)
        if batch[id] != nil { batch[id] = message.flatMap(TransferBatch.File.init) }
        scheduleSave()
        return message
    }

    private func endPreparing(_ ids: [UUID]) {
        preparing.subtract(ids)
    }

    private func finish(_ id: UUID, _ status: Message.Status) {
        progress[id] = nil
        // A file that could not be read, or a send that failed before its request, ends preparing too (transfer-chat::REQ-017/AC-02)
        preparing.remove(id)
        let message = update(id) { $0.status = status }
        // A delivered copy is only worth its space while the conversation shows it as a picture
        if status == .done, let message, message.direction == .sent, case .file(let name, _, let path?) = message.content,
           !FileKind(name).isImage {
            discardOutgoing(path)
        }
    }

    func remove(_ message: Message) {
        forget(message.id)
        list.remove([message.id])
        scheduleSave()
    }

    /// Ends what goes on with a message that is removed
    private func forget(_ id: UUID) {
        waitingSends[id] = nil
        takes.removeValue(forKey: id)?.cancel()
        taking[id] = nil
        batch[id] = nil
    }

    /// Deletes the copy of a sent file, and the folder it has to itself
    private func discardOutgoing(_ path: String) {
        try? FileManager.default.removeItem(at: AppFolders.outgoing.appendingPathComponent(path).deletingLastPathComponent())
    }

    private func discardPartial(_ message: Message) {
        if let path = message.partialPath { try? FileManager.default.removeItem(at: AppFolders.incoming.appendingPathComponent(path)) }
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
        saveDevices()
        commit()
    }

    /// False when the list of devices on disk is not the one shown, as on a full disk; the next save tries again
    @discardableResult
    private func saveDevices() -> Bool {
        if devices != savedDevices, storage.save(devices: devices) { savedDevices = devices }
        return devices == savedDevices
    }

    /// Whether a device is in the list of devices on disk: without it, nothing of what it sends shows after a restart
    private func keeps(_ peer: String) -> Bool { savedDevices.contains { $0.fingerprint == peer } || saveDevices() }

    /// Puts the messages on disk. False when they could not be kept.
    @discardableResult
    private func commit() -> Bool {
        let isKept = list.store.commit()
        guard list.isOutdated else { return isKept }
        list.readAgain()
        takeUpReceipts()
        arrivals += 1
        return list.store.commit()
    }
}

/// Runs what it is given a few at a time, in the order it was given, and what is to go first before the rest
@MainActor
final class Slots {
    private var free: Int
    private var first: [CheckedContinuation<Void, Never>] = []
    private var rest: [CheckedContinuation<Void, Never>] = []

    init(_ count: Int) { free = count }

    func run(first goesFirst: Bool = false, _ work: () async -> Void) async {
        if free > 0 {
            free -= 1
        } else {
            await withCheckedContinuation { if goesFirst { first.append($0) } else { rest.append($0) } }
        }
        await work()
        // The place goes to the next in line
        if !first.isEmpty { first.removeFirst().resume() } else if !rest.isEmpty { rest.removeFirst().resume() } else { free += 1 }
    }
}

/// Where a waiting sent file goes on: its receiver's transfer, its file and its token there
struct WaitingSend: Equatable {
    let peer: String
    let session: String
    let fileId: String
    let token: String
    let url: URL
    var stoppedAt: Date

    /// Past the 24 hours a waiting file has from when it stopped (transfer-chat::REQ-012/AC-05)
    func isOver(at now: Date) -> Bool { LocalSend.waitIsOver(since: stoppedAt, at: now) }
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
        try create(named: name) { try data.write(to: $0) }
    }

    static func create(named name: String, write: (URL) throws -> Void) throws -> URL {
        let target = try newFolder().appendingPathComponent(name)
        try write(target)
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

/// How far a picked item is in being taken from the library (ios-client::REQ-002/AC-09)
enum TakingStep: Equatable {
    /// Read from the phone, or an edit rendered: shown as 准备中… / Preparing…
    case reading
    /// Downloaded from iCloud, after the library stated it is not on the phone, with the share done
    case downloading(Double)
}

extension TakingStep? {
    var isDownloading: Bool {
        if case .downloading = self { true } else { false }
    }
}
