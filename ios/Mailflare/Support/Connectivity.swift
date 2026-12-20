import Foundation
import Network
import Synchronization

/// Whether the device has a network at all, and whether it is Wi-Fi, which decides if attachments are fetched unasked.
nonisolated final class Connectivity: Sendable {
	static let shared = Connectivity()

	private let monitor = NWPathMonitor()
	/// Online until the first path says otherwise, so nothing claims to wait for a network at launch.
	private let state = Mutex((online: true, wifi: false))

	private init() {
		monitor.pathUpdateHandler = { [weak self] path in
			let online = path.status == .satisfied
			let wifi = online && (path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet)) && !path.isExpensive
			self?.state.withLock { $0 = (online, wifi) }
		}
		monitor.start(queue: DispatchQueue(label: "de.steffenvonlindern.mailflare.connectivity"))
	}

	var isOnWiFi: Bool { state.withLock { $0.wifi } }

	/// False while the device has no usable network: the uploads in the outbox wait for one.
	var isOnline: Bool { state.withLock { $0.online } }
}

/// Whether the app is on screen, set from the scene phase. Only then are the parts of large
/// files prepared ahead, so most are with the system before the phone is locked.
nonisolated enum ScenePresence {
	private static let state = Mutex(false)

	static var isActive: Bool {
		get { state.withLock { $0 } }
		set { state.withLock { $0 = newValue } }
	}
}
