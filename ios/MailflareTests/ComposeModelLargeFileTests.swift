import Darwin
import Foundation
import UIKit
import Synchronization
import Testing
import MailflareKit
@testable import Mailflare

/// Stands in for the outbox and keeps what the composer asked of it.
actor OutboxStub: ComposeOutbox {
	private(set) var held: [String] = []
	private(set) var released: [String] = []
	private(set) var reconciled: [(previous: OutgoingMessage, current: OutgoingMessage)] = []
	private(set) var discardedDrafts: [OutgoingMessage] = []
	private(set) var discarded: [String] = []

	/// What the outbox keeps its hands off now, like the engine's set: a release that arrives
	/// before its hold does not undo it.
	private(set) var holding: Set<String> = []
	private var holdsWait = false
	private var waitingHold: CheckedContinuation<Void, Never>?
	/// What a hold answers: false as if the message went while it was being sent.
	private var holdFinds = true
	/// Runs while the composer reconciles, as if the outbox did something meanwhile.
	private var duringReconcile: (@Sendable () -> Void)?
	/// Awaited before a reconcile answers, as if the outbox took its time.
	private var waitBeforeReturn: (@Sendable () async -> Void)?
	func waitDuringReconcile(_ work: @escaping @Sendable () async -> Void) { waitBeforeReturn = work }

	func holdOutgoing(id: String, owner: UUID) async -> Bool {
		held.append(id)
		if holdsWait { await withCheckedContinuation { waitingHold = $0 } }
		holding.insert(id)
		return holdFinds
	}

	func setHoldFinds(_ finds: Bool) { holdFinds = finds }
	func onReconcile(_ work: @escaping @Sendable () -> Void) { duringReconcile = work }

	func releaseOutgoing(id: String, owner: UUID) {
		released.append(id)
		holding.remove(id)
	}

	func keepHeldAfterFailedSave(id: String, owner: UUID) {
		holding.insert(id)
	}

	/// Holds wait for `finishHold()` before they take effect.
	func delayHolds() { holdsWait = true }
	func finishHold() {
		waitingHold?.resume()
		waitingHold = nil
	}

	func reconcileUploads(previous: OutgoingMessage, current: OutgoingMessage, owner: UUID) async -> OutgoingMessage {
		reconciled.append((previous, current))
		duringReconcile?()
		await waitBeforeReturn?()
		var result = current
		let kept = Set(current.attachments.map(\.id))
		for attachment in previous.attachments where !kept.contains(attachment.id) { result.uploads[attachment.id] = nil }
		return result
	}

	func discardServerDraft(of message: OutgoingMessage, owner: UUID) -> OutgoingMessage {
		discardedDrafts.append(message)
		var kept = message
		kept.serverDraftId = nil
		kept.uploads = [:]
		kept.pendingRemovals = []
		return kept
	}

	func discardOutgoing(id: String) { discarded.append(id) }
}

/// Writes a file of `size` bytes a megabyte at a time, so making it takes no more memory than that.
nonisolated func generatedFile(size: Int, named name: String = "Datei.bin", in directory: URL = FileManager.default.temporaryDirectory) throws -> URL {
	let folder = directory.appending(path: "mailflare-generated-\(UUID().uuidString)", directoryHint: .isDirectory)
	try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
	let file = folder.appending(path: name, directoryHint: .notDirectory)
	FileManager.default.createFile(atPath: file.path, contents: nil)
	let handle = try FileHandle(forWritingTo: file)
	defer { try? handle.close() }
	let piece = Data((0..<1_000_000).map { UInt8(truncatingIfNeeded: $0 &* 31) })
	var written = 0
	while written < size {
		let count = min(piece.count, size - written)
		try handle.write(contentsOf: count == piece.count ? piece : piece.prefix(count))
		written += count
	}
	return file
}

/// The memory the process holds now, as the system counts it against the app.
nonisolated func physicalFootprint() -> Int64 {
	var info = task_vm_info_data_t()
	var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
	let result = withUnsafeMutablePointer(to: &info) {
		$0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
	}
	return result == KERN_SUCCESS ? Int64(info.phys_footprint) : 0
}

