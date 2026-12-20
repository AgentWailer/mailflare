import Foundation
import Testing
@testable import MailflareKit

private func r3PartRequest(_ draftId: String, _ uploadId: String, _ part: Int) throws -> URLRequest {
	var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draftId)/uploads/\(uploadId)?part=\(part)")!)
	request.httpMethod = "PUT"
	return request
}

private func r3TempDir() throws -> URL {
	let dir = FileManager.default.temporaryDirectory.appending(path: "council-r3-\(UUID().uuidString)")
	try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
	return dir
}

private func r3WriteFile(_ dir: URL, _ name: String, size: Int) throws -> URL {
	let url = dir.appending(path: name)
	try Data(repeating: 0x42, count: size).write(to: url)
	return url
}

/// Council review round 3: the repros of Gemini (`f…`) and Claude Fable (`r3…`), by item of the findings.
private func partRequest(_ draftId: String, _ uploadId: String, _ part: Int) throws -> URLRequest {
	var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draftId)/uploads/\(uploadId)?part=\(part)")!)
	request.httpMethod = "PUT"
	return request
}

private func tempDir() throws -> URL {
	let dir = FileManager.default.temporaryDirectory.appending(path: "fable-r3-\(UUID().uuidString)")
	try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
	return dir
}

private func file(_ dir: URL, _ name: String, size: Int) throws -> URL {
	let url = dir.appending(path: name)
	try Data(repeating: 0x42, count: size).write(to: url)
	return url
}

private func eventually(_ what: String, _ condition: @Sendable () async throws -> Bool) async throws {
	for _ in 0..<400 {
		if try await condition() { return }
		try await Task.sleep(for: .milliseconds(5))
	}
	Issue.record("never happened: \(what)")
}

