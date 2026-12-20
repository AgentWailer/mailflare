import Foundation
import Synchronization

/// Messages of one account currently held by a composer, being saved to the server draft, or being
/// processed/sent by an outbox pass.
///
/// Every `MailStore` opened on the same account folder shares one `OutgoingHolds`, so a second
/// `SyncEngine` or `LargeUploadCoordinator` (after switching accounts A → B → A, reloading a
/// session, or handling a notification action) respects active composer holds, in-flight
/// reconciliations, exclusive per-message processing/sending, and holds kept after a failed save.
public final class OutgoingHolds: Sendable {
	private static let registry = Mutex<[String: OutgoingHolds]>([:])

	private struct State {
		/// Message id -> explicit per-composer hold tokens (idempotent per token).
		var activeTokens: [String: Set<UUID>] = [:]
		/// Message id -> engine id -> count of token-less holds taken directly on a `SyncEngine`.
		var activeDefaults: [String: [UUID: Int]] = [:]
		/// Message id -> owner token -> number of in-flight `reconcileUploads` / `discardServerDraft` calls.
		var keeping: [String: [UUID: Int]] = [:]
		/// Messages currently being processed by an outbox pass (draft creation through send).
		var processing: Set<String> = []
		/// Messages currently inside `/api/send`.
		var sending: Set<String> = []
		/// Messages whose composer closed after failing to save edits (or failed to discard):
		/// kept held in memory across sessions in this process until a later composer saves,
		/// sends, or durably discards them (when SQLite itself rejected the fallback draft write).
		var failedSaves: Set<String> = []
		var keepingWaiters: [String: [CheckedContinuation<Bool, Never>]] = [:]
		var processingWaiters: [String: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)]] = [:]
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
		!(state.activeTokens[id]?.isEmpty ?? true)
			|| !(state.activeDefaults[id]?.isEmpty ?? true)
			|| !(state.keeping[id]?.isEmpty ?? true)
			|| state.failedSaves.contains(id)
	}

	/// True while any composer holds `id`, is bringing its change to the server draft, or left
	/// it held after a failed save or failed discard.
	public func isHeld(_ id: String) -> Bool {
		state.withLock { Self.isHeld(id, in: $0) }
	}

	/// Takes a hold for `owner`. Explicit per-composer tokens (`counted == false`) are idempotent so
	/// a close racing with `load()` can release twice safely; token-less direct engine calls
	/// (`counted == true`) are reference-counted so overlapping holds on one engine stay independent.
	func hold(_ id: String, owner: UUID, counted: Bool) {
		state.withLock { state in
			if counted {
				state.activeDefaults[id, default: [:]][owner, default: 0] += 1
			} else {
				state.activeTokens[id, default: []].insert(owner)
			}
		}
	}

	/// Releases `owner`'s hold on `id` unless `owner` itself is currently reconciling/saving `id`.
	/// Another owner's in-flight reconciliation does not block removing `owner` (because that
	/// other owner's `keeping` entry still keeps `id` held), preventing stranded holds.
	/// Returns `true` when `id` is no longer held by anyone.
	@discardableResult
	func release(_ id: String, owner: UUID, counted: Bool) -> Bool {
		state.withLock { state in
			let keepingCount = state.keeping[id]?[owner] ?? 0
			if counted {
				if var counts = state.activeDefaults[id], let current = counts[owner] {
					// Each in-flight keep protects one hold; additional overlapping token-less holds
					// on the same engine can still release without stranding the message.
					guard current > keepingCount else { return false }
					counts[owner] = current > 1 ? current - 1 : nil
					state.activeDefaults[id] = counts.isEmpty ? nil : counts
				}
			} else {
				guard keepingCount == 0 else { return false }
				if var owners = state.activeTokens[id] {
					owners.remove(owner)
					state.activeTokens[id] = owners.isEmpty ? nil : owners
				}
			}
			return !Self.isHeld(id, in: state)
		}
	}

	/// Moves `owner`'s hold into `failedSaves` when a composer closes after failing to save edits
	/// or failing to delete the row: the message stays protected across sessions, yet a later
	/// composer that writes or durably discards it can clear the hold.
	func keepAfterFailedSave(_ id: String, owner: UUID, counted: Bool) {
		state.withLock { state in
			state.failedSaves.insert(id)
			if counted {
				if var counts = state.activeDefaults[id], let current = counts[owner] {
					counts[owner] = current > 1 ? current - 1 : nil
					state.activeDefaults[id] = counts.isEmpty ? nil : counts
				}
			} else if var owners = state.activeTokens[id] {
				owners.remove(owner)
				state.activeTokens[id] = owners.isEmpty ? nil : owners
			}
		}
	}

	/// Clears a failed-save hold once a composer has written the user's new state or durably discarded the row.
	public func clearFailedSave(_ id: String) {
		_ = state.withLock { $0.failedSaves.remove(id) }
	}

	/// Marks `id` as currently being saved/reconciled by `owner`; any composer opening `id` waits
	/// until `endKeeping(_:owner:)` runs (after SQLite, files, and sidecar are updated).
	public func beginKeeping(_ id: String, owner: UUID) {
		state.withLock { $0.keeping[id, default: [:]][owner, default: 0] += 1 }
	}

	public func endKeeping(_ id: String, owner: UUID) {
		let waiters = state.withLock { state -> [CheckedContinuation<Bool, Never>] in
			guard var byOwner = state.keeping[id] else { return [] }
			let next = (byOwner[owner] ?? 0) - 1
			if next > 0 {
				byOwner[owner] = next
				state.keeping[id] = byOwner
				return []
			}
			byOwner[owner] = nil
			if !byOwner.isEmpty {
				state.keeping[id] = byOwner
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
					guard !(state.keeping[id]?.isEmpty ?? true) else { return true }
					state.keepingWaiters[id, default: []].append(continuation)
					return false
				}
				if immediate { continuation.resume(returning: false) }
			}
			if !waited { return }
		}
	}

	/// Claims exclusive outbox processing of `id` across all engines on this account (from draft
	/// creation through sending). Waits if another engine is currently processing `id`, returning
	/// `false` if `id` is held or throwing `CancellationError` if the caller's task is cancelled.
	func acquireProcessing(_ id: String) async throws -> Bool {
		while true {
			try Task.checkCancellation()
			let waiterId = UUID()
			enum Outcome { case acquired, held, wait }
			let outcome = await withTaskCancellationHandler {
				await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
					let decision = state.withLock { state -> Outcome in
						if Task.isCancelled || Self.isHeld(id, in: state) { return .held }
						if !state.processing.contains(id) {
							state.processing.insert(id)
							return .acquired
						}
						state.processingWaiters[id, default: []].append((waiterId, continuation))
						return .wait
					}
					switch decision {
					case .acquired: continuation.resume(returning: true)
					case .held: continuation.resume(returning: false)
					case .wait: break
					}
				}
			} onCancel: {
				let cancelled = state.withLock { state -> CheckedContinuation<Bool, Never>? in
					guard var list = state.processingWaiters[id],
					      let idx = list.firstIndex(where: { $0.id == waiterId }) else { return nil }
					let entry = list.remove(at: idx)
					state.processingWaiters[id] = list.isEmpty ? nil : list
					return entry.continuation
				}
				cancelled?.resume(returning: false)
			}
			if outcome { return true }
			try Task.checkCancellation()
			if state.withLock({ Self.isHeld(id, in: $0) }) { return false }
		}
	}

	func endProcessing(_ id: String) {
		let waiters = state.withLock { state -> [CheckedContinuation<Bool, Never>] in
			state.processing.remove(id)
			return (state.processingWaiters.removeValue(forKey: id) ?? []).map(\.continuation)
		}
		for waiter in waiters { waiter.resume(returning: false) }
	}

	/// Atomically claims an exclusive in-flight `/api/send` when `id` is not held and not already sending.
	func tryBeginSending(_ id: String) -> Bool {
		state.withLock { state in
			guard !Self.isHeld(id, in: state), !state.sending.contains(id) else { return false }
			state.sending.insert(id)
			return true
		}
	}

	func endSending(_ id: String) {
		let waiters = state.withLock { state -> [CheckedContinuation<Bool, Never>] in
			state.sending.remove(id)
			return state.sendingWaiters.removeValue(forKey: id) ?? []
		}
		for waiter in waiters { waiter.resume(returning: true) }
	}

	func waitWhileSending(_ id: String) async {
		while true {
			let waited = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
				let immediate = state.withLock { state -> Bool in
					guard state.sending.contains(id) else { return true }
					state.sendingWaiters[id, default: []].append(continuation)
					return false
				}
				if immediate { continuation.resume(returning: false) }
			}
			if !waited { return }
		}
	}
}