/// The highest footprint seen while `work` runs, above the footprint before it.
@MainActor func peakFootprintGrowth(during work: () throws -> Void) rethrows -> Int64 {
	let before = physicalFootprint()
	let peak = Mutex<Int64>(before)
	let running = Mutex(true)
	let sampler = Thread {
		while running.withLock({ $0 }) {
			let now = physicalFootprint()
			peak.withLock { $0 = max($0, now) }
			usleep(1_000)
		}
	}
	sampler.start()
	defer { running.withLock { $0 = false } }
	try work()
	let now = physicalFootprint()
	peak.withLock { $0 = max($0, now) }
	return peak.withLock { $0 } - before
}

@MainActor @Suite struct ComposeModelLargeFileTests {
	private let files = FileManager.default.temporaryDirectory.appending(path: "mailflare-large-compose-\(UUID().uuidString)")

	private func session(_ transport: RouteTransport = .signedIn()) throws -> AccountSession {
		let access = ServerAccess(baseURL: URL(string: "https://mail.example.test")!, accessClientId: "i", accessClientSecret: "s")
		let account = AccountCredentials(userId: "u1", email: "me@example.test", name: "Me", role: "user", sessionToken: "dev_u1")
		let api = APIClient(access: access, sessionToken: "dev_u1", transport: transport)
		let store = try MailStore.inMemory()
		try store.replaceMailboxes([
			MailboxInfo(id: "box", userId: "u1", localPart: "me", hostname: "example.test", displayName: "Me", permission: "full_access", isPrimary: true, senderAddresses: ["me@example.test"]),
		], folders: [], counts: MailCounts())
		return AccountSession(account: account, api: api, store: store, engine: SyncEngine(api: api, store: store))
	}

	/// A message with one large file that is up on the server, as the outbox keeps it.
	private func storedMessage(in session: AccountSession, serverDraftId: String?, owned: Bool = true) throws -> OutgoingMessage {
		let file = try generatedFile(size: 20_000_000, named: "Film.mov", in: files)
		let large = OutgoingAttachment(id: "big", filename: "Film.mov", type: "video/quicktime", file: file, size: 20_000_000, large: true)
		var message = OutgoingMessage(id: "out-1", mailboxId: "box", from: "me@example.test", to: ["anna@example.org"], cc: [], bcc: [], subject: "Der Film", html: "<p>Hier</p>", text: "Hier",
		                              inReplyTo: nil, references: nil, threadId: nil, forwardOfMessageId: nil, serverDraftId: serverDraftId, attachments: [large],
		                              state: .failed(reason: "Offline"), createdAt: Date(timeIntervalSince1970: 1_795_000_000), linkExpiryDays: 7,
		                              uploads: ["big": UploadState(serverUploadId: "big-up", partSize: 67_108_864, parts: 1, uploaded: [1], completedAttachmentId: "big-up")])
		message.serverDraftOwned = owned
		try session.store.saveOutgoing(message)
		return message
	}

	@Test func `a file over 8 MB goes as a download link`() async throws {
		let model = ComposeModel(intent: .new(), session: try session(), filesDirectory: files)
		await model.load()
		let source = try generatedFile(size: 20_000_000)
		defer { try? FileManager.default.removeItem(at: source.deletingLastPathComponent()) }
		try model.attach(fileAt: source, type: "application/octet-stream")
		let attached = try #require(model.attachments.first)
		#expect(attached.large && attached.size == 20_000_000)
		#expect(model.hasLargeAttachment, "the link lifetime is offered")
		#expect(model.linkExpiryDays == 30)
	}

	@Test func `without room for the copy and its parts the file is refused`() async throws {
		let model = ComposeModel(intent: .new(), session: try session(), filesDirectory: files, freeSpace: { _ in 10_000_000 })
		await model.load()
		let source = try generatedFile(size: 20_000_000)
		defer { try? FileManager.default.removeItem(at: source.deletingLastPathComponent()) }
		#expect(throws: ComposeModel.AttachmentError.notEnoughSpace) { try model.attach(fileAt: source, type: "application/octet-stream") }
		#expect(model.attachments.isEmpty)
	}

