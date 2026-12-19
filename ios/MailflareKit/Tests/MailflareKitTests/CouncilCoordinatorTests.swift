import Foundation
import Testing
@testable import MailflareKit

/// Helper wrapper over FakeServer allowing a hook right inside `startUpload` so a test can
/// deterministically trigger actor reentrancy (e.g. `pause` or saving as `.draft`) while
/// `startUpload` is in flight.
private actor HookedAPI: MailAPI {
	let base: FakeServer
	var beforeStartUpload: (@Sendable (String, String) async -> Void)?

	init(_ base: FakeServer) { self.base = base }
	func onStartUpload(_ hook: (@Sendable (String, String) async -> Void)?) { beforeStartUpload = hook }

	func sync(cursor: String?, days: Int, limit: Int) async throws -> SyncPage { try await base.sync(cursor: cursor, days: days, limit: limit) }
	func mailboxes() async throws -> [MailboxInfo] { try await base.mailboxes() }
	func folders(mailboxId: String) async throws -> [FolderInfo] { try await base.folders(mailboxId: mailboxId) }
	func counts(mailboxId: String?) async throws -> MailCounts { try await base.counts(mailboxId: mailboxId) }
	func message(id: String) async throws -> MessageDetail { try await base.message(id: id) }
	func attachment(messageId: String, attachmentId: String, filename: String) async throws -> URL { try await base.attachment(messageId: messageId, attachmentId: attachmentId, filename: filename) }
	func createDraft(_ draft: DraftPayload, requestId: String?) async throws -> String { try await base.createDraft(draft, requestId: requestId) }
	func updateDraft(id: String, _ draft: DraftPayload) async throws { try await base.updateDraft(id: id, draft) }
	func send(_ draft: DraftPayload, draftId: String, attachments: [OutgoingAttachment], linkExpiryDays: Int?) async throws { try await base.send(draft, draftId: draftId, attachments: attachments, linkExpiryDays: linkExpiryDays) }
	func draft(id: String) async throws -> ServerDraft { try await base.draft(id: id) }
	func deleteDraft(id: String) async throws { try await base.deleteDraft(id: id) }
	func startUpload(draftId: String, name: String, size: Int, contentType: String, fingerprint: String) async throws -> UploadStart {
		if let hook = beforeStartUpload {
			beforeStartUpload = nil
			await hook(draftId, name)
		}
		return try await base.startUpload(draftId: draftId, name: name, size: size, contentType: contentType, fingerprint: fingerprint)
	}
	func completeUpload(draftId: String, uploadId: String) async throws -> String { try await base.completeUpload(draftId: draftId, uploadId: uploadId) }
	func abandonUpload(draftId: String, uploadId: String) async throws { try await base.abandonUpload(draftId: draftId, uploadId: uploadId) }
	func removeDraftAttachment(draftId: String, attachmentId: String) async throws { try await base.removeDraftAttachment(draftId: draftId, attachmentId: attachmentId) }
	func bulk(action: String, messageIds: [String], folderId: String?) async throws { try await base.bulk(action: action, messageIds: messageIds, folderId: folderId) }
	func star(messageId: String, starred: Bool) async throws { try await base.star(messageId: messageId, starred: starred) }
	func snooze(messageId: String, until: Date?) async throws { try await base.snooze(messageId: messageId, until: until) }
}

/// A PartTransfer that can pre-enqueue a `.finished` event before `coordinator.run()` reads it,
/// modelling iOS delivering a completed background task event on cold wake before `resume()`.
private actor PreloadedTransfer: PartTransfer {
	nonisolated let events: AsyncStream<PartEvent>
	private let continuation: AsyncStream<PartEvent>.Continuation
	private(set) var started: [PartRef] = []
	private var active: Set<PartRef> = []

	init() {
		(events, continuation) = AsyncStream.makeStream(of: PartEvent.self)
	}

	func preload(_ event: PartEvent) {
		continuation.yield(event)
	}

	func start(_ request: URLRequest, file: URL, ref: PartRef) async {
		started.append(ref)
		active.insert(ref)
	}

	func running() async -> Set<PartRef> { active }

	func cancel(where matches: @Sendable (PartRef) -> Bool) async {
		for ref in active where matches(ref) {
			active.remove(ref)
			continuation.yield(.finished(ref, status: nil, error: URLError(.cancelled)))
		}
	}

	nonisolated func mark(_ id: UUID) {
		continuation.yield(.marker(id))
	}
}