@Suite struct CouncilRound3Tests {
	/// Item 1 (Gemini F1): `LargeUploadCoordinator.advance(messageId:)` does not schedule
	/// `retryLater` when `completeUpload` or `startUpload` fails with a transient 5xx or 429.
	///
	/// Repro (a): User taps "Try again" (or Send / releaseOutgoing) on a message whose parts are
	/// already uploaded, and `completeUpload` gets one transient 500. Because `advance()` throws
	/// directly to `SyncEngine.sendOutgoing()` instead of calling `retryLater`, the message sits at
	/// `.queued` ("Uploading ... 100 %") with 0 running tasks and no scheduled retry.
	///
	/// Repro (b): User taps Send on a new large-file message, `createDraft` succeeds, and
	/// `startUpload` gets one transient 500. The message sits at `.queued` ("Uploading ... 0 %")
	/// with 0 running tasks and no scheduled retry.
	@Test func f1_aTransientServerErrorDuringAnOutboxPassIsTriedAgain() async throws {
		// (a) completeUpload 500 during advance() (e.g. after "Try again" in OutboxView)
		do {
			let dir = try r3TempDir()
			let server = FakeServer()
			await server.setPartSize(10)
			let store = try MailStore.inMemory()
			let transfer = FakePartTransfer(server: server)
			let coordinator = LargeUploadCoordinator(
				accountId: "acc", api: server, store: store, transfer: transfer,
				partsDirectory: dir.appending(path: "parts"), requestForPart: r3PartRequest,
				retryDelay: .milliseconds(10)
			)
			let engine = SyncEngine(api: server, store: store, uploads: coordinator)
			await engine.sendWhenUploadsFinish()
			let runner = Task { await coordinator.run() }
			defer { runner.cancel() }

			let id = "00000000-0000-0000-0000-000000000301"
			let file = try r3WriteFile(dir, "video.bin", size: 10)
			try store.saveOutgoing(outgoing(id, attachments: [
				OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: file, size: 10, large: true)
			]))
			await engine.sendOutgoingNow()
			// Put all parts on the server while completeUpload fails persistently so the message enters .failed.
			await server.failCalls("completeUpload", Array(repeating: .server(status: 500, message: "down"), count: 10))
			await transfer.complete(PartRef(accountId: "acc", messageId: id, attachmentId: "a1", part: 1), status: 200)
			await coordinator.eventsHandled()
			try await Task.sleep(for: .milliseconds(120))
			#expect(try store.outgoing(id: id)?.state == .failed(reason: SyncEngine.uploadFailedReason))

			// User taps "Try again" in OutboxView -> retryOutgoing + syncNow().
			// Only ONE transient 500 hits completeUpload during advance(); the second call would succeed.
			await server.failCalls("completeUpload", [.server(status: 500, message: "transient")])
			#expect(try store.retryOutgoing(id: id) == true)
			await engine.syncNow()

			// Wait well past retryDelay (10 ms) for any scheduled retry.
			try await Task.sleep(for: .milliseconds(100))
			await coordinator.eventsHandled()

			let sent = await server.sent
			let row = try store.outgoing(id: id)
			#expect(!sent.isEmpty,
			        "completeUpload 500 during advance() stranded message at 100%: state=\(String(describing: row?.state)), attempts=\(row?.attempts ?? -1)")
		}

		// (b) startUpload 500 during advance() (e.g. initial Send)
		do {
			let dir = try r3TempDir()
			let server = FakeServer()
			await server.setPartSize(10)
			let store = try MailStore.inMemory()
			let transfer = FakePartTransfer(server: server)
			let coordinator = LargeUploadCoordinator(
				accountId: "acc", api: server, store: store, transfer: transfer,
				partsDirectory: dir.appending(path: "parts"), requestForPart: r3PartRequest,
				retryDelay: .milliseconds(10)
			)
			let engine = SyncEngine(api: server, store: store, uploads: coordinator)
			await engine.sendWhenUploadsFinish()
			let runner = Task { await coordinator.run() }
			defer { runner.cancel() }

			let id = "00000000-0000-0000-0000-000000000302"
			let file = try r3WriteFile(dir, "video.bin", size: 10)
			try store.saveOutgoing(outgoing(id, attachments: [
				OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: file, size: 10, large: true)
			]))
			await server.failCalls("startUpload", [.server(status: 500, message: "transient")])
			await engine.syncNow()

			try await Task.sleep(for: .milliseconds(100))
			await coordinator.eventsHandled()

			let running = await transfer.running()
			let row = try store.outgoing(id: id)
			#expect(!running.isEmpty,
			        "startUpload 500 during advance() stranded message at 0%: state=\(String(describing: row?.state)), attempts=\(row?.attempts ?? -1)")
		}
	}

	/// Item 2 (Gemini F2): `OutboxView` Delete and `ComposeModel.discard()` only call
	/// `engine.discardOutgoing(id:)` without triggering `sendOutgoingNow()` or `syncNow()`.
	/// Because `discardOutgoing` only writes `draft_file_removals` and sets `hasLocalChanges = true`
	/// (which only loops an already-running sync), while online and idle the discarded phone file
	/// remains on the web draft indefinitely until an unrelated sync occurs.
	@Test func f2_discardingWhileIdleTakesTheFileOffTheWebDraftAtOnce() async throws {
		let dir = try r3TempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		let webDraftId = "msg_web_draft"
		await server.addDraft(id: webDraftId)
		let store = try MailStore.inMemory()
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: r3PartRequest
		)
		let engine = SyncEngine(api: server, store: store, uploads: coordinator)
		let runner = Task { await coordinator.run() }
		defer { runner.cancel() }

		let id = "00000000-0000-0000-0000-000000000303"
		let file = try r3WriteFile(dir, "secret.bin", size: 10)
		try store.saveOutgoing(outgoing(id, subject: "WebDraft", attachments: [
			OutgoingAttachment(id: "a1", filename: "secret.bin", type: "application/octet-stream", file: file, size: 10, large: true)
		], serverDraftId: webDraftId))
		await server.refuseSend(subject: "WebDraft", with: .server(status: 503, message: nil))
		await engine.sendOutgoingNow()
		await transfer.complete(PartRef(accountId: "acc", messageId: id, attachmentId: "a1", part: 1), status: 200)
		await coordinator.eventsHandled()
		#expect(await server.draftFiles[webDraftId]?.map(\.filename) == ["secret.bin"])

		// Exact call made by OutboxView.swift:28 and ComposeModel.swift:602:
		await engine.discardOutgoing(id: id)
		try await Task.sleep(for: .milliseconds(100))

		let remaining = await server.draftFiles[webDraftId]?.map(\.filename) ?? []
		let pending = try store.pendingDraftFileRemovals()
		#expect(remaining.isEmpty,
		        "discardOutgoing() left file on web draft while online & idle (pending=\(pending)): \(remaining)")
	}

	/// Item 3 (Gemini F4): In `LargeUploadCoordinator.step()`, `checkedUploads.insert` runs before
	/// `switch answer` settles a mismatched upload id (when the old upload expired or completed).
	/// If `settle()` fails transiently (e.g. offline on GET /api/drafts/{id}), `checkedUploads`
	/// already records the dead upload id as checked, so the next `resume()` skips re-checking
	/// and uploads parts to the dead upload id instead of settling first.
	@Test func f3_aTransientSettleFailureKeepsTheRelaunchCheckDue() async throws {
		let dir = try r3TempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		let store = try MailStore.inMemory()
		let file = try r3WriteFile(dir, "video.bin", size: 20)
		let att = OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: file, size: 20, large: true)
		try store.saveOutgoing(outgoing("m1", attachments: [att], serverDraftId: "d1"))

		// Old upload "dead_upload" is no longer on the server (e.g. abandoned after 10 min idle).
		try store.updateOutgoing(id: "m1") {
			$0.uploads["a1"] = UploadState(serverUploadId: "dead_upload", partSize: 10, parts: 2, uploaded: [])
		}

		// Relaunch: startUpload creates a new upload (id != "dead_upload"), coordinator abandons it
		// and calls settle() -> api.draft(id: "d1"), which fails transiently with offline!
		await server.failCalls("draft", [.offline])
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: r3PartRequest
		)
		await coordinator.resume()

		// Back online: next resume() should settle the dead upload instead of starting parts for "dead_upload".
		await coordinator.resume()
		let started = await transfer.started
		let state = try store.outgoing(id: "m1")?.uploads["a1"]
		#expect(state?.serverUploadId != "dead_upload",
		        "dead_upload was poisoned into checkedUploads after transient settle() failure; started parts for dead upload: \(started)")
	}

	/// Item 1 (Fable F2). A complete that fails inside an outbox pass (`advance`, not a part's end)
	/// counts an attempt in the engine and schedules nothing: the message stays "uploading" at 100 %
	/// with no part on its way until some other sync happens to come.
	/// The way in is the outbox's own "Try again" after `upload failed`.
	@Test func r3ACompleteFailingInsideAnOutboxPassIsTriedAgainByItself() async throws {
		let dir = try tempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		let store = try MailStore.inMemory()
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: partRequest, retryDelay: .milliseconds(10))
		let engine = SyncEngine(api: server, store: store, uploads: coordinator)
		await engine.sendWhenUploadsFinish()
		let runner = Task { await coordinator.run() }
		defer { runner.cancel() }

		let id = "00000000-0000-0000-0000-0000000000a1"
		let f = try file(dir, "video.bin", size: 10)
		try store.saveOutgoing(outgoing(id, attachments: [
			OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: f, size: 10, large: true)
		]))
		await engine.sendOutgoingNow()

		// The server is unwell for a while: the complete fails until the message says "upload failed".
		await server.failCalls("completeUpload", Array(repeating: .server(status: 503, message: nil), count: 5))
		await transfer.complete(PartRef(accountId: "acc", messageId: id, attachmentId: "a1", part: 1), status: 200)
		try await eventually("the message fails after its attempts") { try store.outgoing(id: id)?.state == .failed(reason: SyncEngine.uploadFailedReason) }

		// The user taps "Try again" (OutboxView.retry): queued again, and a sync. The server fails once more.
		#expect(try store.retryOutgoing(id: id))
		await server.failCalls("completeUpload", [.server(status: 503, message: nil)])
		await engine.sendOutgoingNow()

		// Far longer than the retry delay of 10 ms.
		try await Task.sleep(for: .milliseconds(400))
		let row = try store.outgoing(id: id)
		let sent = await server.sent
		let running = await transfer.running()
		let progress = await coordinator.progress(messageId: id)
		#expect(!sent.isEmpty || row?.state != .queued,
		        "stranded: state=\(String(describing: row?.state)) attempts=\(row?.attempts ?? -1) progress=\(progress) running=\(running.count) sent=\(sent.count)")

		// Only latency: the next pass, whenever one comes, sends it.
		await engine.sendOutgoingNow()
		#expect(await server.sent.count == 1, "the next pass sends it")
	}

	/// The same for a start: a start the server fails inside an outbox pass waits for another sync too.
	@Test func r3AStartFailingInsideAnOutboxPassIsTriedAgainByItself() async throws {
		let dir = try tempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		let store = try MailStore.inMemory()
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: partRequest, retryDelay: .milliseconds(10))
		let engine = SyncEngine(api: server, store: store, uploads: coordinator)
		await engine.sendWhenUploadsFinish()
		let runner = Task { await coordinator.run() }
		defer { runner.cancel() }

		let id = "00000000-0000-0000-0000-0000000000a2"
		let f = try file(dir, "video.bin", size: 10)
		try store.saveOutgoing(outgoing(id, attachments: [
			OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: f, size: 10, large: true)
		]))
		await server.failCalls("startUpload", [.server(status: 503, message: nil)])
		await engine.sendOutgoingNow()
		try await Task.sleep(for: .milliseconds(400))
		let started = await transfer.started
		let attempts = try store.outgoing(id: id)?.attempts ?? -1
		#expect(!started.isEmpty, "no part was ever started: attempts=\(attempts)")
	}
}