	@Test func `a small file needs room only for its copy`() async throws {
		let model = ComposeModel(intent: .new(), session: try session(), filesDirectory: files, freeSpace: { _ in 2_000_000 })
		await model.load()
		let source = try generatedFile(size: 1_000_000)
		defer { try? FileManager.default.removeItem(at: source.deletingLastPathComponent()) }
		try model.attach(fileAt: source, type: "application/octet-stream")
		#expect(model.attachments.first?.large == false)
	}

	@Test func `a reopened message keeps its uploads and link lifetime when it is sent again`() async throws {
		let transport = RouteTransport.signedIn()
		let session = try session(transport)
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		#expect(await outbox.held == [stored.id], "opening the message takes it out of the outbox's hands")
		#expect(model.linkExpiryDays == 7 && model.hasLargeAttachment)
		// Nothing goes out in this test: the queued message stays as it was saved.
		transport.goOffline()
		#expect(await model.send())
		let saved = try #require(try session.store.outgoing(id: stored.id))
		#expect(saved.state == .queued)
		#expect(saved.uploads == stored.uploads)
		#expect(saved.linkExpiryDays == 7)
		#expect(saved.serverDraftId == "draft-1")
		#expect(await outbox.reconciled.count == 1)
		#expect(await outbox.discardedDrafts.isEmpty, "a message that is sent keeps its server draft")
		#expect(await outbox.released == [stored.id], "and goes back to the outbox once kept")
	}

	@Test func `a message whose row went while it was open is not kept again`() async throws {
		let transport = RouteTransport.signedIn()
		let session = try session(transport)
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		// It went out (or was thrown away elsewhere) while the composer had it open.
		try session.store.deleteOutgoing(id: stored.id)
		transport.goOffline()
		await model.saveDraft()
		#expect(try session.store.outgoing(id: stored.id) == nil)
		#expect(await model.send())
		#expect(try session.store.outgoing(id: stored.id) == nil, "kept again it would go a second time")
		#expect(await outbox.reconciled.isEmpty)
		#expect(await outbox.discardedDrafts.isEmpty)
		#expect(await outbox.released == [stored.id])
	}