private func makePartRequest(_ draftId: String, _ uploadId: String, _ part: Int) throws -> URLRequest {
	var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draftId)/uploads/\(uploadId)?part=\(part)")!)
	request.httpMethod = "PUT"
	return request
}

private func makeTempDir() throws -> URL {
	let dir = FileManager.default.temporaryDirectory.appending(path: "council-repro-\(UUID().uuidString)")
	try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
	return dir
}

private func writeFile(_ dir: URL, _ name: String, size: Int) throws -> URL {
	let url = dir.appending(path: name)
	try Data(repeating: 0x41, count: size).write(to: url)
	return url
}

private func waitUntil(_ what: String, _ condition: @Sendable () async throws -> Bool) async throws {
	for _ in 0..<200 {
		if try await condition() { return }
		try await Task.sleep(for: .milliseconds(5))
	}
	Issue.record("timed out waiting for: \(what)")
}

/// Council review round 1: what Gemini found in the upload coordinator.
@Suite struct CouncilCoordinatorTests {
	/// F1: `pause(messageId:)` called while `startUpload` is in flight must not allow `drive`/`fill`
	/// to start upload parts (or start subsequent attachments) for the paused or now-draft message.
	@Test func aMessagePausedDuringItsStartStartsNoParts() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		let api = HookedAPI(server)
		let store = try MailStore.inMemory()
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: api, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		let f1 = try writeFile(dir, "a.bin", size: 25)
		let f2 = try writeFile(dir, "b.bin", size: 25)
		let msg = outgoing("m1", attachments: [
			OutgoingAttachment(id: "a1", filename: "a.bin", type: "application/octet-stream", file: f1, size: 25, large: true),
			OutgoingAttachment(id: "a2", filename: "b.bin", type: "application/octet-stream", file: f2, size: 25, large: true),
		], serverDraftId: "d1")
		try store.saveOutgoing(msg)

		// While startUpload for a1 is in flight, user opens m1 in composer (pause) and saves it as a draft.
		await api.onStartUpload { _, _ in
			await coordinator.pause(messageId: "m1")
			_ = try? store.updateOutgoing(id: "m1") { $0.state = .draft }
		}

		_ = try await coordinator.advance(messageId: "m1")

