import Foundation

/// Where the large files of a queued message stand, for the outbox.
public enum UploadOutcome: Equatable, Sendable {
	/// Every large file is on the draft: the message can be sent.
	case ready
	/// Files are still going up; `fraction` of their bytes are on the server.
	case uploading(fraction: Double)
	/// The server refused a file; `reason` is its wording.
	case failed(reason: String)
	/// The server draft is gone, deleted or sent from another device.
	case draftGone
}

/// Drives each large file of the account's queued messages through the server's upload routes:
/// start, parts through the background transfer, complete. Every change of a file's state is
/// stored before more work starts, so an app ended at any point resumes where it was.
public actor LargeUploadCoordinator {
	private let accountId: String
	private let api: any MailAPI
	private let store: MailStore
	private let transfer: any PartTransfer
	private let partsDirectory: URL
	private let requestForPart: @Sendable (String, String, Int) throws -> URLRequest
	/// Whether the app is on screen; only then are parts prepared beyond the background window.
	private let isForeground: @Sendable () -> Bool
	/// Bytes free on the volume of a folder; nil when it cannot be told.
	private let freeSpace: @Sendable (URL) -> Int64?

	/// The most part files prepared at once while the app is on screen, and the room left free beside them.
	static let foregroundPartBytes: Int64 = 1_000_000_000
	public static let diskReserve: Int64 = 500_000_000

	/// Parts handed to the transfer, or about to be, whose end has not been handled.
	private var inFlight: Set<PartRef> = []
	/// Parts planned whose task is not created yet.
	private var starting: Set<PartRef> = []
	/// Bytes sent of each part on its way.
	private var sent: [PartRef: Int64] = [:]
	/// Files with a start, complete or settle call under way, as `messageId|attachmentId`.
	private var busy: Set<String> = []
	/// Calls waiting for a file to stop being busy, by the same key.
	private var idleWaiters: [String: [CheckedContinuation<Void, Never>]] = [:]
	/// Files removed in the composer, by the same key: nothing of theirs starts again.
	private var removedFiles: Set<String> = []
	/// Messages open in the composer: nothing of theirs starts until they are advanced again.
	private var paused: Set<String> = []
	/// Set while another account is active: parts are recorded, none are started.
	private var suspended = false
	/// A part was redirected to the Access sign-in: nothing starts until the next `advance` says so.
	private var needsSignIn = false
	/// What a part's end decided for its message, handed out by the next `advance`.
	private var verdicts: [String: UploadOutcome] = [:]
	/// Calls waiting for the events delivered before them to be handled, by marker.
	private var markerWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
	/// Set once `run()` has ended: no marker is read any more.
	private var readingEnded = false
	/// How often a part's end left a message with every large file on its draft.
	public private(set) var readyCount = 0
	/// Told the message id when a part's end left every large file of it on its draft.
	private var onReady: (@Sendable (String) -> Void)?
	/// Told the message id when a part's end found its server draft gone; without it, the next `advance` says so.
	private var onDraftGone: (@Sendable (String) async -> Void)?
	/// Uploads whose parts the server was asked for in this process, as `messageId|attachmentId|uploadId`:
	/// answers may have been lost while the app was away, so a stored upload is asked once before it goes on,
	/// and none of its parts is planned until the server has answered.
	private var checkedUploads: Set<String> = []
	/// How long a start or complete that failed with nothing of its message on the way waits before it goes again.
	private let retryDelay: Duration
	/// Messages with such a retry waiting.
	private var retrying: Set<String> = []

	public init(accountId: String, api: any MailAPI, store: MailStore, transfer: any PartTransfer, partsDirectory: URL,
	            requestForPart: @escaping @Sendable (String, String, Int) throws -> URLRequest,
	            isForeground: @escaping @Sendable () -> Bool = { false },
	            freeSpace: @escaping @Sendable (URL) -> Int64? = LargeUploadCoordinator.availableCapacity(at:),
	            retryDelay: Duration = .seconds(20)) {
		self.retryDelay = retryDelay
		self.isForeground = isForeground
		self.freeSpace = freeSpace
		self.accountId = accountId
		self.api = api
		self.store = store
		self.transfer = transfer
		self.partsDirectory = partsDirectory
		self.requestForPart = requestForPart
	}

	/// Bytes free for the user's own files on the volume of a folder; nil when it cannot be told.
	public static func availableCapacity(at folder: URL) -> Int64? {
		(try? folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?.volumeAvailableCapacityForImportantUsage
	}

	/// How many parts may be on their way now: on screen, as many as fit in the smaller of
	/// `foregroundPartBytes` and the free space less `diskReserve`; in the background, the fixed window.
	private func window() -> PartPlanner.Window {
		guard isForeground() else { return .background }
		try? FileManager.default.createDirectory(at: partsDirectory, withIntermediateDirectories: true)
		// Space that cannot be told is not "no space": the fixed window then.
		guard let free = freeSpace(partsDirectory) else { return .background }
		return .foreground(bytes: min(Self.foregroundPartBytes, max(0, free - Self.diskReserve)))
	}

	// MARK: For the outbox

	/// True while `messageId` is paused locally or held by any composer of this account.
	private func isPaused(_ messageId: String) -> Bool {
		paused.contains(messageId) || store.holds.isHeld(messageId)
	}

	/// Moves the message's large files on as far as possible now. Needs its `serverDraftId`.
	public func advance(messageId: String) async throws -> UploadOutcome {
		paused.remove(messageId)
		suspended = false
		if isPaused(messageId) { return .uploading(fraction: progress(messageId: messageId)) }
		if needsSignIn {
			needsSignIn = false
			throw APIError.accessDenied
		}
		if let verdict = verdicts.removeValue(forKey: messageId) { return verdict }
		do {
			let outcome = try await drive(messageId)
			if outcome == .draftGone { await cancelParts { $0.messageId == messageId } }
			return outcome
		} catch {
			guard let reason = Self.refusal(error) else {
				// The caller counts the attempt; with nothing of the message on its way, the call goes again by itself.
				if Self.isServerFailure(error) { await retryLater(messageId) }
				throw error
			}
			await cancelParts { $0.messageId == messageId }
			return .failed(reason: reason)
		}
	}

	/// Starts what is missing for every queued message with unfinished uploads: at start and on a background wake.
	public func resume() async {
		suspended = false
		guard !needsSignIn, let messages = try? store.outgoingMessages(in: [.queued]) else { return }
		for message in messages where message.hasUnfinishedUploads && message.serverDraftId != nil && !isPaused(message.id) && verdicts[message.id] == nil {
			do {
				let outcome = try await drive(message.id)
				if outcome == .draftGone { await decide(message.id, .draftGone) }
			} catch {
				await absorb(error, of: message.id)
				if needsSignIn { return }
			}
		}
	}

	/// Cancels the message's parts, while it is open in the composer. Finished parts stay on the server.
	public func pause(messageId: String) async {
		paused.insert(messageId)
		await cancelParts { $0.messageId == messageId }
	}

	/// Lets the message's files go on again once the composer has given it back. The outbox starts them.
	public func unpause(messageId: String) {
		paused.remove(messageId)
	}

	/// Deletes the part files kept for the message: once it is sent, thrown away or no longer on its server draft.
	public func deletePartFiles(messageId: String) {
		try? FileManager.default.removeItem(at: partsDirectory.appending(path: messageId, directoryHint: .isDirectory))
	}

	/// Drops what a part's end decided for the message, once the outbox has acted on it or the
	/// message has left its server draft: a verdict about an old draft must not fail a new one.
	public func forget(messageId: String) {
		verdicts[messageId] = nil
	}

	/// Cancels every part of this account, when another account becomes active.
	public func cancelAll() async {
		suspended = true
		await cancelParts { _ in true }
	}

	/// Brings the server draft in line with files removed in the composer: a finished one is
	/// removed from the draft, an unfinished upload is abandoned, and its state is dropped.
	public func reconcile(previous: OutgoingMessage, current: OutgoingMessage) async throws {
		let kept = Set(current.attachments.filter(\.large).map(\.id))
		let removed = previous.attachments.filter { $0.large && !kept.contains($0.id) }
		guard !removed.isEmpty else { return }
		let messageId = previous.id
		for attachment in removed {
			let attachmentId = attachment.id
			let key = Self.key(messageId, attachmentId)
			removedFiles.insert(key)
			await cancelParts { $0.messageId == messageId && $0.attachmentId == attachmentId }
			// A start or complete under way lands first, so what it did is undone below.
			await waitUntilIdle(key)
			let stored = try store.outgoing(id: messageId)
			if let draftId = stored?.serverDraftId ?? previous.serverDraftId, let state = stored?.uploads[attachmentId] ?? previous.uploads[attachmentId] {
				if let done = state.completedAttachmentId {
					try await api.removeDraftAttachment(draftId: draftId, attachmentId: done)
				} else if let uploadId = state.serverUploadId {
					// Its complete may have gone through with the answer lost: the file it became
					// has the upload's id and is removed too. Either call finding nothing is fine.
					try await api.abandonUpload(draftId: draftId, uploadId: uploadId)
					try await api.removeDraftAttachment(draftId: draftId, attachmentId: uploadId)
				}
			}
			try? FileManager.default.removeItem(at: directory(messageId, attachmentId))
			try store.updateOutgoing(id: messageId) { $0.uploads[attachmentId] = nil }
		}
	}

	/// The share of the message's large bytes on the server, counting parts on their way.
	public func progress(messageId: String) -> Double {
		guard let message = try? store.outgoing(id: messageId) else { return 0 }
		var total = 0.0
		var done = 0.0
		for attachment in message.attachments where attachment.large {
			total += Double(attachment.size)
			guard let state = message.uploads[attachment.id] else { continue }
			if state.isComplete {
				done += Double(attachment.size)
				continue
			}
			guard let partSize = state.partSize else { continue }
			for part in state.uploaded { done += Double(Self.bytes(of: part, partSize: partSize, size: attachment.size)) }
			for (ref, bytes) in sent where ref.messageId == messageId && ref.attachmentId == attachment.id && !state.uploaded.contains(ref.part) {
				done += Double(min(Int(bytes), Self.bytes(of: ref.part, partSize: partSize, size: attachment.size)))
			}
		}
		return total > 0 ? min(1, done / total) : 0
	}

	/// Sets what is told when a part's end leaves a message ready to send: nobody else is
	/// waiting for that moment, so without it the message would wait for the next sync.
	public func whenReady(_ handler: (@Sendable (String) -> Void)?) {
		onReady = handler
	}

	/// Sets what is told when a part's end finds the message's server draft gone, so the message
	/// fails at once instead of waiting with a verdict in memory for an `advance` that may not come.
	public func whenDraftGone(_ handler: (@Sendable (String) async -> Void)?) {
		onDraftGone = handler
	}

	/// Returns once no start, complete or settle call of the message's files is under way.
	public func waitUntilIdle(messageId: String) async {
		while let key = busy.first(where: { $0.hasPrefix(messageId + "|") }) {
			await waitUntilIdle(key)
		}
	}

	/// Whether a queued message has a file with every part on the server and its complete still owed:
	/// no part's end will come to finish it, so a wake makes another pass.
	public func hasCompletesDue() -> Bool {
		guard !suspended, !needsSignIn, let messages = try? store.outgoingMessages(in: [.queued]) else { return false }
		return messages.contains { message in
			message.serverDraftId != nil && !isPaused(message.id) && verdicts[message.id] == nil && message.attachments.contains { attachment in
				guard attachment.large, let state = message.uploads[attachment.id], !state.isComplete, state.serverUploadId != nil, let parts = state.parts, parts >= 1 else { return false }
				return (1...parts).allSatisfy(state.uploaded.contains)
			}
		}
	}

	/// Returns once every event the transfer delivered before this call has been handled,
	/// including what handling it started: completes, and the parts that follow.
	public func eventsHandled() async {
		guard !readingEnded else { return }
		let id = UUID()
		await withCheckedContinuation { continuation in
			markerWaiters[id] = continuation
			transfer.mark(id)
		}
	}

	// MARK: Events of the transfer

	/// Reads the transfer's events for as long as the coordinator lives. The only reader of them.
	public func run() async {
		deleteStrayPartFiles()
		for await event in transfer.events { await handle(event) }
		// Replaced or retired: no marker comes any more, so nobody waits for one.
		readingEnded = true
		for waiter in markerWaiters.values { waiter.resume() }
		markerWaiters.removeAll()
	}

	public func handle(_ event: PartEvent) async {
		switch event {
		case let .progress(ref, bytes):
			guard ref.accountId == accountId else { return }
			sent[ref] = bytes
		case let .finished(ref, status, error):
			guard ref.accountId == accountId else { return }
			await finished(ref, status: status, error: error)
		case let .marker(id):
			markerWaiters.removeValue(forKey: id)?.resume()
		}
	}

	private func finished(_ ref: PartRef, status: Int?, error: URLError?) async {
		// An end that arrives after its part was started again belongs to the earlier task:
		// the new task, its slot and its file stay.
		let running = await transfer.running()
		let again = running.contains(ref) || starting.contains(ref)
		if !again {
			inFlight.remove(ref)
			sent[ref] = nil
			deletePartFile(ref)
		}
		if let status, (200..<300).contains(status) {
			// The server has the part, however late the answer. A part that went up forgives the
			// errors before it (ruling R15): scattered ones must not stop a long upload.
			_ = try? store.updateOutgoing(id: ref.messageId) { message in
				guard message.serverDraftId != nil, message.attachments.contains(where: { $0.id == ref.attachmentId && $0.large }),
				      var state = message.uploads[ref.attachmentId], state.serverUploadId != nil, let parts = state.parts, (1...parts).contains(ref.part) else { return }
				state.uploaded.insert(ref.part)
				message.uploads[ref.attachmentId] = state
				if message.state == .queued { message.attempts = 0 }
			}
			await proceed(ref.messageId)
			return
		}
		guard !again else { return }
		// The end of a part of a file removed, finished or started again meanwhile says nothing about the message now.
		if error?.code != .cancelled, error?.code != .userAuthenticationRequired, !isCurrentUpload(ref) {
			await replanOthers()
			return
		}
		switch (status, error?.code) {
		case (_, .cancelled?):
			// Paused or cancelled on purpose: started again when the message is advanced. Its slot goes to the others.
			await replanOthers()
		case (nil, .userAuthenticationRequired?):
			needsSignIn = true
		case (404?, _):
			do {
				if try await settle(ref.messageId, ref.attachmentId) == .draftGone {
					await decide(ref.messageId, .draftGone)
					await replanOthers()
					return
				}
			} catch {
				await absorb(error, of: ref.messageId)
				return
			}
			await proceed(ref.messageId)
		case let (status?, _) where Self.isRefusal(status):
			await decide(ref.messageId, .failed(reason: SyncEngine.reason(for: APIError.server(status: status, message: nil))))
			await replanOthers()
		default:
			// The part goes again. A server error counts as an attempt of the message; a lost
			// connection does not: the background session waits for the network (spec, Errors).
			if status != nil || !Self.isConnectionLoss(error) {
				guard await countAttempt(ref.messageId) else { return }
			}
			await proceed(ref.messageId)
		}
	}

	/// Whether a part's end belongs to a file the stored message still sends as a link, not removed in
	/// the composer, with an upload under way. The end does not name its upload, so a file that
	/// finished or has no upload any more does not count.
	private func isCurrentUpload(_ ref: PartRef) -> Bool {
		guard !removedFiles.contains(Self.key(ref.messageId, ref.attachmentId)), let message = try? store.outgoing(id: ref.messageId),
		      message.attachments.contains(where: { $0.id == ref.attachmentId && $0.large }),
		      let state = message.uploads[ref.attachmentId] else { return false }
		return state.serverUploadId != nil && !state.isComplete
	}

	/// Counts a server error against the message. The limit is kept here, not only by the next sync:
	/// a part or complete that keeps failing would otherwise go again at once after every failure.
	/// At the limit the message fails, and "Try again" is offered. True while it is still queued.
	private func countAttempt(_ messageId: String) async -> Bool {
		let saved = try? store.updateOutgoing(id: messageId) { message in
			message.attempts += 1
			if message.attempts >= SyncEngine.maxAttempts, message.state == .queued {
				message.state = .failed(reason: SyncEngine.uploadFailedReason)
			}
		}
		guard saved?.state == .queued else {
			await cancelParts { $0.messageId == messageId }
			await replanOthers()
			return false
		}
		return true
	}

	/// A transport error that only says the network went or is not there yet.
	private static func isConnectionLoss(_ error: URLError?) -> Bool {
		guard let code = error?.code else { return false }
		return [.networkConnectionLost, .timedOut, .notConnectedToInternet, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed,
		        .internationalRoamingOff, .callIsActive, .dataNotAllowed, .backgroundSessionWasDisconnected].contains(code)
	}

	/// After a part ended: completes what is due and fills the free slots, unless nothing may start now.
	private func proceed(_ messageId: String) async {
		guard !suspended, !needsSignIn, !isPaused(messageId), verdicts[messageId] == nil,
		      let message = try? store.outgoing(id: messageId), message.state == .queued, message.serverDraftId != nil else {
			return
		}
		do {
			switch try await drive(messageId) {
			case .draftGone:
				await decide(messageId, .draftGone)
			case .ready:
				readyCount += 1
				onReady?(messageId)
			case .uploading, .failed:
				break
			}
		} catch {
			await absorb(error, of: messageId)
		}
	}

	/// After a part ended without its message going on (refused, cancelled, failed): the slots it
	/// freed go to the next queued message that still uploads, as after a part that went up.
	private func replanOthers() async {
		guard !suspended, !needsSignIn, let next = try? store.outgoingMessages(in: [.queued]).first(where: {
			$0.hasUnfinishedUploads && $0.serverDraftId != nil && !isPaused($0.id) && verdicts[$0.id] == nil
		}) else { return }
		await proceed(next.id)
	}

	/// Keeps an error of work no caller waits for: a refusal fails the message at its next `advance`,
	/// a sign-in stops all work, anything else is tried again later.
	private func absorb(_ error: any Error, of messageId: String) async {
		if case APIError.accessDenied = error {
			needsSignIn = true
		} else if error is NotEnoughSpace {
			// Stored at once, as the attempt limit is: no caller waits, and the outbox shows the
			// reason and "Try again" without a sync. No verdict, so a retry starts afresh.
			_ = try? store.updateOutgoing(id: messageId) { message in
				if message.state == .queued { message.state = .failed(reason: SyncEngine.notEnoughSpaceReason) }
			}
			await cancelParts { $0.messageId == messageId }
		} else if let reason = Self.refusal(error) {
			await decide(messageId, .failed(reason: reason))
		} else if Self.isServerFailure(error) {
			// A start or complete the server failed or throttled: an attempt, so a complete that keeps failing ends.
			guard await countAttempt(messageId) else { return }
			await retryLater(messageId)
		}
	}

	private static func isServerFailure(_ error: any Error) -> Bool {
		switch error {
		case APIError.server, APIError.rateLimited: true
		default: false
		}
	}

	/// With no part of the message on its way, no part's end comes to try the failed call again:
	/// it goes again after `retryDelay`. Each failure counts as an attempt, so this ends.
	private func retryLater(_ messageId: String) async {
		let running = await transfer.running()
		// The transfer's own list: a part whose end was lost is not on its way, though still noted in `inFlight`.
		guard !retrying.contains(messageId), !starting.union(running).contains(where: { $0.messageId == messageId }) else { return }
		retrying.insert(messageId)
		let delay = retryDelay
		Task { [weak self] in
			try? await Task.sleep(for: delay)
			await self?.retry(messageId)
		}
	}

	private func retry(_ messageId: String) async {
		retrying.remove(messageId)
		await proceed(messageId)
	}

	/// What a part's end decided, with no caller waiting: stored at once, so the outbox shows it
	/// and a wake that ends now does not lose it. A refusal fails the message; a draft that went is
	/// handed to the engine. Only without an engine is it kept for the next `advance`.
	private func decide(_ messageId: String, _ outcome: UploadOutcome) async {
		await cancelParts { $0.messageId == messageId }
		switch outcome {
		case .failed(let reason):
			_ = try? store.updateOutgoing(id: messageId) { message in
				if message.state == .queued { message.state = .failed(reason: reason) }
			}
		case .draftGone where onDraftGone != nil:
			await onDraftGone?(messageId)
		default:
			verdicts[messageId] = outcome
		}
	}

	/// A part answer that trying again does not change. 408, 409 and 429 (ruling R6) are tried again.
	private static func isRefusal(_ status: Int) -> Bool {
		(400..<500).contains(status) && ![408, 409, 429].contains(status)
	}

	/// Too little free space on the phone for even one part file.
	struct NotEnoughSpace: Error {}

	/// The reason for an answer that trying again does not change. A 429 (`rateLimited`) is not one.
	private static func refusal(_ error: any Error) -> String? {
		switch error {
		case is NotEnoughSpace:
			return SyncEngine.notEnoughSpaceReason
		case APIError.linksUnavailable, APIError.tooLarge:
			return SyncEngine.reason(for: error)
		case APIError.server(let status, _) where Self.isRefusal(status) || status == 409:
			return SyncEngine.reason(for: error)
		default:
			return nil
		}
	}

	// MARK: Moving files on

	/// Starts and completes the message's files where due, then fills the free slots.
	private func drive(_ messageId: String) async throws -> UploadOutcome {
		guard let message = try store.outgoing(id: messageId) else { return .ready }
		guard let draftId = message.serverDraftId else { return .uploading(fraction: progress(messageId: messageId)) }
		for attachment in message.attachments where attachment.large {
			if try await step(messageId, draftId: draftId, attachment) == .draftGone { return .draftGone }
		}
		guard let after = try store.outgoing(id: messageId), after.hasUnfinishedUploads else { return .ready }
		if mayUpload(after) { try await fill(including: messageId) }
		return .uploading(fraction: progress(messageId: messageId))
	}

	/// Whether the message's files may go on now: it is queued, not taken into the composer, without
	/// a verdict, and this account is the active one. Read again after every call that waited.
	private func mayUpload(_ message: OutgoingMessage) -> Bool {
		!suspended && !isPaused(message.id) && verdicts[message.id] == nil && message.state == .queued
	}

	/// Starts the file's upload if it has none, and completes it once every part is recorded.
	private func step(_ messageId: String, draftId: String, _ attachment: OutgoingAttachment) async throws -> UploadOutcome? {
		let key = Self.key(messageId, attachment.id)
		guard !busy.contains(key), !removedFiles.contains(key) else { return nil }
		busy.insert(key)
		defer { release(key) }
		// A start can find every part on the server, and a refused complete starts over: a few rounds settle either.
		for _ in 0..<4 {
			// A message or file removed meanwhile has nothing left to do, nor one paused, saved as a
			// draft or moved to another draft while a call was under way.
			guard !removedFiles.contains(key), let message = try store.outgoing(id: messageId), mayUpload(message), message.serverDraftId == draftId,
			      message.attachments.contains(where: { $0.id == attachment.id && $0.large }) else { return nil }
			let state = message.uploads[attachment.id] ?? UploadState()
			if state.isComplete { return nil }
			if let uploadId = state.serverUploadId, !checkedUploads.contains(key + "|" + uploadId) {
				// Stored before this process: the server says which parts it holds; answers may have
				// been lost while the app was away. Noted as asked only once it answered.
				let answer: UploadStart
				do {
					answer = try await api.startUpload(draftId: draftId, name: attachment.filename, size: attachment.size, contentType: attachment.type,
					                                   fingerprint: "ios:\(messageId):\(attachment.id)")
				} catch let error as APIError where error == .notFound || Self.refusal(error) != nil {
					// Not found, or refused as a new upload (413, 409): the draft tells whether this one finished.
					if let gone = try await settle(messageId, attachment.id, locked: true) { return gone }
					checkedUploads.insert(key + "|" + uploadId)
					continue
				}
				switch answer {
				case let .upload(id, partSize, parts, uploaded) where id == uploadId:
					try update(messageId, attachment.id, draftId: draftId) { state in
						state.partSize = partSize
						state.parts = parts
						state.uploaded.formUnion(uploaded)
					}
				case let .upload(id, _, _, _):
					// The server no longer has this upload: it was completed with the answer lost, or
					// dropped. The new one it made is given up; the draft tells which it was.
					try? await api.abandonUpload(draftId: draftId, uploadId: id)
					if let gone = try await settle(messageId, attachment.id, locked: true) { return gone }
				case .stored:
					break
				}
				// Noted only once the answer is applied and a replaced upload settled: a failure before leaves it due.
				checkedUploads.insert(key + "|" + uploadId)
				continue
			}
			guard let uploadId = state.serverUploadId, let parts = state.parts, state.partSize != nil else {
				let answer: UploadStart
				do {
					answer = try await api.startUpload(draftId: draftId, name: attachment.filename, size: attachment.size, contentType: attachment.type,
					                                   fingerprint: "ios:\(messageId):\(attachment.id)")
				} catch APIError.notFound {
					if let gone = try await settle(messageId, attachment.id, locked: true) { return gone }
					continue
				}
				// The server's list of parts is the truth: the device may have missed answers.
				try update(messageId, attachment.id, draftId: draftId) { state in
					switch answer {
					case let .upload(id, partSize, parts, uploaded):
						state = UploadState(serverUploadId: id, partSize: partSize, parts: parts, uploaded: Set(uploaded))
					case let .stored(attachmentId):
						state = UploadState(completedAttachmentId: attachmentId)
					}
				}
				if case let .upload(id, _, _, _) = answer { checkedUploads.insert(key + "|" + id) }
				continue
			}
			guard (1...max(parts, 1)).allSatisfy(state.uploaded.contains) else { return nil }
			do {
				let id = try await api.completeUpload(draftId: draftId, uploadId: uploadId)
				try update(messageId, attachment.id, draftId: draftId) { $0.completedAttachmentId = id }
				return nil
			} catch APIError.notFound {
				// Settled as complete, or reset so the next round starts the file again.
				if let gone = try await settle(messageId, attachment.id, locked: true) { return gone }
			} catch APIError.server(409, _) {
				// The server misses a part this device recorded: a new start asks it which it holds.
				try update(messageId, attachment.id, draftId: draftId) { $0 = UploadState() }
			}
		}
		return nil
	}

	/// After a 404 for a file: the draft listing it means the file is complete; the draft without
	/// it means the upload is gone and the file starts over; no draft means `.draftGone`.
	private func settle(_ messageId: String, _ attachmentId: String, locked: Bool = false) async throws -> UploadOutcome? {
		let key = Self.key(messageId, attachmentId)
		if !locked {
			// Another call is starting, completing or settling the file: that one decides.
			guard !busy.contains(key) else { return nil }
			busy.insert(key)
		}
		defer { if !locked { release(key) } }
		guard let draftId = try store.outgoing(id: messageId)?.serverDraftId else { return nil }
		let draft: ServerDraft
		do {
			draft = try await api.draft(id: draftId)
		} catch APIError.notFound {
			return .draftGone
		}
		let uploadId = try store.outgoing(id: messageId)?.uploads[attachmentId]?.serverUploadId
		if let uploadId, draft.attachments?.contains(where: { $0.id == uploadId }) == true {
			try update(messageId, attachmentId, draftId: draftId) { $0.completedAttachmentId = uploadId }
		} else {
			await cancelParts { $0.messageId == messageId && $0.attachmentId == attachmentId }
			try update(messageId, attachmentId, draftId: draftId) { $0 = UploadState() }
		}
		return nil
	}

	/// Starts the next parts of the queued messages within the window `PartPlanner` gets: wider while
	/// the app is on screen. Only `messageId`'s own errors are thrown; another message's are kept for it.
	private func fill(including messageId: String) async throws {
		let running = await transfer.running().filter { $0.accountId == accountId }
		guard !suspended, !needsSignIn else { return }
		let messages = try store.outgoingMessages(in: [.queued]).filter { !isPaused($0.id) && verdicts[$0.id] == nil }
		let states = messages.filter { $0.serverDraftId != nil }.flatMap { message in
			message.attachments.filter(\.large).compactMap { attachment -> (messageId: String, attachmentId: String, state: UploadState)? in
				let key = Self.key(message.id, attachment.id)
				// A stored upload the server has not been asked about yet may hold parts this device missed.
				guard !removedFiles.contains(key), let state = message.uploads[attachment.id],
				      state.serverUploadId.map({ checkedUploads.contains(key + "|" + $0) }) ?? true else { return nil }
				return (messageId: message.id, attachmentId: attachment.id, state: state)
			}
		}
		let window = window()
		var sizes: [String: Int] = [:]
		for message in messages { for attachment in message.attachments where attachment.large { sizes[Self.key(message.id, attachment.id)] = attachment.size } }
		let refs = PartPlanner.next(states: states, inFlight: inFlight.union(running), accountId: accountId, window: window, sizes: sizes)
		// On screen the free space decides. With no part of the account on its way, none will end
		// and make room, so a message whose next part does not fit would wait for ever: it fails
		// instead and says so ("Try again" once there is room). A window merely full of other
		// parts is not that: the message is planned again as they end.
		if case .foreground = window, refs.isEmpty, inFlight.union(running).isEmpty,
		   states.contains(where: { $0.messageId == messageId && !$0.state.isComplete && $0.state.uploaded.count < ($0.state.parts ?? 0) }) {
			throw NotEnoughSpace()
		}
		inFlight.formUnion(refs)
		starting.formUnion(refs)
		var failure: (any Error)?
		var others: [String: any Error] = [:]
		for ref in refs {
			do {
				try await start(ref, in: messages)
			} catch {
				inFlight.remove(ref)
				deletePartFile(ref)
				if ref.messageId == messageId { failure = failure ?? error } else { others[ref.messageId] = others[ref.messageId] ?? error }
			}
			starting.remove(ref)
		}
		for (other, error) in others { await absorb(error, of: other) }
		if let failure { throw failure }
	}

	private func start(_ ref: PartRef, in messages: [OutgoingMessage]) async throws {
		// Paused, held on another session, or cancelled while earlier parts were being started.
		guard inFlight.contains(ref), !suspended, !isPaused(ref.messageId) else {
			inFlight.remove(ref)
			return
		}
		guard let message = messages.first(where: { $0.id == ref.messageId }), let draftId = message.serverDraftId,
		      let attachment = message.attachments.first(where: { $0.id == ref.attachmentId }),
		      let state = message.uploads[ref.attachmentId], let uploadId = state.serverUploadId, let partSize = state.partSize else {
			inFlight.remove(ref)
			return
		}
		let folder = directory(ref.messageId, ref.attachmentId)
		try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
		let file = try PartFile.write(source: attachment.file, part: ref.part, partSize: partSize, into: folder)
		let request = try requestForPart(draftId, uploadId, ref.part)
		guard inFlight.contains(ref), !suspended, !isPaused(ref.messageId) else {
			inFlight.remove(ref)
			deletePartFile(ref)
			return
		}
		await transfer.start(request, file: file, ref: ref)
		if !inFlight.contains(ref) || suspended || isPaused(ref.messageId) {
			inFlight.remove(ref)
			sent[ref] = nil
			await transfer.cancel { $0 == ref }
		}
	}

	/// Cancels this account's matching parts; their ends arrive as `.cancelled` and are not retried.
	private func cancelParts(where matches: @escaping @Sendable (PartRef) -> Bool) async {
		let cancelled = inFlight.filter(matches)
		inFlight.subtract(cancelled)
		for ref in cancelled { sent[ref] = nil }
		let accountId = accountId
		await transfer.cancel { $0.accountId == accountId && matches($0) }
	}

	private static func key(_ messageId: String, _ attachmentId: String) -> String { "\(messageId)|\(attachmentId)" }

	private func release(_ key: String) {
		busy.remove(key)
		for waiter in idleWaiters.removeValue(forKey: key) ?? [] { waiter.resume() }
	}

	private func waitUntilIdle(_ key: String) async {
		while busy.contains(key) {
			await withCheckedContinuation { idleWaiters[key, default: []].append($0) }
		}
	}

	// MARK: Storage

	/// Changes one file's upload state on the message as stored now, in one transaction, so what
	/// the engine or the composer wrote meanwhile is kept. A file no longer on the message is left
	/// alone, and a message that is gone (sent or thrown away) is never written again, nor one that
	/// has left the server draft `draftId` the call was made for.
	private func update(_ messageId: String, _ attachmentId: String, draftId: String, _ change: (inout UploadState) -> Void) throws {
		try store.updateOutgoing(id: messageId) { message in
			guard message.serverDraftId == draftId, message.attachments.contains(where: { $0.id == attachmentId && $0.large }) else { return }
			var state = message.uploads[attachmentId] ?? UploadState()
			change(&state)
			message.uploads[attachmentId] = state
		}
	}

	private func directory(_ messageId: String, _ attachmentId: String) -> URL {
		partsDirectory.appending(path: messageId, directoryHint: .isDirectory).appending(path: attachmentId, directoryHint: .isDirectory)
	}

	/// Part files of messages that went while the app was not running, or before this version deleted them.
	private func deleteStrayPartFiles() {
		guard let names = try? FileManager.default.contentsOfDirectory(atPath: partsDirectory.path),
		      let stored = try? Set(store.outgoingMessages().map(\.id)) else { return }
		for name in names where !stored.contains(name) {
			try? FileManager.default.removeItem(at: partsDirectory.appending(path: name))
		}
	}

	/// The transfer deletes the files of tasks it started itself; after a relaunch it cannot.
	private func deletePartFile(_ ref: PartRef) {
		let folder = directory(ref.messageId, ref.attachmentId)
		let suffix = ".part-\(ref.part)"
		for name in (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [] where name.hasSuffix(suffix) {
			try? FileManager.default.removeItem(at: folder.appending(path: name))
		}
	}

	private static func bytes(of part: Int, partSize: Int, size: Int) -> Int {
		max(0, min(partSize, size - (part - 1) * partSize))
	}
}