	@Test func `a message that went while it was being taken is not opened`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		await outbox.setHoldFinds(false)
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		#expect(model.loadError == String(localized: "This message is no longer waiting in the outbox."))
		#expect(model.attachments.isEmpty && model.to.isEmpty, "nothing of it is open for editing")
		#expect(await outbox.holding.isEmpty, "given back")
	}

	@Test func `a save that began before the send took the row does not bring it back`() async throws {
		let transport = RouteTransport.signedIn()
		let session = try session(transport)
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		// The send finishes while the composer reconciles: the row goes.
		let store = session.store
		await outbox.onReconcile { try? store.deleteOutgoing(id: stored.id) }
		transport.goOffline()
		#expect(await model.send())
		#expect(try session.store.outgoing(id: stored.id) == nil, "written again it would go a second time")
		#expect(try session.store.outgoingMessages().isEmpty)
	}

	@Test func `a message whose draft went is sent from the composer as a new message`() async throws {
		let transport = RouteTransport.signedIn()
		let session = try session(transport)
		var stored = try storedMessage(in: session, serverDraftId: nil)
		// As the outbox leaves it: its draft and uploads forgotten, the files kept.
		stored.state = .failed(reason: SyncEngine.maybeSentReason)
		stored.uploads = [:]
		try session.store.saveOutgoing(stored)
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		transport.goOffline()
		#expect(await model.send())

		#expect(try session.store.outgoing(id: stored.id) == nil, "the old message is gone")
		let sent = try #require(try session.store.outgoingMessages().first)
		#expect(try session.store.outgoingMessages().count == 1)
		#expect(sent.id != stored.id, "a new id, so its draft is a new one too")
		#expect(sent.state == .queued && sent.serverDraftId == nil && sent.uploads.isEmpty && !sent.sendAttempted)
		#expect(sent.attachments == stored.attachments, "with its files")
		#expect(await outbox.reconciled.isEmpty, "nothing of the old draft is touched")
		#expect(await outbox.released == [stored.id])
	}

	@Test func `a composer closed while it takes the message gives it back`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		await outbox.delayHolds()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		let loading = Task { await model.load() }
		while await outbox.held.isEmpty { try await Task.sleep(for: .milliseconds(1)) }
		// The sheet goes while the hold is on its way; its release reaches the outbox first.
		await model.close()
		await outbox.finishHold()
		await loading.value
		#expect(await outbox.holding.isEmpty, "the outbox sends the message again")
	}

	@Test func `a composer closed before it took the message never holds it`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.close()
		await model.load()
		#expect(await outbox.holding.isEmpty)
	}

	@Test func `a store that cannot be read keeps the edits and the hold, and says so`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		model.subject = "Geändert"
		try session.store.close()

		#expect(await model.send() == false)
		#expect(await model.saveDraft() == false)
		#expect(model.saveProblem != nil)
		#expect(model.subject == "Geändert")
		#expect(await outbox.holding == [stored.id], "not taken for a message that went")
		#expect(await outbox.reconciled.isEmpty)
	}

	@Test func `a server draft opened from the Drafts list stays when the message is put aside`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "msg_web", owned: false)
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		await model.saveDraft()
		#expect(await outbox.discardedDrafts.isEmpty)
		#expect(try session.store.outgoing(id: stored.id)?.serverDraftId == "msg_web")
	}

	@Test func `removing a large file from a reopened message reconciles it away, and keeping it as a draft gives up the server draft`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		model.linkExpiryDays = 90
		model.removeAttachment(try #require(model.attachments.first))
		await model.saveDraft()

		let call = try #require(await outbox.reconciled.first)
		#expect(call.previous.attachments.map(\.id) == ["big"])
		#expect(call.current.attachments.isEmpty, "the removed file is missing from what is kept")
		#expect(await outbox.discardedDrafts.map(\.id) == [stored.id])
		let saved = try #require(try session.store.outgoing(id: stored.id))
		#expect(saved.state == .draft && saved.serverDraftId == nil && saved.uploads.isEmpty)
		#expect(saved.linkExpiryDays == 90)
	}

	@Test func `a message the outbox holds is discarded through the outbox`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		await model.discard()
		#expect(await outbox.discarded == [stored.id])
	}

	// Council B (Fable F2): "Save as draft" gives up the forward's server draft; sent later, its new
	// draft must again be made from the original, so the original's files go along.
	@Test func `a waiting forward kept as a draft still forwards the original`() async throws {
		let session = try session()
		var stored = try storedMessage(in: session, serverDraftId: "msg_forward_1")
		stored.forwardOfMessageId = "orig"
		stored.state = .queued
		try session.store.saveOutgoing(stored)
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		model.subject = "Der Film, weitergeleitet"
		#expect(await model.saveDraft())
		let saved = try #require(try session.store.outgoing(id: stored.id))
		#expect(saved.serverDraftId == nil)
		#expect(saved.forwardOfMessageId == "orig", "the new draft would not carry the original's files")
	}

	// Council E (ruling R16): an outbox message closed unchanged, or while it loads, is only given back.
	@Test func `an outbox message not changed, or still loading, closes without asking`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		#expect(model.closesUnchanged, "still loading: nothing to keep or throw away")
		await model.load()
		#expect(model.closesUnchanged)
		model.subject = "Geändert"
		#expect(!model.closesUnchanged)
		model.subject = stored.subject
		#expect(model.closesUnchanged)
		model.removeAttachment(try #require(model.attachments.first))
		#expect(!model.closesUnchanged)
		let fresh = ComposeModel(intent: .new(), session: session, filesDirectory: files, outbox: outbox)
		#expect(!fresh.closesUnchanged, "a new message is asked about as before")
	}

	// Council E, follow-up: a change of formatting alone is a change, so Cancel asks instead of losing it.
	@Test func `a formatting-only edit of an outbox message counts as changed`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: OutboxStub())
		await model.load()
		#expect(model.closesUnchanged)
		let text = model.body.string
		let bold = NSMutableAttributedString(attributedString: model.body)
		let font = UIFont.preferredFont(forTextStyle: .body)
		bold.addAttribute(.font, value: UIFont(descriptor: try #require(font.fontDescriptor.withSymbolicTraits(.traitBold)), size: font.pointSize),
		                  range: NSRange(location: 0, length: bold.length))
		model.body = bold
		#expect(model.body.string == text, "only the formatting changed")
		#expect(!model.closesUnchanged)
	}

	// Council E (Gemini F2): the file of a stored message goes only once the message is kept without it.
	@Test func `a removed file of a stored message stays until the message is kept without it`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		let file = stored.attachments[0].file
		model.removeAttachment(try #require(model.attachments.first))
		#expect(FileManager.default.fileExists(atPath: file.path), "closed without keeping, the stored message still sends it")
		await model.close()
		#expect(try session.store.outgoing(id: stored.id)?.attachments.map(\.file) == [file])
		#expect(FileManager.default.fileExists(atPath: file.path))

		let again = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await again.load()
		again.removeAttachment(try #require(again.attachments.first))
		#expect(await again.saveDraft())
		#expect(!FileManager.default.fileExists(atPath: file.path), "kept without it, the file goes")
	}

	// Council P: a large file is taken only with room for its first part beside the outbox's reserve,
	// so the outbox does not then refuse it for space every time.
	@Test func `a large file needs room for a part beside the outbox's reserve`() async throws {
		let tight = 20_000_000 + 2 * 64 * 1024 * 1024 + 1
		let model = ComposeModel(intent: .new(), session: try session(), filesDirectory: files, freeSpace: { _ in Int64(tight) })
		await model.load()
		let source = try generatedFile(size: 20_000_000)
		defer { try? FileManager.default.removeItem(at: source.deletingLastPathComponent()) }
		#expect(throws: ComposeModel.AttachmentError.notEnoughSpace) { try model.attach(fileAt: source, type: "application/octet-stream") }
		let roomy = ComposeModel(intent: .new(), session: try session(), filesDirectory: files,
		                         freeSpace: { _ in 20_000_000 + 20_000_000 + LargeUploadCoordinator.diskReserve })
		await roomy.load()
		try roomy.attach(fileAt: source, type: "application/octet-stream")
		#expect(roomy.attachments.first?.large == true)
	}

	@Test func `attaching a 300 MB file copies it without holding it in memory`() async throws {
		let model = ComposeModel(intent: .new(), session: try session(), filesDirectory: files)
		await model.load()
		let source = try generatedFile(size: 300_000_000)
		defer { try? FileManager.default.removeItem(at: source.deletingLastPathComponent()) }
		let growth = try peakFootprintGrowth { try model.attach(fileAt: source, type: "video/quicktime") }
		#expect(model.attachments.first?.large == true)
		#expect(growth < 100_000_000, "peak memory grew by \(growth) bytes")
	}

	// Council round 2, item 2 (Sol F2): a file cannot be removed while Send is keeping the message,
	// so the queued message never holds a file the composer no longer shows.
	@Test func `a file cannot be removed while the message is being kept`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		let attachment = try #require(model.attachments.first)
		await outbox.waitDuringReconcile {
			await MainActor.run {
				#expect(model.isSaving)
				model.removeAttachment(attachment)
			}
		}

		#expect(await model.send())
		let row = try #require(try session.store.outgoing(id: stored.id))
		#expect(model.attachments.map(\.id) == [attachment.id], "the removal is refused while Send keeps the message")
		#expect(row.attachments.map(\.id) == model.attachments.map(\.id))
		#expect(FileManager.default.fileExists(atPath: attachment.file.path))
	}

	// Council round 2, item 8: the server takes no empty file, so one is refused when it is attached.
	@Test func `an empty file is refused when it is attached`() async throws {
		let model = ComposeModel(intent: .new(), session: try session(), filesDirectory: files)
		await model.load()
		let source = try generatedFile(size: 0, named: "leer.txt")
		defer { try? FileManager.default.removeItem(at: source.deletingLastPathComponent()) }
		#expect(throws: ComposeModel.AttachmentError.empty) { try model.attach(fileAt: source, type: "text/plain") }
		#expect(model.attachments.isEmpty)
		#expect(ComposeModel.AttachmentError.empty.message == String(localized: "Empty files cannot be attached."))
	}

	// Council round 2, item 10 (Gemini F6): a stored outbox message emptied in the composer is not
	// thrown away without asking: the bin and Cancel ask to keep or discard it.
	@Test func `an emptied outbox message asks before it is thrown away`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: OutboxStub())
		await model.load()
		model.removeAttachment(try #require(model.attachments.first))
		model.to = []
		model.subject = ""
		model.body = NSAttributedString(string: "")
		#expect(!model.hasContent, "it looks empty")
		#expect(model.asksBeforeDiscarding, "but it is a stored message the user kept")
		let fresh = ComposeModel(intent: .new(), session: session, filesDirectory: files, outbox: OutboxStub())
		await fresh.load()
		#expect(!fresh.asksBeforeDiscarding, "an empty new message still goes without asking")
	}

	// Council round 3, item 4 (Sol F4): a file picked while Send keeps the message is refused with a
	// note, never accepted and then left out of what is kept.
	@Test func `a file attached while the message is being kept is refused, not lost`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		let source = try generatedFile(size: 10, named: "newly-picked.txt")
		defer { try? FileManager.default.removeItem(at: source.deletingLastPathComponent()) }
		await outbox.waitDuringReconcile {
			await MainActor.run {
				#expect(model.isSaving)
				#expect(throws: ComposeModel.AttachmentError.busy) { try model.attach(fileAt: source, type: "text/plain") }
			}
		}

		#expect(await model.send())
		let row = try #require(try session.store.outgoing(id: stored.id))
		let accepted = model.attachments.map(\.filename)
		#expect(accepted == row.attachments.map(\.filename), "composer accepted \(accepted), outbox saved \(row.attachments.map(\.filename))")
		#expect(ComposeModel.AttachmentError.busy.message == String(localized: "Wait until the message is saved, then attach the file."))
	}

	// Council round 3, item 5 (Fable F1, Gemini F3): a composer that goes without a choice keeps a
	// changed outbox message as a draft, instead of giving back the stored one to be sent.
	@Test func `a changed outbox message is kept as a draft when the composer goes without a choice`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		var queued = stored
		queued.state = .queued
		_ = try session.store.updateOutgoing(id: stored.id) { $0 = queued }
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		model.removeAttachment(try #require(model.attachments.first))

		await model.leave()

		let row = try #require(try session.store.outgoing(id: stored.id))
		#expect(row.state == .draft, "it must not go out as it was stored")
		#expect(row.attachments.isEmpty, "the removed file is not sent")
		#expect(await outbox.released == [stored.id])
	}

	@Test func `an unchanged outbox message is only given back when the composer goes`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()

		await model.leave()

		#expect(try session.store.outgoing(id: stored.id) == stored)
		#expect(await outbox.released == [stored.id])
	}

	@Test func `a new message with content is kept as a draft when the composer goes, an empty one is not`() async throws {
		let session = try session()
		let model = ComposeModel(intent: .new(), session: session, filesDirectory: files, outbox: OutboxStub())
		await model.load()
		model.subject = "Halb geschrieben"

		await model.leave()

		let kept = try session.store.outgoingMessages()
		#expect(kept.map(\.subject) == ["Halb geschrieben"])
		#expect(kept.first?.state == .draft)

		let empty = ComposeModel(intent: .new(), session: session, filesDirectory: files, outbox: OutboxStub())
		await empty.load()
		await empty.leave()
		#expect(try session.store.outgoingMessages().count == 1)
	}

	@Test func `a message sent or discarded is not kept again when the composer goes`() async throws {
		let session = try session()
		let stored = try storedMessage(in: session, serverDraftId: "draft-1")
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		model.subject = "Doch nicht"
		await model.discard()

		await model.leave()

		#expect(try session.store.outgoing(id: stored.id) == nil)
	}
}

