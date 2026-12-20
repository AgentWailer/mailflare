import Foundation

/// Brings the mail on this device up to date with the server: first the last days in pages,
/// afterwards only what changed, then the content of the mail inside the offline window.
public actor SyncEngine {
	private let api: any MailAPI
	private let store: MailStore
	private let settings: SyncSettings
	private let now: @Sendable () -> Date
	private let attachments: AttachmentCache?
	private let isOnWiFi: @Sendable () -> Bool
	/// Moves the large files of queued messages up; nil leaves such messages waiting.
	private let uploads: LargeUploadCoordinator?

	private let engineId = UUID()
	private var running: Task<Void, Never>?
	/// True while the work under way is a send-only pass, which pulls nothing.
	private var runningSendsOnly = false
	/// The message whose `/api/send` this engine is currently running (paired with `store.holds`).
	private var activeSendingId: String?
	/// Set by `stop()`: the engine is being thrown away and starts no more work.
	private var isStopped = false
	/// Set when something was done on the device after the current run had passed the outbox.
	private var hasLocalChanges = false
	/// Set when a send-only pass was asked for while a run was under way, which may have passed
	/// the outbox already: that run makes one more outbox pass before it ends.
	private var outboxPassPending = false
	private var failureObservers: [UUID: AsyncStream<ActionFailure>.Continuation] = [:]
	/// A server error is tried again this often before the action is given up.
	static let maxAttempts = 5
	private var observers: [UUID: AsyncStream<SyncStatus>.Continuation] = [:]
	public private(set) var currentStatus: SyncStatus

	private static let bodyBatch = 20
	private static let bodyConcurrency = 4
	private static let folderConcurrency = 3
	/// More pages than any mailbox needs; a server that never stops saying "more" ends here.
	private static let pageCap = 5_000
	/// Counts that old are asked for again even when nothing changed that this device saw.
	static let countsMaxAge: TimeInterval = 5 * 60
	/// When the folder counts were last asked for. The server counts every message of the mailbox
	/// for them, and its database answers one query at a time: asked on every run, they kept the
	/// web's list waiting. A run that changed nothing keeps the counts it has.
	private var countsFetchedAt: Date?
	/// Set when something was sent to the server or a change came from it, until counts are asked for.
	/// A run that ends before the counts leaves it set for the next one.
	private var countsOutdated = false

	public init(
		api: any MailAPI, store: MailStore, settings: SyncSettings = SyncSettings(), attachments: AttachmentCache? = nil,
		uploads: LargeUploadCoordinator? = nil, isOnWiFi: @escaping @Sendable () -> Bool = { false }, now: @escaping @Sendable () -> Date = { Date() }
	) {
		self.uploads = uploads
		self.attachments = attachments
		self.isOnWiFi = isOnWiFi
		self.api = api
		self.store = store
		self.settings = settings
		self.now = now
		currentStatus = .idle(last: try? store.lastSync())
	}

	/// The current status first, then every change.
	public func statusUpdates() -> AsyncStream<SyncStatus> {
		let id = UUID()
		let (stream, continuation) = AsyncStream<SyncStatus>.makeStream(bufferingPolicy: .unbounded)
		continuation.yield(currentStatus)
		observers[id] = continuation
		continuation.onTermination = { [weak self] _ in Task { await self?.removeObserver(id) } }
		return stream
	}

	private func removeObserver(_ id: UUID) { observers[id] = nil }

	private func set(_ status: SyncStatus) {
		guard status != currentStatus else { return }
		currentStatus = status
		for observer in observers.values { observer.yield(status) }
	}

	/// Runs a sync, or joins the one that is running.
	public func syncNow() async {
		// A send-only pass under way (one a released message started, say) pulls nothing: it is waited for, not joined.
		while let running, runningSendsOnly { await running.value }
		await exclusively {
			// An action taken during a run is sent by another run right after it.
			for _ in 0..<4 {
				await self.run()
				guard await self.hasLocalChanges else { return }
			}
		}
	}

	/// Sends what waits in the outbox and nothing else: no changes are pulled. For a background
	/// wake, whose time is short. Joins a run that is under way instead, which sends again before
	/// it ends: it may have passed the outbox before a message became ready.
	public func sendOutgoingNow() async {
		if running != nil { outboxPassPending = true }
		await exclusively(sendsOnly: true) {
			do {
				try await self.flushDraftDeletions()
				try await self.sendOutgoing()
			} catch {
				await self.settle(error)
			}
		}
	}

	/// For a background wake of the uploads, once the system has delivered its events: starts
	/// the parts that are missing, handles every delivered part end, and sends what is ready.
	/// A part that ends during that pass and leaves its message ready gets another pass, so the
	/// message goes in this wake: once this returns, iOS may suspend the app at any moment.
	/// Sends only; nothing is pulled.
	public func sendAfterUploadEvents() async {
		guard let uploads else {
			await sendOutgoingNow()
			return
		}
		// The delivered ends first: a part that ended while the app was away is not started again.
		await uploads.eventsHandled()
		await uploads.resume()
		for _ in 0..<Self.wakeSendPasses {
			await uploads.eventsHandled()
			let ready = await uploads.readyCount
			await sendOutgoingNow()
			await uploads.eventsHandled()
			// Another pass for a message that became ready, or whose complete is still owed: no part
			// event would come to wake it. A failed complete counts as an attempt, so a complete that
			// keeps failing has failed its message before the passes run out.
			let becameReady = await uploads.readyCount != ready
			let completesDue = await uploads.hasCompletesDue()
			guard becameReady || completesDue else { return }
		}
	}

	/// Each pass sends what became ready during the one before, and a complete still owed uses up
	/// at most all its attempts.
	private static let wakeSendPasses = maxAttempts + 1

	/// Sends a message as soon as the end of its last part puts every large file on its draft,
	/// instead of at the next sync. Joins a run that is under way, which sends too.
	/// A part that finds the draft gone fails its message here at once, as a send that finds it gone does.
	public func sendWhenUploadsFinish() async {
		await uploads?.whenReady { [weak self] _ in
			Task { await self?.sendOutgoingNow() }
		}
		await uploads?.whenDraftGone { [weak self] id in
			try? await self?.failDraftGone(id)
		}
	}

	/// Cancels the run under way and waits for it to end; afterwards nothing starts any more.
	/// For an engine that is about to be thrown away, before its account's uploads are stopped.
	public func stop() async {
		isStopped = true
		guard let running else { return }
		running.cancel()
		await running.value
	}

	/// Runs `work` unless other work is under way, which is joined instead.
	private func exclusively(sendsOnly: Bool = false, _ work: @escaping @Sendable () async -> Void) async {
		guard !isStopped else { return }
		if let running {
			await running.value
			return
		}
		let task = Task {
			await work()
			await self.endRun()
		}
		running = task
		runningSendsOnly = sendsOnly
		await task.value
	}

	/// Makes the outbox passes asked for during the run, then ends it. Nothing is awaited between
	/// the last look at `outboxPassPending` and the end, so a request is never left behind.
	private func endRun() async {
		while outboxPassPending, !isStopped, !Task.isCancelled {
			outboxPassPending = false
			do {
				try await flushDraftDeletions()
				try await sendOutgoing()
			} catch {
				settle(error)
			}
		}
		outboxPassPending = false
		running = nil
		runningSendsOnly = false
	}

	/// The status a pass that ended with `error` leaves.
	private func settle(_ error: any Error) {
		switch error {
		case APIError.offline: set(.offline(last: try? store.lastSync()))
		case APIError.accessDenied: set(.accessDenied)
		case APIError.signedOut: set(.signedOut)
		case is CancellationError: break
		default: set(.failed(message: Self.reason(for: error)))
		}
	}

	// MARK: Actions

	/// Applies an action on the device at once and notes it for the server. The caller starts
	/// a sync to send it; a run that is already under way sends it when it ends.
	public func perform(_ action: MailAction, messageIds: [String]) {
		guard (try? store.perform(action, messageIds: messageIds, at: now())) != nil else { return }
		hasLocalChanges = true
	}

	/// Tells the engine that the store's outbox gained an entry it did not write itself.
	public func noteLocalChange() {
		hasLocalChanges = true
	}

	/// Actions the server refused, as they happen.
	public func actionFailures() -> AsyncStream<ActionFailure> {
		let id = UUID()
		let (stream, continuation) = AsyncStream<ActionFailure>.makeStream(bufferingPolicy: .unbounded)
		failureObservers[id] = continuation
		continuation.onTermination = { [weak self] _ in Task { await self?.removeFailureObserver(id) } }
		return stream
	}

	private func removeFailureObserver(_ id: UUID) { failureObservers[id] = nil }

	// MARK: Sending mail

	/// Why a message stays whose server draft vanished while its large files were going up. The app
	/// recognises it to show its own wording.
	public static let draftGoneReason = "Der Entwurf wurde auf einem anderen Gerät gelöscht oder gesendet."
	/// Why a message stays whose next part file does not fit in the free space of the phone.
	/// The app shows its own wording.
	public static let notEnoughSpaceReason = "not enough space"
	/// Why a message stays whose server draft went after `/api/send` was called without an answer:
	/// it may have gone out. The app recognises it to show its own wording.
	public static let maybeSentReason = "draft gone after send"
	/// Why a message stays whose send the server could not confirm (`delivery_unknown`,
	/// `delivery_status_pending`). It is never tried again by itself. The app shows its own wording.
	public static let deliveryUnclearReason = "delivery unclear"
	/// Why a message stays whose large files kept running into server errors. The app recognises
	/// it to show its own wording.
	public static let uploadFailedReason = "upload failed"
	/// Why a message stays whose finished large file is no longer on its server draft (ruling R18).
	/// "Try again" uploads it again. The app shows its own wording.
	public static let fileMissingOnDraftReason = "file missing on draft"
	/// Why a message stays that holds an empty file, which the server does not take. The app shows its own wording.
	public static let emptyFileReason = "empty file"

	/// Sends the messages that wait to go out, oldest first. Each one becomes a draft on the
	/// server and is sent from it: the draft goes with the send, so trying again after a lost
	/// answer finds no draft, and the message fails instead of going a second time. A message with large files is sent
	/// once they are all on its draft; until then it is skipped and the next one goes.
	///
	/// The composer and the upload coordinator write the stored message meanwhile, so every
	/// decision reads it again and every change goes through `updateOutgoing`, never an older copy.
	private func sendOutgoing() async throws {
		for listed in try store.outgoingMessages(in: [.queued]) {
			try Task.checkCancellation()
			let id = listed.id
			guard try await store.holds.acquireProcessing(id) else { continue }
			// Set once `/api/send` is called: a refusal from then on is the server saying it did not go.
			var sending = false
			// A hold that came during the send learns its outcome once this message is dealt with.
			defer {
				endSend()
				store.holds.endProcessing(id)
			}
			guard !store.holds.isHeld(id), let message = try store.outgoing(id: id), message.state == .queued else { continue }
			if let missing = message.attachments.first(where: { !FileManager.default.fileExists(atPath: $0.file.path) }) {
				try fail(id, reason: "attachment missing: \(missing.filename)")
				continue
			}
			// The file itself is asked: `size` is 0 too for a message stored before sizes were kept.
			if message.attachments.contains(where: { (try? $0.file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize == 0 }) {
				// Kept from before empty files were refused when attached. The message and its files stay.
				try fail(id, reason: Self.emptyFileReason)
				continue
			}
			do {
				if let draftId = message.serverDraftId {
					// The draft exists from an earlier try or was opened from the server: bring it up to date.
					try await api.updateDraft(id: draftId, message.payload)
				} else {
					// Noted first: an answer lost on the way leaves a draft only a repeated request finds.
					guard try store.updateOutgoing(id: id, { $0.draftRequested = true }) != nil else { continue }
					let draftId = try await api.createDraft(message.payload, requestId: id)
					// The same message's earlier draft, discarded but not yet deleted: wait until it is.
					if try store.pendingDraftDeletions().contains(draftId) { continue }
					guard try store.updateOutgoing(id: id, { $0.serverDraftId = draftId; $0.serverDraftOwned = true; $0.sendAttempted = false }) != nil else {
						// Discarded while the draft was being made.
						try store.queueDraftDeletion(draftId, at: now())
						continue
					}
				}
				try await removePendingFiles(of: id)
				// Taken into the composer while the draft was being brought up to date.
				guard !store.holds.isHeld(id), var current = try store.outgoing(id: id), current.state == .queued else { continue }
				if current.attachments.contains(where: \.large), let uploads {
					let outcome = try await uploads.advance(messageId: id)
					guard let after = try store.outgoing(id: id), after.state == .queued else { continue }
					current = after
					switch outcome {
					case .ready:
						break
					case .uploading:
						// Server errors of parts count as attempts too; a file that keeps failing is not tried for ever.
						if current.attempts >= Self.maxAttempts {
							await uploads.pause(messageId: id)
							try fail(id, reason: Self.uploadFailedReason)
						}
						continue
					case .failed(let reason):
						try fail(id, reason: reason)
						continue
					case .draftGone:
						// Never "it already went" (ruling R13). The files stay.
						try await failDraftGone(id)
						continue
					}
				}
				// Never while a large file is not on the draft, or a removed one may still be.
				guard !store.holds.isHeld(id), !current.hasUnfinishedUploads, current.pendingRemovals.isEmpty, let draftId = current.serverDraftId else { continue }
				if current.attachments.contains(where: \.large) {
					// The draft is asked what it holds (ruling R18): a finished file removed from it
					// elsewhere would otherwise go missing from the mail, and its copy here deleted.
					let onDraft = Set((try await api.draft(id: draftId).attachments ?? []).map(\.id))
					guard !store.holds.isHeld(id), let fresh = try store.outgoing(id: id), fresh.state == .queued, fresh.serverDraftId == draftId,
					      !fresh.hasUnfinishedUploads, fresh.pendingRemovals.isEmpty else { continue }
					current = fresh
					let missing = current.attachments.filter { $0.large && !onDraft.contains(current.uploads[$0.id]?.completedAttachmentId ?? "") }
					if !missing.isEmpty {
						// Not sent; the files stay. "Try again" uploads the missing ones again.
						try store.updateOutgoing(id: id) { message in
							guard message.state == .queued else { return }
							message.state = .failed(reason: Self.fileMissingOnDraftReason)
							for attachment in missing { message.uploads[attachment.id] = nil }
						}
						continue
					}
				}
				// A discarded message's file still waits to be taken off this draft: it would go along.
				if try store.pendingDraftFileRemovals().contains(where: { $0.draftId == draftId }) { continue }
				// Atomically claim the send only if no composer holds the message on any session.
				guard store.holds.tryBeginSending(id) else { continue }
				activeSendingId = id
				// Kept before the call: a draft missing afterwards may mean the message went.
				guard try store.updateOutgoing(id: id, { $0.sendAttempted = true }) != nil else { continue }
				sending = true
				try await api.send(current.payload, draftId: draftId, attachments: current.attachments, linkExpiryDays: current.linkExpiryDays)
				countsOutdated = true
				try await finishOutgoing(current)
			} catch {
				switch error {
				case APIError.offline, APIError.accessDenied, APIError.signedOut, is CancellationError:
					throw error
				case APIError.notFound:
					// The draft is gone: deleted or sent elsewhere, or sent from here with the answer lost.
					// Never finished and never tried again by itself (ruling R13): the files stay.
					try await failDraftGone(id)
				case APIError.deliveryUnclear:
					// The server does not know whether it went and lets the draft go again: only the user decides.
					try fail(id, reason: Self.deliveryUnclearReason)
				case APIError.tooLarge, APIError.linksUnavailable:
					// Trying again changes nothing: the message says why it stays.
					try fail(id, reason: Self.reason(for: error), refusedSend: sending)
				case APIError.server(let status, _) where (400..<500).contains(status) && status != 408:
					try fail(id, reason: Self.reason(for: error), refusedSend: sending)
				default:
					// A server error leaves the message waiting; the next run tries again, safely.
					// A server that keeps failing is not tried for ever: the user is told instead.
					let saved = try store.updateOutgoing(id: id) { message in
						message.attempts += 1
						if message.attempts >= Self.maxAttempts, message.state == .queued { message.state = .failed(reason: Self.reason(for: error)) }
					}
					if let saved, saved.state != .queued, saved.attachments.contains(where: \.large) { await uploads?.pause(messageId: id) }
				}
			}
		}
	}

	private func endSend() {
		guard let id = activeSendingId else { return }
		activeSendingId = nil
		store.holds.endSending(id)
	}

	/// Marks a waiting message as refused, unless it was taken back into the composer meanwhile.
	/// `refusedSend` says the refusal answered `/api/send`: the server did not send it, so a draft
	/// missing later does not read as "maybe sent" (ruling R12). A 5xx or a lost answer keeps the attempt.
	private func fail(_ id: String, reason: String, refusedSend: Bool = false) throws {
		try store.updateOutgoing(id: id) { message in
			guard message.state == .queued else { return }
			message.state = .failed(reason: reason)
			if refusedSend { message.sendAttempted = false }
		}
	}

	/// Fails a message whose server draft vanished, keeping its files: `maybeSentReason` once
	/// `/api/send` was called for it, `draftGoneReason` before. The draft and its uploads are
	/// forgotten; the composer sends the message again only as a new one (`mustBeSentAsNew`), since
	/// a draft made again from the same id would be sent a second time. The old draft is queued
	/// for deletion in case it still exists (only drafts are deleted, never sent mail), and the
	/// coordinator drops its verdict about it.
	private func failDraftGone(_ id: String) async throws {
		await uploads?.pause(messageId: id)
		var oldDraftId: String?
		try store.updateOutgoing(id: id) { message in
			guard message.state == .queued else { return }
			oldDraftId = message.serverDraftId
			message.state = .failed(reason: message.sendAttempted ? Self.maybeSentReason : Self.draftGoneReason)
			Self.leaveServerDraft(&message)
		}
		if let oldDraftId { try store.queueDraftDeletion(oldDraftId, at: now()) }
		await uploads?.forget(messageId: id)
	}

	/// Forgets everything the message had on its server draft.
	private static func leaveServerDraft(_ message: inout OutgoingMessage) {
		message.serverDraftId = nil
		message.serverDraftOwned = false
		message.uploads = [:]
		message.pendingRemovals = []
		message.sendAttempted = false
		message.draftRequested = false
	}

	/// Removes from the draft the large files taken off the message while removing them failed:
	/// the upload if it is unfinished, and the file it became. Either being gone already is fine.
	private func removePendingFiles(of id: String) async throws {
		guard let message = try store.outgoing(id: id), let draftId = message.serverDraftId else { return }
		for serverId in message.pendingRemovals {
			do { try await api.abandonUpload(draftId: draftId, uploadId: serverId) } catch APIError.notFound {}
			do { try await api.removeDraftAttachment(draftId: draftId, attachmentId: serverId) } catch APIError.notFound {}
			try store.updateOutgoing(id: id) { $0.pendingRemovals.removeAll { $0 == serverId } }
		}
	}

	private func finishOutgoing(_ message: OutgoingMessage) async throws {
		try store.deleteOutgoing(id: message.id)
		for attachment in message.attachments { try? FileManager.default.removeItem(at: attachment.file) }
		await uploads?.deletePartFiles(messageId: message.id)
	}

	/// Deletes the server drafts of discarded messages. Runs before anything is sent, so a message
	/// queued again gets a fresh draft instead of the one about to go. A server error waits for the next run.
	private func flushDraftDeletions() async throws {
		// Files of discarded messages on drafts that stay (ruling R17): the unfinished upload is
		// abandoned and the file it became removed. Either being gone already is fine.
		for removal in try store.pendingDraftFileRemovals() {
			try Task.checkCancellation()
			do {
				do { try await api.abandonUpload(draftId: removal.draftId, uploadId: removal.serverId) } catch APIError.notFound {}
				do { try await api.removeDraftAttachment(draftId: removal.draftId, attachmentId: removal.serverId) } catch APIError.notFound {}
				try store.completeDraftFileRemoval(draftId: removal.draftId, serverId: removal.serverId)
			} catch {
				switch error {
				case APIError.offline, APIError.accessDenied, APIError.signedOut, is CancellationError:
					throw error
				default:
					continue
				}
			}
		}
		// A draft whose id was never learned is asked for again by its request id, which finds the
		// same draft (or makes one), and deleted.
		for request in try store.pendingDraftRequests() {
			try Task.checkCancellation()
			do {
				let draftId = try await api.createDraft(request.payload, requestId: request.requestId)
				try await api.deleteDraft(id: draftId)
				try store.completeDraftDeletion(request.key)
			} catch {
				switch error {
				case APIError.offline, APIError.accessDenied, APIError.signedOut, is CancellationError:
					throw error
				case APIError.notFound:
					// Gone, or already sent: nothing to delete.
					try store.completeDraftDeletion(request.key)
				default:
					continue
				}
			}
		}
		for draftId in try store.pendingDraftDeletions() {
			try Task.checkCancellation()
			do {
				try await api.deleteDraft(id: draftId)
				try store.completeDraftDeletion(draftId)
			} catch {
				switch error {
				case APIError.offline, APIError.accessDenied, APIError.signedOut, is CancellationError:
					throw error
				case APIError.notFound:
					try store.completeDraftDeletion(draftId)
				default:
					continue
				}
			}
		}
	}

	// MARK: For the composer

	/// Stops the message's uploads while it is open in the composer. Finished parts stay on the server.
	public func pauseUploads(messageId: String) async {
		await uploads?.pause(messageId: messageId)
	}

	/// Takes a message into the composer: until `releaseOutgoing`, no run uploads or sends it, so it
	/// cannot go out while it is being changed. Its running uploads stop; finished parts stay.
	/// A send already under way is waited for. False when the message is no longer stored then
	/// (it went, or was thrown away): the composer must not open it. The hold stays until released.
	@discardableResult
	public func holdOutgoing(id: String, owner: UUID? = nil) async -> Bool {
		let token = owner ?? engineId
		store.holds.hold(id, owner: token, counted: owner == nil)
		await uploads?.pause(messageId: id)
		await store.holds.waitWhileSending(id)
		await store.holds.waitWhileKeeping(id)
		return (try? store.outgoing(id: id)) != nil
	}

	/// Gives a message back to the outbox once the composer has saved, sent or discarded it. Its
	/// uploads may go on again; a message still waiting gets an outbox pass, which starts them.
	public func releaseOutgoing(id: String, owner: UUID? = nil) async {
		let token = owner ?? engineId
		// A release while the change is being kept would give the stored original back before the
		// composer writes the change; the composer that keeps it releases it afterwards.
		guard store.holds.release(id, owner: token, counted: owner == nil) else { return }
		await uploads?.unpause(messageId: id)
		guard uploads != nil, (try? store.outgoing(id: id))?.state == .queued else { return }
		Task { await self.sendOutgoingNow() }
	}

	/// Keeps the message held across sessions after a composer closed without saving its edits,
	/// releasing only this holder's active hold so a later composer that writes or discards it can clear it.
	public func keepHeldAfterFailedSave(id: String, owner: UUID? = nil) {
		store.holds.keepAfterFailedSave(id, owner: owner ?? engineId, counted: owner == nil)
	}

	/// Takes the large files removed in the composer off the server draft and returns `current`
	/// without their upload state. Never fails: a removal that cannot be made now is kept in
	/// `pendingRemovals`, and the message is not sent until the outbox has made it.
	public func reconcileUploads(previous: OutgoingMessage, current: OutgoingMessage, owner: UUID? = nil) async -> OutgoingMessage {
		let token = owner ?? engineId
		store.holds.beginKeeping(previous.id, owner: token)
		defer { store.holds.endKeeping(previous.id, owner: token) }
		var result = current
		// What a part's end decided is about files the message may no longer have.
		if previous.attachments != current.attachments { await uploads?.forget(messageId: previous.id) }
		let kept = Set(current.attachments.filter(\.large).map(\.id))
		for attachment in previous.attachments where attachment.large && !kept.contains(attachment.id) {
			result.uploads[attachment.id] = nil
			var removal = previous
			removal.attachments = [attachment]
			var removed = false
			if let uploads { removed = (try? await uploads.reconcile(previous: removal, current: current)) != nil }
			if !removed {
				let state = (try? store.outgoing(id: previous.id))?.uploads[attachment.id] ?? previous.uploads[attachment.id]
				if let serverId = state?.completedAttachmentId ?? state?.serverUploadId, !result.pendingRemovals.contains(serverId) {
					result.pendingRemovals.append(serverId)
				}
			}
		}
		return result
	}

	/// Queues the deletion of the message's server draft and returns the message without it, its
	/// upload state and its pending removals: kept on the device as a draft, it holds no files on the server.
	/// A message whose send was attempted keeps its draft and the attempt (ruling R17): sent again, it
	/// then finds the draft gone and says it may have gone, instead of going out a second time.
	public func discardServerDraft(of message: OutgoingMessage, owner: UUID? = nil) async -> OutgoingMessage {
		let token = owner ?? engineId
		store.holds.beginKeeping(message.id, owner: token)
		defer { store.holds.endKeeping(message.id, owner: token) }
		if message.sendAttempted || (try? store.outgoing(id: message.id))?.sendAttempted == true { return message }
		await uploads?.pause(messageId: message.id)
		// A start or complete under way lands first, so nothing of it is written after the draft is given up.
		await uploads?.waitUntilIdle(messageId: message.id)
		guard let draftId = message.serverDraftId ?? (try? store.outgoing(id: message.id))?.serverDraftId else { return message }
		guard (try? store.queueDraftDeletion(draftId, at: now())) != nil else { return message }
		hasLocalChanges = true
		await uploads?.forget(messageId: message.id)
		_ = try? store.updateOutgoing(id: message.id, Self.leaveServerDraft)
		// The deletion goes now, not with the next sync; only once the message no longer names the draft.
		Task { await self.sendOutgoingNow() }
		await uploads?.deletePartFiles(messageId: message.id)
		var kept = message
		Self.leaveServerDraft(&kept)
		return kept
	}

	/// Throws a waiting or refused message away: its uploads stop, its server draft is queued for
	/// deletion (or, for a draft that stays, its large files), and the message goes with its files.
	public func discardOutgoing(id: String) async {
		await uploads?.pause(messageId: id)
		// A start or complete under way lands first, so what it put on the draft is known below.
		await uploads?.waitUntilIdle(messageId: id)
		await uploads?.forget(messageId: id)
		// The row goes and the deletion is queued in one transaction: one never happens without the other.
		guard let message = try? store.discardOutgoing(id: id, at: now()) else { return }
		// Clear any failed-save hold only once the row is durably gone from the store.
		store.holds.clearFailedSave(id)
		if message.serverDraftId != nil || message.draftRequested {
			hasLocalChanges = true
			// What was queued for the server goes now, not with the next sync.
			Task { await self.sendOutgoingNow() }
		}
		for attachment in message.attachments { try? FileManager.default.removeItem(at: attachment.file) }
		await uploads?.deletePartFiles(messageId: id)
	}

	/// Sends what waits in the outbox, oldest first, before anything is pulled: the server must
	/// know what the user did before the device asks what changed.
	private func flushOutbox() async throws {
		for operation in try store.pendingOperations() {
			try Task.checkCancellation()
			do {
				try await send(operation)
				countsOutdated = true
				try store.completeOperation(operation.id)
			} catch {
				switch error {
				case APIError.offline, APIError.accessDenied, APIError.signedOut, is CancellationError:
					// Nothing is wrong with the action itself: it waits.
					throw error
				case APIError.notFound:
					// The message is gone on the server; the next pull removes it here too.
					try store.completeOperation(operation.id)
				case APIError.tooLarge, APIError.linksUnavailable:
					try giveUp(operation, because: error)
				case APIError.server(let status, _) where (400..<500).contains(status) && status != 408:
					try giveUp(operation, because: error)
				default:
					// A server error or a throttled request: the action stays and is tried again.
					guard try store.noteAttempt(operation.id) < Self.maxAttempts else {
						try giveUp(operation, because: error)
						continue
					}
					throw error
				}
			}
		}
	}

	private func giveUp(_ operation: PendingOperation, because error: any Error) throws {
		try store.revertOperation(operation.id)
		let failure = ActionFailure(action: operation.action, messageIds: operation.messageIds, reason: Self.reason(for: error))
		for observer in failureObservers.values { observer.yield(failure) }
	}

	private func send(_ operation: PendingOperation) async throws {
		let ids = operation.messageIds
		switch operation.action {
		case .markRead(let read): try await api.bulk(action: read ? "read" : "unread", messageIds: ids, folderId: nil)
		case .archive: try await api.bulk(action: "archive", messageIds: ids, folderId: nil)
		case .trash: try await api.bulk(action: "trash", messageIds: ids, folderId: nil)
		case .spam: try await api.bulk(action: "spam", messageIds: ids, folderId: nil)
		case .moveToInbox: try await api.bulk(action: "inbox", messageIds: ids, folderId: nil)
		case .moveToFolder(let folderId): try await api.bulk(action: "folder", messageIds: ids, folderId: folderId)
		case .deletePermanently: try await api.bulk(action: "delete", messageIds: ids, folderId: nil)
		case .star(let starred): try await each(ids) { try await self.api.star(messageId: $0, starred: starred) }
		case .snooze(let until): try await each(ids) { try await self.api.snooze(messageId: $0, until: until) }
		case .unsnooze: try await each(ids) { try await self.api.snooze(messageId: $0, until: nil) }
		}
	}

	/// For routes that take one message: a message that is gone does not hold up the others.
	private func each(_ ids: [String], _ call: (String) async throws -> Void) async throws {
		for id in ids {
			do { try await call(id) } catch APIError.notFound { continue }
		}
	}

	private func run() async {
		let firstRun = ((try? store.cursor()) ?? nil) == nil
		set(.syncing(firstRun: firstRun))
		hasLocalChanges = false
		do {
			try await flushDraftDeletions()
			try await sendOutgoing()
			try await flushOutbox()
			try await pullChanges()
			try await refreshMailboxes()
			let windowStart = now().addingTimeInterval(-Double(settings.days) * 86_400)
			try await fetchBodies(newerThan: windowStart)
			try store.trimBodies(olderThan: windowStart)
			try await fetchAttachments(newerThan: windowStart)
			try attachments?.prune(keeping: try store.attachmentIds())
			try store.markSynced(at: now())
			set(.idle(last: now()))
		} catch is CancellationError {
			set(.idle(last: try? store.lastSync()))
		} catch {
			settle(error)
		}
	}

	/// A few words that tell one failure from another on the phone: the status the server gave
	/// and its own wording, or what kind of error it was on the device.
	static func reason(for error: any Error) -> String {
		switch error {
		case APIError.server(let status, let message):
			return [status > 0 ? String(status) : "sync did not settle", message].compactMap { $0 }.joined(separator: " ")
		case APIError.rateLimited: return "429"
		case APIError.tooLarge(let message): return ["413", message.isEmpty ? nil : message].compactMap { $0 }.joined(separator: " ")
		case APIError.linksUnavailable: return "409 LINKS_UNAVAILABLE"
		case APIError.notFound: return "404"
		case APIError.decoding: return "unreadable answer"
		default: return String(String(describing: type(of: error)).prefix(40))
		}
	}

	private func pullChanges() async throws {
		var resets = 0
		for _ in 0..<Self.pageCap {
			try Task.checkCancellation()
			let cursor = try store.cursor()
			let page = try await api.sync(cursor: cursor, days: settings.days, limit: settings.pageSize)
			// The server no longer knows where this device stands, or the account reads other
			// mailboxes than before: what is stored cannot be patched up, so start over.
			let mailboxesChanged = try cursor != nil && store.mailboxIds().map { $0 != page.mailboxIds.sorted() } == true
			if page.reset || mailboxesChanged {
				countsOutdated = true
				resets += 1
				guard resets <= 2 else { throw APIError.server(status: 0, message: nil) }
				try store.reset()
				continue
			}
			try store.apply(page)
			if !page.messages.isEmpty || !page.removed.isEmpty { countsOutdated = true }
			if !page.more { return }
		}
		throw APIError.server(status: 0, message: nil)
	}

	private func refreshMailboxes() async throws {
		let api = self.api
		let mailboxes = try await api.mailboxes()
		// Keep the server's mailbox order even if the responses arrive out of order.
		// Only replace the cached tree after every request has succeeded.
		let folders = try await withThrowingTaskGroup(of: (Int, [FolderInfo]).self) { group in
			var results = Array(repeating: [FolderInfo](), count: mailboxes.count)
			var next = mailboxes.enumerated().makeIterator()
			func add() {
				guard let (index, mailbox) = next.next() else { return }
				group.addTask {
					try Task.checkCancellation()
					return (index, try await api.folders(mailboxId: mailbox.id))
				}
			}
			for _ in 0..<Self.folderConcurrency { add() }
			while let (index, folders) = try await group.next() {
				results[index] = folders
				add()
			}
			return results.flatMap { $0 }
		}
		let counts: MailCounts
		if countsOutdated || countsFetchedAt.map({ now().timeIntervalSince($0) >= Self.countsMaxAge }) ?? true {
			counts = try await api.counts(mailboxId: nil)
			countsFetchedAt = now()
			countsOutdated = false
		} else {
			counts = try store.mailboxTree().counts
		}
		try store.replaceMailboxes(mailboxes, folders: folders, counts: counts)
	}

	/// Fetches the content of the mail inside the window, newest first and a few at a time.
	/// A body that cannot be fetched is left for the next run; losing the connection ends this one.
	private func fetchBodies(newerThan windowStart: Date) async throws {
		var failed: Set<String> = []
		while true {
			try Task.checkCancellation()
			let waiting = try store.messagesNeedingBody(newerThan: windowStart, limit: Self.bodyBatch + failed.count)
			let batch = Array(waiting.filter { !failed.contains($0) }.prefix(Self.bodyBatch))
			if batch.isEmpty { return }
			let api = api
			let store = store
			let failures = try await withThrowingTaskGroup(of: String?.self) { group in
				var failures: [String] = []
				var next = batch.makeIterator()
				func add() {
					guard let id = next.next() else { return }
					group.addTask {
						do {
							try store.saveBody(try await api.message(id: id))
							return nil
						} catch APIError.offline {
							throw APIError.offline
						} catch APIError.accessDenied {
							throw APIError.accessDenied
						} catch APIError.signedOut {
							throw APIError.signedOut
						} catch is CancellationError {
							throw CancellationError()
						} catch {
							return id
						}
					}
				}
				for _ in 0..<Self.bodyConcurrency { add() }
				while let failure = try await group.next() {
					if let failure { failures.append(failure) }
					add()
				}
				return failures
			}
			failed.formUnion(failures)
		}
	}

	/// Fetches the smaller attachments of the mail inside the window so they open offline.
	/// Skipped off Wi-Fi unless the user allowed mobile data. One that fails waits for the next run.
	private func fetchAttachments(newerThan windowStart: Date) async throws {
		guard let attachments, settings.autoAttachmentBytes > 0, isOnWiFi() || !settings.attachmentsOnWiFiOnly else { return }
		for attachment in try store.attachments(newerThan: windowStart, maxBytes: settings.autoAttachmentBytes) where attachments.file(for: attachment) == nil {
			try Task.checkCancellation()
			do {
				_ = try await download(attachment, into: attachments)
			} catch APIError.offline {
				throw APIError.offline
			} catch APIError.accessDenied {
				throw APIError.accessDenied
			} catch APIError.signedOut {
				throw APIError.signedOut
			} catch is CancellationError {
				throw CancellationError()
			} catch {
				continue
			}
		}
	}

	private func download(_ attachment: AttachmentInfo, into cache: AttachmentCache) async throws -> URL {
		let downloaded = try await api.attachment(messageId: attachment.messageId, attachmentId: attachment.id, filename: attachment.filename)
		return try cache.store(downloaded, for: attachment)
	}

	/// The attachment as a file, from the device when it is there and from the server otherwise.
	public func attachmentFile(_ attachment: AttachmentInfo) async throws -> URL {
		if let file = attachments?.file(for: attachment) { return file }
		guard let attachments else {
			return try await api.attachment(messageId: attachment.messageId, attachmentId: attachment.id, filename: attachment.filename)
		}
		return try await download(attachment, into: attachments)
	}

	/// The message with its content, fetching the content when the device does not hold it yet.
	public func fetchBody(messageId: String) async throws -> StoredMessage {
		if let stored = try store.message(id: messageId), stored.body != nil { return stored }
		try store.saveBody(try await api.message(id: messageId))
		guard let stored = try store.message(id: messageId) else { throw APIError.notFound }
		return stored
	}
}
