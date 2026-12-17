import Foundation

/// UDP announcements, sent and heard like the desktop's: multicast plus each LAN interface's subnet broadcast (ADR-0006).
///
/// Apple requires the com.apple.developer.networking.multicast entitlement for both on an iPhone and grants it on request.
/// The app does not have it. On iOS 27.2 its subnet broadcasts go out all the same, which is enough for computers to
/// answer with a register request, while its multicasts do not (ADR-0026). That is nothing to rely on, so the app also
/// registers directly with the devices it has saved. The simulator has no such limit and proves nothing about an iPhone.
final class MulticastDiscovery: @unchecked Sendable {
    private let queue = DispatchQueue(label: "transfer.multicast")
    private var fd: Int32 = -1
    private var source: DispatchSourceRead?
    private var interfaces: [LANInterface] = []
    private let onAnnouncement: @Sendable (DeviceInfo, String) -> Void

    init(onAnnouncement: @escaping @Sendable (DeviceInfo, String) -> Void) {
        self.onAnnouncement = onAnnouncement
    }

    func start() {
        queue.async { self.open() }
    }

    func stop() {
        queue.async { self.close() }
    }

    func announce(_ info: DeviceInfo) {
        var message = info
        message.announce = true
        guard let data = try? JSONEncoder().encode(message) else { return }
        queue.async {
            guard self.fd >= 0 else { return }
            for interface in self.interfaces {
                var out = interface.address
                setsockopt(self.fd, IPPROTO_IP, IP_MULTICAST_IF, &out, socklen_t(MemoryLayout<in_addr>.size))
                self.send(data, to: in_addr(s_addr: inet_addr(LocalSend.multicastAddress)))
                self.send(data, to: interface.broadcast)
            }
        }
    }

    private func open() {
        close()
        let fd = socket(AF_INET, SOCK_DGRAM, 0)
        guard fd >= 0 else { return }
        var on: Int32 = 1
        for option in [SO_REUSEADDR, SO_REUSEPORT, SO_BROADCAST] {
            setsockopt(fd, SOL_SOCKET, option, &on, socklen_t(MemoryLayout<Int32>.size))
        }
        var address = Self.socketAddress(in_addr(s_addr: INADDR_ANY))
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0 else {
            Darwin.close(fd)
            return
        }
        interfaces = LANInterface.current()
        for interface in interfaces {
            var membership = ip_mreq(
                imr_multiaddr: in_addr(s_addr: inet_addr(LocalSend.multicastAddress)), imr_interface: interface.address
            )
            setsockopt(fd, IPPROTO_IP, IP_ADD_MEMBERSHIP, &membership, socklen_t(MemoryLayout<ip_mreq>.size))
        }
        self.fd = fd
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in self?.receive(fd) }
        source.setCancelHandler { Darwin.close(fd) }
        source.resume()
        self.source = source
    }

    private func close() {
        source?.cancel()
        source = nil
        fd = -1
    }

    private func receive(_ fd: Int32) {
        var buffer = [UInt8](repeating: 0, count: 65_536)
        var sender = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let count = withUnsafeMutablePointer(to: &sender) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                recvfrom(fd, &buffer, buffer.count, MSG_DONTWAIT, $0, &length)
            }
        }
        guard count > 0,
              let info = try? JSONDecoder().decode(DeviceInfo.self, from: Data(buffer[..<count])),
              LocalSend.isPeerFingerprint(info.fingerprint) else { return }
        onAnnouncement(info, String(cString: inet_ntoa(sender.sin_addr)))
    }

    private func send(_ data: Data, to destination: in_addr) {
        var address = Self.socketAddress(destination)
        _ = data.withUnsafeBytes { bytes in
            withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    sendto(fd, bytes.baseAddress, bytes.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        }
    }

    private static func socketAddress(_ address: in_addr) -> sockaddr_in {
        var result = sockaddr_in()
        result.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        result.sin_family = sa_family_t(AF_INET)
        result.sin_port = in_port_t(LocalSend.defaultPort).bigEndian
        result.sin_addr = address
        return result
    }
}

struct LANInterface {
    let name: String
    let address: in_addr
    let broadcast: in_addr

    /// Wi-Fi, wired and personal-hotspot interfaces. VPN tunnels and cellular are point-to-point and carry no LAN.
    static func current() -> [LANInterface] {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0 else { return [] }
        defer { freeifaddrs(list) }
        var result: [LANInterface] = []
        var cursor = list
        while let item = cursor?.pointee {
            cursor = item.ifa_next
            let flags = Int32(item.ifa_flags)
            guard flags & IFF_UP != 0, flags & IFF_BROADCAST != 0, flags & IFF_LOOPBACK == 0,
                  let address = item.ifa_addr, address.pointee.sa_family == UInt8(AF_INET), let mask = item.ifa_netmask
            else { continue }
            let name = String(cString: item.ifa_name)
            guard name.hasPrefix("en") || name.hasPrefix("bridge") else { continue }
            let ip = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
            let netmask = mask.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
            result.append(LANInterface(name: name, address: ip, broadcast: in_addr(s_addr: ip.s_addr | ~netmask.s_addr)))
        }
        return result
    }

    var addressText: String { String(cString: inet_ntoa(address)) }

    /// 169.254/16: an interface that no network gave an address, such as the cable to a Mac
    var isSelfAssigned: Bool { UInt32(bigEndian: address.s_addr) >> 16 == 0xA9FE }

    /// The interfaces on a real network: Wi-Fi, an Ethernet adapter, or the phone's own hotspot
    static func connected() -> [LANInterface] { current().filter { !$0.isSelfAssigned } }
}
