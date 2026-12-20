import Foundation
import Synchronization

/// Messages of one account currently held by a composer or being saved to the server draft.
///
/// Every `MailStore` opened on the same account folder shares one `OutgoingHolds`, so a second
/// `SyncEngine` or `LargeUploadCoordinator` (after switching accounts A → B → A, reloading a
/// session, or handling a notification action) still respects active composer holds, in-flight
/// reconciliations, in-flight sends, and holds kept after a failed save.
public final class OutgoingHolds: Sendable {
	private static let registry = Mutex<[String: OutgoingHolds]>([:])

	private struct State {
		/// Message id -> engine ids holding it open in a composer.
		var active: [String: Set<UUID>] = [:]
		/// Message id -> number of in-flight `reconcileUploads` / `discardServerDraft` calls.
		var keeping: [String: Int] = [:]
		/// Message id -> number of in-flight `/api/send` calls.
		var sending: [String: Int] = [:]
		/// Messages whose composer closed after failing to save edits: kept held across sessions
		/// until a later composer saves, sends, or discards the message.
		var failedSaves: Set<String> = []
		var keepingWaiters: [String: [CheckedContinuation<Bool, Never>]] = [:]
		var sendingWaiters: [String: [CheckedContinuation<Bool, Never>]] = [:]
	}

	private let state = Mutex(State())

	public init() {}

	static func shared(for folder: URL) -> OutgoingHolds {
		let key = canonicalKey(for: folder)
		return registry.withLock { map in
			if let existing = map[key] { return existing }
			let created = OutgoingHolds()
			map[key] = created
			return created
		}
	}

	static func removeShared(for folder: URL) {
		let key = canonicalKey(for: folder)
		_ = registry.withLock { $0.removeValue(forKey: key) }
	}

	private static func canonicalKey(for folder: URL) -> String {
		folder.standardizedFileURL.resolvingSymlinksInPath().path
	}

	private static func isHeld(_ id: String, in state: State) -> Bool {
		!(state.active[id]?.isEmpty ?? true)
			|| (state.keeping[id] ?? 0) > 0
			|| state.failedSaves.contains(id)
	}

	/// True while any composer holds `id`, is bringing its change to the server draft, or left
	/// it held after a failed save.
	public func isHeld(_ id: String) -> Bool {
		state.withLock { Self.isHeld(id, in: $0) }
	}

	func hold(_ id: String, owner: UUID) {
		_ = state.withLock { $0.active[id, default: []].insert(owner) }
	}

	/// Releases `owner`'s hold on `id` unless a save/reconciliation is currently under way.
	/// Returns `true` when `id` is no longer held by anyone.
	@discardableResult
	func release(_ id: String, owner: UUID) -> Bool {
		state.withLock { state in
			guard (state.keeping[id] ?? 0) == 0 else { return false }
			if var owners = state.active[id] {
				owners.remove(owner)
				state.active[id] = owners.isEmpty ? nil : owners
			}
			return !Self.isHeld(id, in: state)
		}
	}

	/// Moves `owner`'s hold into `failedSaves` when a composer closes after failing to save edits:
	/// the message stays protected across sessions, yet a later composer that writes or discards it
	/// can clear the hold.
	func keepAfterFailedSave(_ id: String, owner: UUID) {
		state.withLock { state in
			state.failedSaves.insert(id)
			if var owners = state.active[id] {
				owners.remove(owner)
				state.active[id] = owners.isEmpty ? nil : owners
			}
		}
	}

	/// Clears a failed-save hold once a composer has written the user's new state or discarded the row.
	public func clearFailedSave(_ id: String) {
		_ = state.withLock { $0.failedSaves.remove(id) }
	}

	func beginKeeping(_ id: String) {
		state.withLock { $0.keeping[id, default: 0] += 1 }
	}

	func endKeeping(_ id: String) {
		let waiters = state.withLock { state -> [CheckedContinuation<Bool, Never>] in
			let next = (state.keeping[id] ?? 0) - 1
			if next > 0 {
				state.keeping[id] = next
				return []
			}
			state.keeping[id] = nil
			return state.keepingWaiters.removeValue(forKey: id) ?? []
		}
		for waiter in waiters { waiter.resume(returning: true) }
	}

	func waitWhileKeeping(_ id: String) async {
		while true {
			let waited = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
				let immediate = state.withLock { state -> Bool in
					guard (state.keeping[id] ?? 0) > 0 else { return true }
					state.keepingWaiters[id, default: []].append(continuation)
					return false
				}
				if immediate { continuation.resume(returning: false) }
			}
			if !waited { return }
		}
	}

	/// Atomically records an in-flight `/api/send` when `id` is not held; returns `false` if held.
	func tryBeginSending(_ id: String) -> Bool {
		state.withLock { state in
			guard !Self.isHeld(id, in: state) else { return false }
			state.sending[id, default: 0] += 1
			return true
		}
	}

	func endSending(_ id: String) {
		let waiters = state.withLock { state -> [CheckedContinuation<Bool, Never>] in
			let next = (state.sending[id] ?? 0) - 1
			if next > 0 {
				state.sending[id] = next
				return []
			}
			state.sending[id] = nil
			return state.sendingWaiters.removeValue(forKey: id) ?? []
		}
		for waiter in waiters { waiter.resume(returning: true) }
	}

	func waitWhileSending(_ id: String) async {
		while true {
			let waited = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
				let immediate = state.withLock { state -> Bool in
					guard (state.sending[id] ?? 0) > 0 else { return true }
					state.sendingWaiters[id, default: []].append(continuation)
					return false
				}
				if immediate { continuation.resume(returning: false) }
			}
			if !waited { return }
		}
	}
}
