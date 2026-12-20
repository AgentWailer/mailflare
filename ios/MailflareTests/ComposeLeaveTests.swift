import Foundation
import SQLite3
import Synchronization
import Testing
import MailflareKit
@testable import Mailflare

// Council round 4, item 1: a composer that goes while it keeps the message, or after keeping it
// failed, never gives back the stored original. Repros of Sol, Gemini and Claude Fable.

private struct IdleParts: PartTransfer {
    let events = AsyncStream<PartEvent> { $0.finish() }
    func start(_ request: URLRequest, file: URL, ref: PartRef) async {}
    func running() async -> Set<PartRef> { [] }
    func cancel(where predicate: @Sendable (PartRef) -> Bool) async {}
    func mark(_ id: UUID) {}
}

@MainActor
/// Council round 4, item 1 (Sol F1): a composer that leaves after its save failed, or while the account
/// switches, never gives back the stored original with a file the user removed.
@Suite struct CouncilRound4LeaveRepro {
    @Test(arguments: [false, true])
    func failedSaveOnLeaveMustNotSendRemovedFile(switchAccount: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let transport = RouteTransport()
        transport.answer("/api/drafts/web-draft", #"{"draft":{"id":"web-draft","fromAddr":"me@example.test","toAddr":"reader@example.test","attachments":[{"id":"uploaded","messageId":"web-draft","filename":"video.mov","type":"video/quicktime","size":9000000,"disposition":"attachment"}]}}"#)
        transport.answer("/api/drafts/web-draft/attachments/uploaded", status: 503, #"{"error":"temporarily unavailable"}"#)
        transport.answer("/api/send", #"{"ok":true}"#)
        let api = APIClient(access: ServerAccess(baseURL: URL(string: "https://mail.example.test")!, accessClientId: "test", accessClientSecret: "test"), sessionToken: "test", transport: transport)
        let account = AccountCredentials(userId: "u1", email: "me@example.test", name: "Me", role: "user", sessionToken: "test")

        func openSession() throws -> AccountSession {
            let store = try MailStore.open(userId: account.userId, directory: directory)
            let uploads = LargeUploadCoordinator(accountId: account.userId, api: api, store: store, transfer: IdleParts(),
                                                partsDirectory: directory.appending(path: "parts"), requestForPart: api.partRequest)
            return AccountSession(account: account, api: api, store: store,
                                  engine: SyncEngine(api: api, store: store, uploads: uploads), uploads: uploads)
        }

        let session = try openSession()
        // In a folder of its own, as the composer keeps its copies: a file it removes goes with its folder.
        let file = directory.appending(path: "files/a1/video.mov")
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(count: 9_000_000).write(to: file)
        let attachment = OutgoingAttachment(id: "a1", filename: "video.mov", type: "video/quicktime", file: file, size: 9_000_000, large: true)
        let message = OutgoingMessage(id: "m1", mailboxId: "box", from: account.email,
                                      to: ["reader@example.test"], cc: [], bcc: [], subject: "Original",
                                      html: "<p>Original</p>", text: "Original", inReplyTo: nil, references: nil,
                                      threadId: nil, forwardOfMessageId: nil, serverDraftId: "web-draft",
                                      attachments: [attachment], state: .queued, createdAt: Date(), linkExpiryDays: 7,
                                      uploads: ["a1": UploadState(completedAttachmentId: "uploaded")])
        try session.store.saveOutgoing(message)
        let composer = ComposeModel(intent: .outgoing(id: message.id), session: session,
                                    filesDirectory: directory.appending(path: "outgoing"))
        await composer.load()
        composer.subject = "Changed before leave"
        composer.removeAttachment(try #require(composer.attachments.first))
        #expect(!composer.closesUnchanged)

        if switchAccount {
            // Another account becomes active. As AppModel.activate does, the previous account's mail is
            // closed only once its open composer has left, whenever the old sheet's onDisappear runs.
            let closing = Task {
                await session.engine.stop()
                await session.uploads?.cancelAll()
                await OpenComposers.shared.allLeft(session.store)
                try session.store.close()
            }
            try await Task.sleep(for: .milliseconds(50))
            await composer.leave()
            try await closing.value
            #expect(composer.saveProblem == nil, "the composer kept the change before the mail closed")
        } else {
            // Fault injection: reject only the queued-to-draft write. The original remains readable.
            let folder = try #require(session.store.directory)
            var sqlite: OpaquePointer?
            try #require(sqlite3_open_v2(folder.appending(path: "mail.sqlite").path, &sqlite, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
            defer { sqlite3_close(sqlite) }
            try #require(sqlite3_exec(sqlite, """
            CREATE TRIGGER reject_draft_write BEFORE UPDATE ON outgoing
            WHEN NEW.state = 'draft' BEGIN SELECT RAISE(FAIL, 'test draft-write failure'); END;
            """, nil, nil, nil) == SQLITE_OK)
            await composer.leave()
            try #require(composer.saveProblem != nil)
        }

        let active = switchAccount ? try openSession() : session
        await active.engine.sendOutgoingNow()
        let requests = transport.paths()
        #expect(!requests.contains("/api/send"), "The unchanged draft still contains the removed file: \(requests)")
        #expect(try active.store.outgoing(id: message.id) != nil, "The original row was sent and deleted")
        if switchAccount {
            // Kept as a draft before the mail closed: it waits for the user, without the removed file.
            let kept = try #require(try active.store.outgoing(id: message.id))
            #expect(kept.state == .draft)
            #expect(kept.attachments.isEmpty)
        } else {
            #expect(FileManager.default.fileExists(atPath: file.path), "Finishing the original message deleted the file copy")
        }
    }
}

private nonisolated final class EmptyTransfer: PartTransfer, @unchecked Sendable {
	let events: AsyncStream<PartEvent>
	private let continuation: AsyncStream<PartEvent>.Continuation

	init() {
		let (stream, cont) = AsyncStream.makeStream(of: PartEvent.self)
		self.events = stream
		self.continuation = cont
	}

	func start(_ request: URLRequest, file: URL, ref: PartRef) async {}
	func running() async -> Set<PartRef> { [] }
	func cancel(where matches: @Sendable (PartRef) -> Bool) async {}
	func mark(_ id: UUID) { continuation.yield(.marker(id)) }
}

private actor ReproTransport: HTTPTransport {
	struct SentCall: Sendable {
		let draftId: String
		let draftAttachmentsAtSendTime: [String]
	}

	var draftAttachments: [String: [String]] = ["d1": ["att1"]]
	var sentCalls: [SentCall] = []
	var deletedDrafts: [String] = []
	private var pauseDeleteAttachment = false
	private var deleteArrived: CheckedContinuation<Void, Never>?
	private var deleteRelease: CheckedContinuation<Void, Never>?
	private var deletePaused = false

	func holdDeleteAttachment() {
		pauseDeleteAttachment = true
	}

	func waitUntilDeleteAttachmentStarts() async {
		if deletePaused { return }
		await withCheckedContinuation { deleteArrived = $0 }
	}

	func resumeDeleteAttachment() {
		pauseDeleteAttachment = false
		deleteRelease?.resume()
		deleteRelease = nil
	}

	func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
		let url = request.url!
		let path = url.path
		let method = request.httpMethod ?? "GET"

		func ok(_ json: String) -> (Data, HTTPURLResponse) {
			(Data(json.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!)
		}

		if method == "GET", path == "/api/compose/recipients" {
			return ok(#"{"recipients":[]}"#)
		}
		if method == "PATCH", path == "/api/drafts/d1" {
			return ok(#"{"ok":true}"#)
		}
		if method == "DELETE", path == "/api/drafts/d1/attachments/att1" {
			if pauseDeleteAttachment {
				deletePaused = true
				deleteArrived?.resume()
				deleteArrived = nil
				await withCheckedContinuation { deleteRelease = $0 }
			}
			draftAttachments["d1"]?.removeAll { $0 == "att1" }
			return ok(#"{"ok":true}"#)
		}
		if method == "DELETE", path == "/api/drafts/d1" {
			deletedDrafts.append("d1")
			draftAttachments["d1"] = nil
			return ok(#"{"ok":true}"#)
		}
		if method == "GET", path == "/api/drafts/d1" {
			let atts = (draftAttachments["d1"] ?? []).map { id in
				#"{"id":"\#(id)","messageId":"d1","filename":"secret.bin","type":"application/octet-stream","size":9000000,"disposition":"attachment"}"#
			}.joined(separator: ",")
			return ok(#"{"draft":{"id":"d1","fromAddr":"me@example.test","toAddr":"bob@example.test","subject":"Original","attachments":[\#(atts)]}}"#)
		}
		if method == "POST", path == "/api/send" {
			let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
			let draftId = body["draftId"] as? String ?? ""
			sentCalls.append(SentCall(draftId: draftId, draftAttachmentsAtSendTime: draftAttachments[draftId] ?? []))
			draftAttachments[draftId] = nil
			return ok(#"{"ok":true}"#)
		}
		return ok(#"{"ok":true}"#)
	}
}

private func makeEnv() throws -> (session: AccountSession, transport: ReproTransport, filesDir: URL, stored: OutgoingMessage) {
	let dir = FileManager.default.temporaryDirectory.appending(path: "r4-repro-\(UUID().uuidString)")
	let filesDir = dir.appending(path: "outgoing", directoryHint: .isDirectory)
	try FileManager.default.createDirectory(at: filesDir, withIntermediateDirectories: true)
	let store = try MailStore.inMemory()
	try store.replaceMailboxes(
		[MailboxInfo(id: "mb1", userId: "acc1", localPart: "me", hostname: "example.test", displayName: "Me", permission: "full_access", isPrimary: true, senderAddresses: ["me@example.test"])],
		folders: [],
		counts: MailCounts()
	)
	let transport = ReproTransport()
	let access = ServerAccess(baseURL: URL(string: "https://mail.example.test")!, accessClientId: "cid", accessClientSecret: "csec")
	let api = APIClient(access: access, sessionToken: "tok", transport: transport)
	let transfer = EmptyTransfer()
	let uploads = LargeUploadCoordinator(
		accountId: "acc1",
		api: api,
		store: store,
		transfer: transfer,
		partsDirectory: dir.appending(path: "parts", directoryHint: .isDirectory),
		requestForPart: { try api.partRequest(draftId: $0, uploadId: $1, part: $2) }
	)
	let engine = SyncEngine(api: api, store: store, uploads: uploads)
	let creds = AccountCredentials(userId: "acc1", email: "me@example.test", name: "Me", role: "user", sessionToken: "tok")
	let session = AccountSession(account: creds, api: api, store: store, engine: engine, uploads: uploads)

	let attFile = filesDir.appending(path: "m1/att-file/secret.bin")
	try FileManager.default.createDirectory(at: attFile.deletingLastPathComponent(), withIntermediateDirectories: true)
	try Data(repeating: 0x41, count: 16).write(to: attFile)
	let att = OutgoingAttachment(id: "a1", filename: "secret.bin", type: "application/octet-stream", file: attFile, size: 9_000_000, large: true)
	var msg = OutgoingMessage(
		id: "m1",
		mailboxId: "mb1",
		from: "me@example.test",
		to: ["bob@example.test"],
		cc: [],
		bcc: [],
		subject: "Original",
		html: "<p>Original</p>",
		text: "Original",
		inReplyTo: nil,
		references: nil,
		threadId: nil,
		forwardOfMessageId: nil,
		serverDraftId: "d1",
		attachments: [att],
		state: .queued,
		createdAt: Date(),
		linkExpiryDays: 7,
		uploads: ["a1": UploadState(serverUploadId: "att1", partSize: 9_000_000, parts: 1, uploaded: [1], completedAttachmentId: "att1")]
	)
	msg.serverDraftOwned = true
	try store.saveOutgoing(msg)
	return (session, transport, filesDir, msg)
}

/// Council round 4, item 1 (Gemini F1): `leave()` during Send or Save waits for it.
@MainActor @Suite struct CouncilRound4LeaveDuringSaveTests {
	/// If the composer disappears (`onDisappear -> model.leave()`) while `saveDraft()` is awaiting
	/// `outbox.reconcileUploads(...)` (removing a large file from the server draft), `leave()`
	/// sees `saveDraft()` return false (`isSaving == true`) and immediately calls `close() -> release()`,
	/// releasing the hold on the STILL-QUEUED stored message. `SyncEngine.releaseOutgoing` then
	/// starts `sendOutgoingNow()` and sends the message WITH the removed file still on the draft!
	@Test func leaveDuringSaveDraftKeepsTheDraft() async throws {
		let (session, transport, filesDir, stored) = try makeEnv()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: filesDir)
		await model.load()

		// User removes the large file and taps "Save as draft".
		let att = try #require(model.attachments.first)
		model.removeAttachment(att)
		await transport.holdDeleteAttachment()

		let saveTask = Task { await model.saveDraft() }
		await transport.waitUntilDeleteAttachmentStarts()

		// While saveDraft() is reconciling on the network, a notification tap dismisses the sheet:
		// ComposeView.onDisappear runs `Task { await model.leave() }`. It waits for the save.
		let leaving = Task { await model.leave() }

		// Give a release, and the send-only pass it would start, a moment to run.
		try await Task.sleep(for: .milliseconds(200))

		await transport.resumeDeleteAttachment()
		_ = await saveTask.value
		await leaving.value

		let sent = await transport.sentCalls
		#expect(sent.isEmpty, "Message that user tapped Save as draft on was SENT while reconciling! sent=\(sent)")
		let row = try session.store.outgoing(id: stored.id)
		#expect(row?.state == .draft, "Expected message to be kept as .draft, got \(String(describing: row?.state))")
	}

	/// Same race when user removes a large file and taps "Send": while `send()` is awaiting
	/// `reconcileUploads` (DELETE attachment), `onDisappear -> model.leave()` releases the hold
	/// early and `SyncEngine.releaseOutgoing` immediately sends the OLD stored message with the
	/// removed file still attached!
	@Test func leaveDuringSendSendsWithoutTheRemovedFile() async throws {
		let (session, transport, filesDir, stored) = try makeEnv()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: filesDir)
		await model.load()

		let att = try #require(model.attachments.first)
		model.removeAttachment(att)
		await transport.holdDeleteAttachment()

		let sendTask = Task { await model.send() }
		await transport.waitUntilDeleteAttachmentStarts()

		let leaving = Task { await model.leave() }
		try await Task.sleep(for: .milliseconds(200))

		await transport.resumeDeleteAttachment()
		_ = await sendTask.value
		await leaving.value

		let sent = await transport.sentCalls
		#expect(sent.allSatisfy { $0.draftAttachmentsAtSendTime.isEmpty },
		        "Removed file was SENT because leave() released the hold during reconcileUploads! sent=\(sent)")
	}
}

/// Council round 4: `leave()` while Send or Save is still keeping the message.
@MainActor @Suite struct CouncilRound4LeaveTests {
	private let files = FileManager.default.temporaryDirectory.appending(path: "mailflare-r4-\(UUID().uuidString)")

	private func session() throws -> AccountSession {
		let access = ServerAccess(baseURL: URL(string: "https://mail.example.test")!, accessClientId: "i", accessClientSecret: "s")
		let account = AccountCredentials(userId: "u1", email: "me@example.test", name: "Me", role: "user", sessionToken: "dev_u1")
		let api = APIClient(access: access, sessionToken: "dev_u1", transport: RouteTransport.signedIn())
		let store = try MailStore.inMemory()
		try store.replaceMailboxes([
			MailboxInfo(id: "box", userId: "u1", localPart: "me", hostname: "example.test", displayName: "Me", permission: "full_access", isPrimary: true, senderAddresses: ["me@example.test"]),
		], folders: [], counts: MailCounts())
		return AccountSession(account: account, api: api, store: store, engine: SyncEngine(api: api, store: store))
	}

	private func queuedMessage(in session: AccountSession) throws -> OutgoingMessage {
		let file = try generatedFile(size: 1_000, named: "Film.mov", in: files)
		let large = OutgoingAttachment(id: "big", filename: "Film.mov", type: "video/quicktime", file: file, size: 1_000, large: true)
		var message = OutgoingMessage(id: "out-1", mailboxId: "box", from: "me@example.test", to: ["anna@example.org"], cc: [], bcc: [], subject: "Der Film", html: "<p>Hier</p>", text: "Hier",
		                              inReplyTo: nil, references: nil, threadId: nil, forwardOfMessageId: nil, serverDraftId: "draft-1", attachments: [large],
		                              state: .queued, createdAt: Date(timeIntervalSince1970: 1_795_000_000), linkExpiryDays: 7,
		                              uploads: ["big": UploadState(serverUploadId: "big-up", partSize: 67_108_864, parts: 1, uploaded: [1], completedAttachmentId: "big-up")])
		message.serverDraftOwned = true
		try session.store.saveOutgoing(message)
		return message
	}

	/// The user removes the large file from a queued message and chooses "Save as draft". While the
	/// outbox is taking the file off the server draft, the composer goes (a notification is tapped:
	/// `composer.intent = nil`, then `onDisappear` -> `leave()`).
	@Test func `a composer that goes while it keeps the message does not give the stored original back`() async throws {
		let session = try session()
		let stored = try queuedMessage(in: session)
		let outbox = OutboxStub()
		let model = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: files, outbox: outbox)
		await model.load()
		model.removeAttachment(try #require(model.attachments.first))
		let store = session.store
		let leaving = TaskSlot()
		await outbox.waitDuringReconcile {
			// onDisappear's task: it cannot end before the save it waits for, which waits here.
			await leaving.set(Task { @MainActor in await model.leave() })
			try? await Task.sleep(for: .milliseconds(100))
			let released = await outbox.released
			let row = try? store.outgoing(id: stored.id)
			#expect(!(released.contains(stored.id) && row?.state == .queued && row?.attachments.count == 1),
			        "the hold was given back while the stored message is still the queued original with the removed file: released \(released), state \(String(describing: row?.state)), files \(row?.attachments.map(\.filename) ?? [])")
		}

		#expect(await model.saveDraft())
		await leaving.task?.value
		let row = try #require(try session.store.outgoing(id: stored.id))
		#expect(row.state == .draft)
		#expect(row.attachments.isEmpty)
	}
}

/// Holds a task made inside a hook, so the test can wait for it.
private actor TaskSlot {
	private(set) var task: Task<Void, Never>?
	func set(_ task: Task<Void, Never>) { self.task = task }
}

/// Council round 5 (GPT Sol & Claude Fable): account switch A -> B -> A while A's composer is still
/// saving must not send the original with a removed file, and a slow save must not have its store
/// closed out from under it.
@MainActor @Suite(.serialized) struct CouncilRound5AccountSwitchTests {
	private let server = URL(string: "https://mail.example.test")!

	private func makeTwoAccountApp(transport: any HTTPTransport) async throws -> (app: AppModel, directory: URL) {
		let directory = FileManager.default.temporaryDirectory.appending(path: "r5-app-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		let credentials = InMemoryCredentialStore()
		try credentials.saveAccess(ServerAccess(baseURL: server, accessClientId: "cid", accessClientSecret: "csec"))
		try credentials.save(AccountCredentials(userId: "u1", email: "me@example.test", name: "Me", role: "user", sessionToken: "tok1"))
		try credentials.save(AccountCredentials(userId: "u2", email: "other@example.test", name: "Other", role: "user", sessionToken: "tok2"))
		let testId = UUID().uuidString
		let suite = "mailflare.r5.\(testId)"
		let defaults = UserDefaults(suiteName: suite)!
		defaults.removePersistentDomain(forName: suite)
		let app = AppModel(dependencies: AppDependencies(
			credentials: credentials, storeDirectory: directory, transport: transport, defaults: defaults, deviceName: "Test iPhone",
			makeTransfer: { BackgroundPartTransfer(accountId: "r5-\(testId)-\($0)") }
		))
		await app.start(syncing: false)
		return (app, directory)
	}

	private func seedQueuedMessage(in session: AccountSession, directory: URL) throws -> OutgoingMessage {
		try session.store.replaceMailboxes(
			[MailboxInfo(id: "mb1", userId: session.account.userId, localPart: "me", hostname: "example.test", displayName: "Me", permission: "full_access", isPrimary: true, senderAddresses: ["me@example.test"])],
			folders: [],
			counts: MailCounts()
		)
		let filesDir = directory.appending(path: "outgoing", directoryHint: .isDirectory)
		let attFile = filesDir.appending(path: "m1/att-file/secret.bin")
		try FileManager.default.createDirectory(at: attFile.deletingLastPathComponent(), withIntermediateDirectories: true)
		try Data(repeating: 0x41, count: 16).write(to: attFile)
		let att = OutgoingAttachment(id: "a1", filename: "secret.bin", type: "application/octet-stream", file: attFile, size: 9_000_000, large: true)
		var msg = OutgoingMessage(
			id: "m1",
			mailboxId: "mb1",
			from: "me@example.test",
			to: ["bob@example.test"],
			cc: [],
			bcc: [],
			subject: "Original",
			html: "<p>Original</p>",
			text: "Original",
			inReplyTo: nil,
			references: nil,
			threadId: nil,
			forwardOfMessageId: nil,
			serverDraftId: "d1",
			attachments: [att],
			state: .queued,
			createdAt: Date(),
			linkExpiryDays: 7,
			uploads: ["a1": UploadState(serverUploadId: "att1", partSize: 9_000_000, parts: 1, uploaded: [1], completedAttachmentId: "att1")]
		)
		msg.serverDraftOwned = true
		try session.store.saveOutgoing(msg)
		return msg
	}

	/// GPT round 5: switch A -> B -> A while A's composer is mid-leave (reconcileUploads on network).
	/// The new session for A must not send the queued original with the removed file.
	@Test func switchABAndBackWhileComposerIsSavingNeverSendsRemovedFile() async throws {
		let transport = ReproTransport()
		let (app, directory) = try await makeTwoAccountApp(transport: transport)
		defer { try? FileManager.default.removeItem(at: directory) }

		let sessionA1 = try #require(app.session)
		#expect(sessionA1.account.userId == "u1")
		let stored = try seedQueuedMessage(in: sessionA1, directory: directory)

		let composer = ComposeModel(intent: .outgoing(id: stored.id), session: sessionA1, filesDirectory: directory.appending(path: "outgoing", directoryHint: .isDirectory))
		await composer.load()
		composer.removeAttachment(try #require(composer.attachments.first))
		await transport.holdDeleteAttachment()

		// Composer starts leaving (saving as draft without secret.bin), paused on network DELETE.
		let leaving = Task { await composer.leave() }
		await transport.waitUntilDeleteAttachmentStarts()

		// User switches A -> B and right back B -> A while A's composer is still saving.
		await app.switchAccount(userId: "u2")
		await app.switchAccount(userId: "u1")
		let sessionA2 = try #require(app.session)
		#expect(sessionA2.account.userId == "u1")
		#expect(sessionA2 !== sessionA1)

		// The new session for A runs its outbox while composer on A1 is still mid-save.
		await sessionA2.engine.sendOutgoingNow()
		try await Task.sleep(for: .milliseconds(100))

		let sentWhileSaving = await transport.sentCalls
		#expect(sentWhileSaving.isEmpty, "Second session for account A sent the queued original with the removed file! sent=\(sentWhileSaving)")

		// Slow network completes: composer finishes saving `.draft` without the removed file.
		await transport.resumeDeleteAttachment()
		await leaving.value
		#expect(composer.saveProblem == nil)

		await sessionA2.engine.sendOutgoingNow()
		let sentAfter = await transport.sentCalls
		#expect(sentAfter.isEmpty, "Draft saved by composer should not be sent! sent=\(sentAfter)")
		let kept = try #require(try sessionA2.store.outgoing(id: stored.id))
		#expect(kept.state == .draft)
		#expect(kept.attachments.isEmpty)
	}

	/// Claude round 5: `OpenComposers.allLeft` waits as long as a composer is still open/saving
	/// (no 10s cutoff), wakes immediately when the composer leaves, and releases on deallocation so
	/// a dropped composer cannot hang store cleanup.
	@Test func openComposersWaitsUntilComposerLeavesOrDeallocates() async throws {
		let store = try MailStore.inMemory()
		var reg: OpenComposers.Registration? = OpenComposers.shared.opened(store)

		nonisolated final class Flag: Sendable {
			let done = Mutex(false)
		}
		let flag = Flag()
		let waiter = Task {
			await OpenComposers.shared.allLeft(store)
			flag.done.withLock { $0 = true }
		}
		try await Task.sleep(for: .milliseconds(80))
		#expect(!flag.done.withLock { $0 }, "allLeft must not return while a composer is still open")

		reg?.leave()
		reg = nil
		await waiter.value
		#expect(flag.done.withLock { $0 })

		// Safety net: deallocating an unclosed registration also wakes waiters.
		let flag2 = Flag()
		var leaked: OpenComposers.Registration? = OpenComposers.shared.opened(store)
		let waiter2 = Task {
			await OpenComposers.shared.allLeft(store)
			flag2.done.withLock { $0 = true }
		}
		try await Task.sleep(for: .milliseconds(50))
		#expect(!flag2.done.withLock { $0 })
		_ = leaked
		leaked = nil
		await waiter2.value
		#expect(flag2.done.withLock { $0 })
	}

	/// Failed save on A followed by A -> B -> A must keep the unchanged original from being sent.
	@Test func failedSaveHoldSurvivesAccountSwitchABAndBack() async throws {
		let transport = ReproTransport()
		let (app, directory) = try await makeTwoAccountApp(transport: transport)
		defer { try? FileManager.default.removeItem(at: directory) }

		let sessionA1 = try #require(app.session)
		let stored = try seedQueuedMessage(in: sessionA1, directory: directory)

		let composer = ComposeModel(intent: .outgoing(id: stored.id), session: sessionA1, filesDirectory: directory.appending(path: "outgoing", directoryHint: .isDirectory))
		await composer.load()
		composer.removeAttachment(try #require(composer.attachments.first))

		// Fault injection: block writing `.draft` so saveDraft() and close()'s fallback both fail.
		let folder = try #require(sessionA1.store.directory)
		var sqlite: OpaquePointer?
		try #require(sqlite3_open_v2(folder.appending(path: "mail.sqlite").path, &sqlite, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
		defer { sqlite3_close(sqlite) }
		try #require(sqlite3_exec(sqlite, """
		CREATE TRIGGER reject_draft_write_r5 BEFORE UPDATE ON outgoing
		WHEN NEW.state = 'draft' BEGIN SELECT RAISE(FAIL, 'test draft-write failure'); END;
		""", nil, nil, nil) == SQLITE_OK)

		await composer.leave()
		try #require(composer.saveProblem != nil)

		// Switch A -> B -> A: new session for A must still respect the failed-save hold.
		await app.switchAccount(userId: "u2")
		await app.switchAccount(userId: "u1")
		let sessionA2 = try #require(app.session)
		#expect(sessionA2 !== sessionA1)

		await sessionA2.engine.sendOutgoingNow()
		#expect(await transport.sentCalls.isEmpty, "Switching A -> B -> A lost the failed-save hold and sent the original!")
		#expect(try sessionA2.store.outgoing(id: stored.id) != nil)

		// Once DB writes work again and the user opens the message in a new composer and saves as draft, the hold clears.
		try #require(sqlite3_exec(sqlite, "DROP TRIGGER reject_draft_write_r5;", nil, nil, nil) == SQLITE_OK)
		let composer2 = ComposeModel(intent: .outgoing(id: stored.id), session: sessionA2, filesDirectory: directory.appending(path: "outgoing", directoryHint: .isDirectory))
		await composer2.load()
		composer2.removeAttachment(try #require(composer2.attachments.first))
		#expect(await composer2.saveDraft())
		await composer2.close()
		let kept = try #require(try sessionA2.store.outgoing(id: stored.id))
		#expect(kept.state == .draft)
		#expect(kept.attachments.isEmpty)
	}

	/// GPT Sol #2: a notification opened while an account is signing out must not reopen that account.
	@Test func notificationDuringSignOutDoesNotReopenAccount() async throws {
		actor PausedSyncTransport: HTTPTransport {
			private var syncArrived: CheckedContinuation<Void, Never>?
			private var syncStarted = false

			func waitUntilSyncStarts() async {
				if syncStarted { return }
				await withCheckedContinuation { syncArrived = $0 }
			}

			func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
				let url = request.url!
				let path = url.path
				func ok(_ json: String) -> (Data, HTTPURLResponse) {
					(Data(json.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!)
				}
				if path == "/api/app/sync" {
					syncStarted = true
					syncArrived?.resume()
					syncArrived = nil
					// Wait until cancelled by `engine.stop()`.
					try await Task.sleep(for: .seconds(10))
				}
				return ok(#"{"ok":true}"#)
			}
		}

		let transport = PausedSyncTransport()
		let directory = FileManager.default.temporaryDirectory.appending(path: "r6-signout-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		let credentials = InMemoryCredentialStore()
		try credentials.saveAccess(ServerAccess(baseURL: server, accessClientId: "cid", accessClientSecret: "csec"))
		try credentials.save(AccountCredentials(userId: "u1", email: "me@example.test", name: "Me", role: "user", sessionToken: "tok1"))
		let suite = "mailflare.r6.signout.\(UUID().uuidString)"
		let defaults = UserDefaults(suiteName: suite)!
		defaults.removePersistentDomain(forName: suite)
		let app = AppModel(dependencies: AppDependencies(credentials: credentials, storeDirectory: directory, transport: transport, defaults: defaults, deviceName: "Test iPhone"))
		await app.start(syncing: true)
		await transport.waitUntilSyncStarts()

		let signingOut = Task { await app.signOut(userId: "u1") }
		try await Task.sleep(for: .milliseconds(20))
		await app.openFromNotification(userId: "u1", messageId: "m1")
		await signingOut.value

		#expect(app.accounts.isEmpty)
		#expect(app.session == nil, "notification reopened an account that was signing out")
		#expect(app.phase == .needsSignIn)
	}

	/// GPT Astra #1 on ComposeModel.discard(): if SQLite refuses deleting the row, `discard()` must
	/// keep the failed-save hold so the original is never sent.
	@Test func failedComposeDiscardKeepsFailedSaveHold() async throws {
		let transport = ReproTransport()
		let (app, directory) = try await makeTwoAccountApp(transport: transport)
		defer { try? FileManager.default.removeItem(at: directory) }

		let session = try #require(app.session)
		let stored = try seedQueuedMessage(in: session, directory: directory)

		let composer = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: directory.appending(path: "outgoing", directoryHint: .isDirectory))
		await composer.load()
		composer.removeAttachment(try #require(composer.attachments.first))

		let folder = try #require(session.store.directory)
		var sqlite: OpaquePointer?
		try #require(sqlite3_open_v2(folder.appending(path: "mail.sqlite").path, &sqlite, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
		defer { sqlite3_close(sqlite) }
		try #require(sqlite3_exec(sqlite, """
		CREATE TRIGGER reject_delete_compose_r6 BEFORE DELETE ON outgoing
		BEGIN SELECT RAISE(FAIL, 'test delete failure'); END;
		""", nil, nil, nil) == SQLITE_OK)

		await composer.discard()
		await composer.close()

		#expect(try session.store.outgoing(id: stored.id)?.state == .draft)
		#expect(session.store.holds.isHeld(stored.id), "failed discard dropped the hold")
		await session.engine.sendOutgoingNow()
		#expect(await transport.sentCalls.isEmpty, "failed discard let the original be sent")
	}

	/// Gemini #2 on ComposeModel: two overlapping composers on the same session have independent
	/// hold tokens, so closing the first does not drop the second's hold.
	@Test func overlappingComposersOnSameEngineKeepIndependentHoldTokens() async throws {
		let transport = ReproTransport()
		let (app, directory) = try await makeTwoAccountApp(transport: transport)
		defer { try? FileManager.default.removeItem(at: directory) }

		let session = try #require(app.session)
		let stored = try seedQueuedMessage(in: session, directory: directory)
		let filesDir = directory.appending(path: "outgoing", directoryHint: .isDirectory)

		let composer1 = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: filesDir)
		let composer2 = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: filesDir)
		await composer1.load()
		await composer2.load()

		// Composer 1 closes unchanged; composer 2 is still open and holding the message.
		await composer1.close()
		#expect(session.store.holds.isHeld(stored.id))
		await session.engine.sendOutgoingNow()
		#expect(await transport.sentCalls.isEmpty, "closing composer 1 dropped composer 2's hold on the same engine")

		await composer2.close()
	}

	/// Claude round 6 (F3): reopening a message while a leaving composer is mid-save (`reconcileUploads`
	/// followed by `discardServerDraft` and SQLite write) must wait until the updated row and sidecar
	/// are committed, never reading the pre-save original.
	@Test func reopenedMessageShowsWhatTheLeavingComposerKept() async throws {
		let (session, transport, filesDir, stored) = try makeEnv()
		let first = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: filesDir)
		await first.load()
		first.subject = "Changed"
		first.removeAttachment(try #require(first.attachments.first))
		await transport.holdDeleteAttachment()

		let leaving = Task { await first.leave() }
		await transport.waitUntilDeleteAttachmentStarts()

		let second = ComposeModel(intent: .outgoing(id: stored.id), session: session, filesDirectory: filesDir)
		let opening = Task { await second.load() }
		try await Task.sleep(for: .milliseconds(200))

		await transport.resumeDeleteAttachment()
		await leaving.value
		await opening.value

		#expect(second.subject == "Changed")
		#expect(second.attachments.isEmpty)
		_ = await second.send()
		await session.engine.sendOutgoingNow()
		#expect(try session.store.outgoing(id: stored.id)?.subject != "Original")
		await second.close()
	}
}