		let started = await transfer.started
		let startCalls = await server.composeCalls.filter { $0.hasPrefix("start-upload") }
		#expect(started.isEmpty, "paused/draft message started upload parts anyway: \(started)")
		#expect(startCalls.count == 1, "paused/draft message started a second file's upload: \(startCalls)")
	}

	/// F2a: When a part gets 404 (draft deleted on another device) or a 4xx refusal (e.g. 413),
	/// `decide()` cancels all parts and sets `verdicts[id]` in memory without updating the store
	/// or waking `SyncEngine`. The message remains `.queued` with 0 running tasks, silently stalled in the UI.
	@Test func aPartFindingTheDraftGoneFailsTheMessageAtOnce() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		let store = try MailStore.inMemory()
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		let engine = SyncEngine(api: server, store: store, uploads: coordinator)
		await engine.sendWhenUploadsFinish()
		let runner = Task { await coordinator.run() }
		defer { runner.cancel() }

		let f1 = try writeFile(dir, "video.bin", size: 25)
		try store.saveOutgoing(outgoing("m1", attachments: [
			OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: f1, size: 25, large: true)
		], serverDraftId: "d1"))

		_ = try await coordinator.advance(messageId: "m1")
		let ref1 = PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 1)
		let ref2 = PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 2)
		#expect(await transfer.running() == [ref1, ref2])

		// Draft deleted on the web while parts are uploading.
		try await server.deleteDraft(id: "d1")
		await transfer.complete(ref1, status: 404)
		await coordinator.eventsHandled()
		try await Task.sleep(for: .milliseconds(100))

		let runningAfter = await transfer.running()
		let storedState = try store.outgoing(id: "m1")?.state
		#expect(runningAfter.isEmpty)
		// Spec anti-goal: "An upload that silently never finishes, with nothing in the UI saying so."
		#expect(storedState != .queued, "message is stuck .queued with 0 running parts and no UI failure: \(String(describing: storedState))")
	}

	/// F2b: A stale refusal verdict left in `verdicts[m1]` fails the message on the next send even
	/// after the user opened the message in the composer and removed the offending large file.
	@Test func aRefusalOfARemovedFileDoesNotFailTheEditedMessage() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		let store = try MailStore.inMemory()
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		let engine = SyncEngine(api: server, store: store, uploads: coordinator)
		let runner = Task { await coordinator.run() }
		defer { runner.cancel() }

		let f1 = try writeFile(dir, "bad.bin", size: 15)
		let f2 = try writeFile(dir, "good.bin", size: 15)
		let att1 = OutgoingAttachment(id: "a1", filename: "bad.bin", type: "application/octet-stream", file: f1, size: 15, large: true)
		let att2 = OutgoingAttachment(id: "a2", filename: "good.bin", type: "application/octet-stream", file: f2, size: 15, large: true)
		try store.saveOutgoing(outgoing("m1", attachments: [att1, att2], serverDraftId: "d1"))

		_ = try await coordinator.advance(messageId: "m1")
		// Part 1 of bad.bin gets refused (413) -> decide("m1", .failed("413")) stores in-memory verdict; store stays .queued.
		await transfer.complete(PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 1), status: 413)
		await coordinator.eventsHandled()

		// User opens m1 in composer, removes bad.bin (leaving good.bin), and taps Send (reconcileUploads + save + syncNow).
		#expect(await engine.holdOutgoing(id: "m1") == true)
		let previous = try #require(try store.outgoing(id: "m1"))
		var edited = previous
		edited.attachments = [att2]
		edited.state = .queued // ComposeModel.store(.queued)
		let reconciled = await engine.reconcileUploads(previous: previous, current: edited)
		_ = try store.updateOutgoing(id: "m1") { $0 = reconciled }
		await engine.releaseOutgoing(id: "m1")

		// Next send pass should upload good.bin instead of failing with bad.bin's stale 413 verdict.
		await engine.sendOutgoingNow()
		let afterState = try store.outgoing(id: "m1")?.state
		#expect(afterState == .queued, "edited message failed with stale verdict from removed file: \(String(describing: afterState))")
	}

	/// F3: On a background wake, `sendAfterUploadEvents()` calls `uploads.resume()` BEFORE
	/// `uploads.eventsHandled()`. When the finished event for part 1 is still buffered in `transfer.events`
	/// (and the task is no longer in `running()`), `resume()` re-starts part 1 AND causes `finished()`
	/// to see `again == true`, silently dropping a 500/404/413 failure or leaking a duplicate upload on 200.
	@Test func aWakeHandlesTheDeliveredEventsBeforeItStartsParts() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		guard case let .upload(uploadId, _, _, _) = try await server.startUpload(
			draftId: "d1", name: "video.bin", size: 10, contentType: "application/octet-stream", fingerprint: "ios:m1:a1"
		) else { Issue.record("no upload"); return }

		let store = try MailStore.inMemory()
		let f1 = try writeFile(dir, "video.bin", size: 10)
		var msg = outgoing("m1", attachments: [
			OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: f1, size: 10, large: true)
		], serverDraftId: "d1")
		msg.uploads["a1"] = UploadState(serverUploadId: uploadId, partSize: 10, parts: 1, uploaded: [])
		msg.attempts = 4 // One more 500 should fail the message at maxAttempts = 5.
		try store.saveOutgoing(msg)

		// Cold wake: part 1 already finished with 500 (so it is NOT in transfer.running()),
		// and its `.finished` event is buffered in `transfer.events` before coordinator.run() starts.
		let transfer = PreloadedTransfer()
		let ref1 = PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 1)
		await transfer.preload(.finished(ref1, status: 500, error: nil))

		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		let engine = SyncEngine(api: server, store: store, uploads: coordinator)
		// Start run() concurrently (just like AppModel's Task { await current.run() } + relay),
		// and call sendAfterUploadEvents() immediately.
		let runner = Task { await coordinator.run() }
		defer { runner.cancel() }

		await engine.sendAfterUploadEvents()

		let stored = try #require(try store.outgoing(id: "m1"))
		let started = await transfer.started
		#expect(stored.state == .failed(reason: SyncEngine.uploadFailedReason),
		        "5th-attempt 500 was swallowed by duplicate restart! state=\(stored.state), attempts=\(stored.attempts), started=\(started)")
		#expect(started.isEmpty, "duplicate upload was started before handling finished event: \(started)")
	}

	/// F2c: A verdict raised during pass 1 of `sendAfterUploadEvents()` does not increment
	/// `readyCount`, so `sendAfterUploadEvents()` returns without running a second pass to apply it;
	/// the message stays `.queued` and the in-memory verdict is lost when iOS suspends/terminates the app.
	@Test func aRefusalDuringTheWakeIsStoredBeforeTheWakeEnds() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		let store = try MailStore.inMemory()
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		let engine = SyncEngine(api: server, store: store, uploads: coordinator)
		let runner = Task { await coordinator.run() }
		defer { runner.cancel() }

		let f1 = try writeFile(dir, "video.bin", size: 25)
		try store.saveOutgoing(outgoing("m1", attachments: [
			OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: f1, size: 25, large: true)
		], serverDraftId: "d1"))

		_ = try await coordinator.advance(messageId: "m1")
		let ref1 = PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 1)
		// During pass 1's `sendOutgoingNow()` -> `advance("m1")` -> `fill` -> `transfer.running()`
		// (the 2nd running() call, after `resume()`'s call), part 1 finishes with 413 (refusal).
		// `decide` stores the verdict without incrementing `readyCount`, so `sendAfterUploadEvents()`
		// exits after pass 1 with the verdict unapplied.
		actor Counter { var n = 0; func next() -> Int { n += 1; return n } }
		let counter = Counter()
		await transfer.complete(ref1, status: 413, duringRunningOnce: { await counter.next() == 2 })

		await engine.sendAfterUploadEvents()

		let storedState = try store.outgoing(id: "m1")?.state
		#expect(storedState != .queued, "wake ended with verdict unapplied and message still .queued: \(String(describing: storedState))")
	}

	/// F4: After a swipe-away/relaunch when `serverUploadId` was already stored in SQLite,
	/// `resume()`/`advance()` must query `startUpload` to learn parts already received by the server
	/// instead of re-uploading them from scratch.
	@Test func aRelaunchAsksTheServerWhichPartsItHas() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		let store = try MailStore.inMemory()
		let f1 = try writeFile(dir, "video.bin", size: 30)

		// First app run: starts upload (persists serverUploadId, partSize, parts, uploaded: []) and starts parts 1 & 2.
		let transfer1 = FakePartTransfer(server: server)
		let coord1 = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer1,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		try store.saveOutgoing(outgoing("m1", attachments: [
			OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: f1, size: 30, large: true)
		], serverDraftId: "d1"))
		_ = try await coord1.advance(messageId: "m1")

		// Parts 1 & 2 reach the server, then user swipes the app away before the app records their answers.
		await transfer1.dropAnswer(PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 1))
		await transfer1.dropAnswer(PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 2))

		// Second app run (fresh coordinator + fresh transfer, same persisted MailStore):
		let transfer2 = FakePartTransfer(server: server)
		let coord2 = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer2,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		await coord2.resume()

		let startedOnRelaunch = await transfer2.started
		#expect(startedOnRelaunch == [PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 3)],
		        "relaunch re-uploaded already-finished parts instead of checking server uploaded[]: \(startedOnRelaunch)")
	}

	/// F7: In `fill(including: m1)`, a local file-read error on a *different* queued message `m2`
	/// must not be thrown out of `advance(messageId: m1)` and count against/fail healthy `m1`.
	@Test func anotherMessagesMissingFileIsNotBlamedOnThisOne() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		await server.addDraft(id: "d2")
		let store = try MailStore.inMemory()
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		let engine = SyncEngine(api: server, store: store, uploads: coordinator)

		let f1 = try writeFile(dir, "healthy.bin", size: 10)
		let f2 = try writeFile(dir, "broken.bin", size: 10)
		try store.saveOutgoing(outgoing("m1", attachments: [
			OutgoingAttachment(id: "a1", filename: "healthy.bin", type: "application/octet-stream", file: f1, size: 10, large: true)
		], serverDraftId: "d1"))
		var m2 = outgoing("m2", attachments: [
			OutgoingAttachment(id: "a1", filename: "broken.bin", type: "application/octet-stream", file: f2, size: 10, large: true)
		], serverDraftId: "d2")
		guard case let .upload(u2, _, _, _) = try await server.startUpload(
			draftId: "d2", name: "broken.bin", size: 10, contentType: "application/octet-stream", fingerprint: "ios:m2:a1"
		) else { Issue.record("no upload"); return }
		m2.uploads["a1"] = UploadState(serverUploadId: u2, partSize: 10, parts: 1, uploaded: [])
		try store.saveOutgoing(m2)
		// Remove m2's local file after it already has an upload state.
		try FileManager.default.removeItem(at: f2)

		await engine.sendOutgoingNow()
		let m1After = try #require(try store.outgoing(id: "m1"))
		#expect(m1After.attempts == 0, "healthy m1 was blamed for m2's missing file: attempts=\(m1After.attempts)")
	}

	/// F8: In foreground, `freeSpace` returning `nil` (unavailable) or a 10 MB file with 540 MB free
	/// (540 MB - 500 MB reserve = 40 MB < 64 MB partSize, even though the file is only 10 MB!)
	/// fails immediately with `notEnoughSpaceReason`.
	@Test func onScreenUnknownSpaceOrASmallLastPartDoesNotFailForSpace() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(64 * 1024 * 1024)
		await server.addDraft(id: "d1")
		let store = try MailStore.inMemory()
		let transfer = FakePartTransfer(server: server)
		let coordNil = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest,
			isForeground: { true }, freeSpace: { _ in nil }
		)
		let f1 = try writeFile(dir, "ten-mb.bin", size: 10 * 1024 * 1024)
		try store.saveOutgoing(outgoing("m1", attachments: [
			OutgoingAttachment(id: "a1", filename: "ten-mb.bin", type: "application/octet-stream", file: f1, size: 10 * 1024 * 1024, large: true)
		], serverDraftId: "d1"))

		let outcomeNil = try await coordNil.advance(messageId: "m1")
		#expect(outcomeNil != .failed(reason: SyncEngine.notEnoughSpaceReason),
		        "nil freeSpace falsely failed with notEnoughSpace: \(outcomeNil)")

		// 540 MB free is plenty for ComposeModel (10 MB + 128 MB reserve = 138 MB), yet fails in foreground
		// because window() subtracts 500 MB reserve (40 MB left) and PartPlanner checks full 64 MB partSize.
		let coordTight = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: FakePartTransfer(server: server),
			partsDirectory: dir.appending(path: "parts2"), requestForPart: makePartRequest,
			isForeground: { true }, freeSpace: { _ in 540_000_000 }
		)
		let outcomeTight = try await coordTight.advance(messageId: "m1")
		#expect(outcomeTight != .failed(reason: SyncEngine.notEnoughSpaceReason),
		        "10 MB file with 540 MB free falsely failed with notEnoughSpace: \(outcomeTight)")
	}
}
