import Foundation
import SQLite3
import Synchronization
import Testing
@testable import MailflareKit

/// Council review round 6 (GPT Sol, GPT Astra 6.3, Gemini Neon):
/// - Failed discard never clears a failed-save hold.
/// - Two engines on the same account never process or send the same message concurrently.
/// - Releasing another owner during `keeping` does not strand the hold.
/// - Overlapping holds on the same engine survive the first release during `keeping`.
/// - `LargeUploadCoordinator.start` respects cross-session holds taken mid-`fill()`.
@Suite struct CouncilRound6Tests {
	private static let msgId = "ffffffff-ffff-4fff-8fff-ffffffffffff"

	private func makeDirectory() throws -> URL {
		let dir = FileManager.default.temporaryDirectory.appending(path: "r6-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
		return dir
	}

	private func makeSession(userId: String, directory: URL, server: FakeServer) throws -> (store: MailStore, transfer: FakePartTransfer, coordinator: LargeUploadCoordinator, engine: SyncEngine, runner: Task<Void, Never>) {
		let store = try MailStore.open(userId: userId, directory: directory)
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: userId,
			api: server,
			store: store,
			transfer: transfer,
			partsDirectory: directory.appending(path: "parts"),
			requestForPart: { draftId, uploadId, part in
				var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draftId)/uploads/\(uploadId)?part=\(part)")!)
				request.httpMethod = "PUT"
				return request
			}
		)
		let engine = SyncEngine(api: server, store: store, settings: SyncSettings(pageSize: 50), uploads: coordinator, now: { testNow })
		let runner = Task { await coordinator.run() }
		return (store, transfer, coordinator, engine, runner)
	}

	private func seedQueuedWithCompletedLargeFile(in store: MailStore, server: FakeServer, directory: URL, id: String = CouncilRound6Tests.msgId) async throws -> OutgoingMessage {
		let file = directory.appending(path: "\(id)-video.mov")
		try Data(repeating: 0x2A, count: 20).write(to: file)
		let attachment = OutgoingAttachment(id: "a1", filename: "video.mov", type: "video/quicktime", file: file, size: 20, large: true)
		var message = outgoing(id, subject: "Original", attachments: [attachment])
		let draftId = try await server.createDraft(message.payload, requestId: id)
		let started = try await server.startUpload(draftId: draftId, name: attachment.filename, size: attachment.size, contentType: attachment.type, fingerprint: "ios:\(id):a1")
		let uploadId: String
		switch started {
		case let .upload(id, _, _, _): uploadId = id
		case let .stored(id): uploadId = id
		}
		try await server.receivePart(draftId: draftId, uploadId: uploadId, part: 1)
		try await server.receivePart(draftId: draftId, uploadId: uploadId, part: 2)
		let completedId = try await server.completeUpload(draftId: draftId, uploadId: uploadId)
		message.serverDraftId = draftId
		message.serverDraftOwned = true
		message.uploads["a1"] = UploadState(serverUploadId: uploadId, partSize: 10, parts: 2, uploaded: [1, 2], completedAttachmentId: completedId)
		try store.saveOutgoing(message)
		return message
	}

	/// GPT Sol #1 & GPT Astra #1: if `store.discardOutgoing` fails to delete the row, the
	/// failed-save hold must remain so the queued original is never sent.
	@Test func a_failedDiscardKeepsFailedSaveHoldAndNeverSendsOriginal() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let session = try makeSession(userId: "acc-discard", directory: directory, server: server)
		defer { session.runner.cancel(); try? session.store.close() }
		let stored = try await seedQueuedWithCompletedLargeFile(in: session.store, server: server, directory: directory)

		#expect(await session.engine.holdOutgoing(id: stored.id))
		await session.engine.keepHeldAfterFailedSave(id: stored.id)
		#expect(session.store.holds.isHeld(stored.id))

		let folder = try #require(session.store.directory)
		var sqlite: OpaquePointer?
		try #require(sqlite3_open_v2(folder.appending(path: "mail.sqlite").path, &sqlite, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
		defer { sqlite3_close(sqlite) }
		try #require(sqlite3_exec(sqlite, """
		CREATE TRIGGER reject_delete_r6 BEFORE DELETE ON outgoing
		BEGIN SELECT RAISE(FAIL, 'test delete failure'); END;
		""", nil, nil, nil) == SQLITE_OK)

		await session.engine.discardOutgoing(id: stored.id)

		#expect(try session.store.outgoing(id: stored.id)?.state == .queued)
		#expect(session.store.holds.isHeld(stored.id), "failed discard cleared the failed-save hold")
		await session.engine.sendOutgoingNow()
		#expect(await server.sent.isEmpty, "failed discard let the queued original be sent")
	}

	/// GPT Sol #3, GPT Astra #2 & Gemini #3: two engines on the same account folder must never
	/// create duplicate forwarding drafts or call `/api/send` concurrently for the same message.
	@Test func b_twoEnginesNeverCreateDuplicateForwardDraftsOrSendConcurrently() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let first = try makeSession(userId: "acc-dup", directory: directory, server: server)
		defer { first.runner.cancel(); try? first.store.close() }
		let second = try makeSession(userId: "acc-dup", directory: directory, server: server)
		defer { second.runner.cancel(); try? second.store.close() }

		// Case 1: Forward message without a draft yet — concurrent outbox passes must not create two drafts.
		let forwardId = "11111111-1111-4111-8111-111111111111"
		let forward = OutgoingMessage(
			id: forwardId, mailboxId: "mb1", from: "me@example.test", to: ["bob@example.test"], cc: [], bcc: [],
			subject: "One forward", html: "<p>Fwd</p>", text: "Fwd", inReplyTo: nil, references: nil, threadId: nil,
			forwardOfMessageId: "orig-1", serverDraftId: nil, attachments: [], state: .queued, createdAt: testNow
		)
		try first.store.saveOutgoing(forward)

		let secondPass = Mutex<Task<Void, Never>?>(nil)
		await server.onSend {
			if secondPass.withLock({ $0 == nil }) {
				secondPass.withLock { $0 = Task { await second.engine.sendOutgoingNow() } }
				try? await Task.sleep(for: .milliseconds(50))
			}
		}
		await first.engine.sendOutgoingNow()
		if let task = secondPass.withLock({ $0 }) { await task.value }

		let sentSubjects = await server.sent.map(\.subject)
		#expect(sentSubjects == ["One forward"], "expected one send, got \(sentSubjects)")
		let sendCalls = await server.composeCalls.filter { $0.hasPrefix("send ") }
		#expect(sendCalls.count == 1, "two engines called /api/send concurrently: \(sendCalls)")
	}

	/// GPT Astra #3 & Gemini #1: releasing owner 2 while owner 1 is inside `reconcileUploads`
	/// must remove owner 2 cleanly so the message is not permanently stranded after owner 1 finishes.
	@Test func c_otherEngineReleaseDuringKeepingDoesNotStrandHold() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let first = try makeSession(userId: "acc-strand", directory: directory, server: server)
		defer { first.runner.cancel(); try? first.store.close() }
		let second = try makeSession(userId: "acc-strand", directory: directory, server: server)
		defer { second.runner.cancel(); try? second.store.close() }
		let stored = try await seedQueuedWithCompletedLargeFile(in: first.store, server: server, directory: directory)

		#expect(await first.engine.holdOutgoing(id: stored.id))
		#expect(await second.engine.holdOutgoing(id: stored.id))

		let gate = R6Gate()
		await server.onRemoveAttachment {
			await gate.wait()
		}

		var edited = stored
		edited.attachments = []
		let reconciling = Task { await first.engine.reconcileUploads(previous: stored, current: edited) }
		try await eventually("reconcile reached removeAttachment") { await gate.reached }

		// Engine 2 releases while engine 1 is reconciling.
		await second.engine.releaseOutgoing(id: stored.id)
		#expect(first.store.holds.isHeld(stored.id), "engine 1 still holds and reconciles the message")

		await gate.release()
		let kept = await reconciling.value
		try first.store.updateOutgoing(id: stored.id) { $0 = kept }
		await first.engine.releaseOutgoing(id: stored.id)

		#expect(!first.store.holds.isHeld(stored.id), "engine 2's hold leaked after engine 1 finished")
		await second.engine.sendOutgoingNow()
		try await eventually("message is sent once unheld") { await server.sent.count == 1 }
	}

	/// Gemini #2: overlapping holds on the same `SyncEngine` while the first is reconciling must
	/// keep the message held when the second `holdOutgoing` returns `true`.
	@Test func d_sameEngineOverlappingHoldSurvivesFirstReleaseDuringKeeping() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let session = try makeSession(userId: "acc-overlap", directory: directory, server: server)
		defer { session.runner.cancel(); try? session.store.close() }
		let stored = try await seedQueuedWithCompletedLargeFile(in: session.store, server: server, directory: directory)

		#expect(await session.engine.holdOutgoing(id: stored.id))
		let gate = R6Gate()
		await server.onRemoveAttachment {
			await gate.wait()
		}

		var edited = stored
		edited.attachments = []
		let reconciling = Task { await session.engine.reconcileUploads(previous: stored, current: edited) }
		try await eventually("reconcile reached removeAttachment") { await gate.reached }

		// Second hold on the SAME engine arrives while the first is in `reconcileUploads`.
		let secondHold = Task { await session.engine.holdOutgoing(id: stored.id) }
		try await Task.sleep(for: .milliseconds(30))

		await gate.release()
		let kept = await reconciling.value
		try session.store.updateOutgoing(id: stored.id) { $0 = kept }
		await session.engine.releaseOutgoing(id: stored.id)

		#expect(await secondHold.value == true)
		#expect(session.store.holds.isHeld(stored.id), "second hold on same engine was dropped by first release")
		await session.engine.sendOutgoingNow()
		#expect(await server.sent.isEmpty, "outbox sent message while second hold was active")
	}

	/// Gemini #4: a cross-session hold taken while another coordinator is mid-`fill()` must cancel
	/// the part just started and skip subsequent planned parts.
	@Test func e_secondCoordinatorRespectsCrossSessionHoldMidFill() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let first = try makeSession(userId: "acc-fill", directory: directory, server: server)
		defer { first.runner.cancel(); try? first.store.close() }

		let file = directory.appending(path: "two-parts.bin")
		try Data(repeating: 0x55, count: 20).write(to: file)
		let att = OutgoingAttachment(id: "a1", filename: "two-parts.bin", type: "application/octet-stream", file: file, size: 20, large: true)
		var message = outgoing(Self.msgId, subject: "TwoParts", attachments: [att])
		message.serverDraftId = try await server.createDraft(message.payload, requestId: Self.msgId)
		message.serverDraftOwned = true
		try first.store.saveOutgoing(message)

		let store2 = try MailStore.open(userId: "acc-fill", directory: directory)
		defer { try? store2.close() }
		let transfer2 = HookedPartTransfer { ref in
			if ref.part == 1 {
				_ = await first.engine.holdOutgoing(id: Self.msgId)
			}
		}
		let coord2 = LargeUploadCoordinator(
			accountId: "acc-fill",
			api: server,
			store: store2,
			transfer: transfer2,
			partsDirectory: directory.appending(path: "parts2"),
			requestForPart: { draftId, uploadId, part in
				var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draftId)/uploads/\(uploadId)?part=\(part)")!)
				request.httpMethod = "PUT"
				return request
			}
		)

		await coord2.resume()
		let startedParts = transfer2.startedParts
		let cancelledParts = transfer2.cancelledParts
		#expect(startedParts == [1], "coordinator started further parts after cross-session hold: \(startedParts)")
		#expect(cancelledParts.contains(1), "coordinator did not cancel part 1 when hold arrived during start: \(cancelledParts)")
	}

	/// Round 7 (GPT Sol #1): if a hold arrives while `requestForPart` is running, `transfer.start`
	/// must never be called at all.
	@Test func f_holdDuringRequestForPartPreventsTransferStart() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let first = try makeSession(userId: "acc-reqhold", directory: directory, server: server)
		defer { first.runner.cancel(); try? first.store.close() }

		let file = directory.appending(path: "one-part.bin")
		try Data(repeating: 0x66, count: 10).write(to: file)
		let att = OutgoingAttachment(id: "a1", filename: "one-part.bin", type: "application/octet-stream", file: file, size: 10, large: true)
		var message = outgoing(Self.msgId, subject: "OnePart", attachments: [att])
		message.serverDraftId = try await server.createDraft(message.payload, requestId: Self.msgId)
		message.serverDraftOwned = true
		try first.store.saveOutgoing(message)

		let store2 = try MailStore.open(userId: "acc-reqhold", directory: directory)
		defer { try? store2.close() }
		let transfer2 = HookedPartTransfer { _ in }
		let coord2 = LargeUploadCoordinator(
			accountId: "acc-reqhold",
			api: server,
			store: store2,
			transfer: transfer2,
			partsDirectory: directory.appending(path: "parts2"),
			requestForPart: { draftId, uploadId, part in
				// Simulate a hold landing synchronously before `transfer.start` is called.
				store2.holds.hold(Self.msgId, owner: UUID(), counted: false)
				var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draftId)/uploads/\(uploadId)?part=\(part)")!)
				request.httpMethod = "PUT"
				return request
			}
		)

		await coord2.resume()
		#expect(transfer2.startedParts.isEmpty, "transfer.start was called even though message became held before start")
	}

	/// Round 7 (GPT Astra #1 & GPT Sol #2): when engine A (without uploads, or failing offline)
	/// finishes processing a message, engine B waiting on `acquireProcessing` immediately takes over
	/// and uploads/sends it without waiting for a later sync.
	@Test func g_waitingEngineTakesOverAfterOtherEngineFinishesProcessing() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		// Engine A: notification-style engine with NO upload coordinator.
		let storeA = try MailStore.open(userId: "acc-handoff", directory: directory)
		defer { try? storeA.close() }
		let engineA = SyncEngine(api: server, store: storeA, now: { testNow })

		// Engine B: active session engine WITH an upload coordinator.
		let activeB = try makeSession(userId: "acc-handoff", directory: directory, server: server)
		defer { activeB.runner.cancel(); try? activeB.store.close() }

		let file = directory.appending(path: "handoff.bin")
		try Data(repeating: 0x77, count: 20).write(to: file)
		let att = OutgoingAttachment(id: "a1", filename: "handoff.bin", type: "application/octet-stream", file: file, size: 20, large: true)
		try storeA.saveOutgoing(outgoing(Self.msgId, subject: "Handoff", attachments: [att]))

		let gate = R6Gate()
		await server.onCreateDraft {
			await gate.wait()
		}

		let taskA = Task { await engineA.sendOutgoingNow() }
		try await eventually("engine A entered createDraft") { await gate.reached }
		let taskB = Task { await activeB.engine.sendOutgoingNow() }
		try await Task.sleep(for: .milliseconds(30))

		await gate.release()
		await taskA.value
		await taskB.value

		#expect(await activeB.transfer.started.count == 2, "upload-capable engine B should immediately start parts after engine A finished draft creation")
	}

	/// Round 7 (GPT Astra #2 & GPT Sol #3): two token-less holds on the same engine where one
	/// releases during `reconcileUploads` and the other releases afterward must not strand the hold.
	@Test func h_twoTokenlessHoldsOnSameEngineReleaseCleanlyAcrossReconcile() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let session = try makeSession(userId: "acc-tokenless", directory: directory, server: server)
		defer { session.runner.cancel(); try? session.store.close() }
		let stored = try await seedQueuedWithCompletedLargeFile(in: session.store, server: server, directory: directory)

		#expect(await session.engine.holdOutgoing(id: stored.id))
		#expect(await session.engine.holdOutgoing(id: stored.id))

		await server.onRemoveAttachment {
			await session.engine.releaseOutgoing(id: stored.id)
		}

		var edited = stored
		edited.attachments = []
		let kept = await session.engine.reconcileUploads(previous: stored, current: edited)
		try session.store.updateOutgoing(id: stored.id) { $0 = kept }
		#expect(session.store.holds.isHeld(stored.id), "second hold must still protect the message until released")

		await session.engine.releaseOutgoing(id: stored.id)
		#expect(!session.store.holds.isHeld(stored.id), "message remained stranded after both token-less holds released")
		try await eventually("sent after both releases") { await server.sent.count == 1 }
	}
}

private actor R6Gate {
	private var open = false
	private var waiters: [CheckedContinuation<Void, Never>] = []
	private(set) var reached = false
	func wait() async {
		reached = true
		if open { return }
		await withCheckedContinuation { waiters.append($0) }
	}
	func release() {
		open = true
		for waiter in waiters { waiter.resume() }
		waiters = []
	}
}

private func eventually(_ what: String, _ condition: @Sendable () async throws -> Bool) async throws {
	for _ in 0..<600 {
		if try await condition() { return }
		try await Task.sleep(for: .milliseconds(5))
	}
	Issue.record("never happened: \(what)")
}

private final class HookedPartTransfer: PartTransfer, Sendable {
	let events = AsyncStream<PartEvent> { $0.finish() }
	private let onStart: @Sendable (PartRef) async -> Void
	private let state = Mutex<(started: [Int], cancelled: [Int], active: Set<PartRef>)>(([], [], []))

	init(onStart: @escaping @Sendable (PartRef) async -> Void) {
		self.onStart = onStart
	}

	var startedParts: [Int] { state.withLock { $0.started } }
	var cancelledParts: [Int] { state.withLock { $0.cancelled } }

	func start(_ request: URLRequest, file: URL, ref: PartRef) async {
		state.withLock {
			$0.started.append(ref.part)
			$0.active.insert(ref)
		}
		await onStart(ref)
	}

	func running() async -> Set<PartRef> { state.withLock { $0.active } }

	func cancel(where predicate: @Sendable (PartRef) -> Bool) async {
		state.withLock { state in
			for ref in state.active where predicate(ref) {
				state.cancelled.append(ref.part)
				state.active.remove(ref)
			}
		}
	}

	func mark(_ id: UUID) {}
}
