import Foundation
import Testing
@testable import MailflareKit

private func makePartRequest(_ draftId: String, _ uploadId: String, _ part: Int) throws -> URLRequest {
	var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draftId)/uploads/\(uploadId)?part=\(part)")!)
	request.httpMethod = "PUT"
	return request
}

private func makeTempDir() throws -> URL {
	let dir = FileManager.default.temporaryDirectory.appending(path: "council-r2-\(UUID().uuidString)")
	try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
	return dir
}

private func writeFile(_ dir: URL, _ name: String, size: Int) throws -> URL {
	let url = dir.appending(path: name)
	try Data(repeating: 0x42, count: size).write(to: url)
	return url
}

private func partFiles(under dir: URL) -> [String] {
	guard let enumerator = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: nil) else { return [] }
	var found: [String] = []
	for case let url as URL in enumerator where url.lastPathComponent.contains(".part-") {
		found.append(url.lastPathComponent)
	}
	return found.sorted()
}

/// Transfer wrapper that can inject a late `.finished` event even after the task was cancelled,
/// modelling URLSession delivering an HTTP response that arrived on the wire just before cancel().
private actor LateEventTransfer: PartTransfer {
	nonisolated let events: AsyncStream<PartEvent>
	private let continuation: AsyncStream<PartEvent>.Continuation
	private let server: FakeServer
	private var requests: [PartRef: URLRequest] = [:]
	private(set) var started: [PartRef] = []

	init(server: FakeServer) {
		self.server = server
		(events, continuation) = AsyncStream.makeStream(of: PartEvent.self)
	}

	func start(_ request: URLRequest, file: URL, ref: PartRef) async {
		requests[ref] = request
		started.append(ref)
	}

	func running() async -> Set<PartRef> { Set(requests.keys) }

	func cancel(where matches: @Sendable (PartRef) -> Bool) async {
		for ref in requests.keys where matches(ref) {
			requests[ref] = nil
			continuation.yield(.finished(ref, status: nil, error: URLError(.cancelled)))
		}
	}

	func deliverLate(_ event: PartEvent) {
		continuation.yield(event)
	}

	nonisolated func mark(_ id: UUID) {
		continuation.yield(.marker(id))
	}
}

/// Council review round 2: the repros of Gemini (`f…`) and one of Sol's, by item of the findings.
@Suite struct CouncilRound2Tests {
	/// Item 1 (Gemini F1). Opening a queued/uploading message in the composer (`holdOutgoing`) pauses it in
	/// `LargeUploadCoordinator.paused` and cancels its parts. Closing it unchanged (`releaseOutgoing`)
	/// never unpauses it or restarts its upload — even `coordinator.resume()` skips it because it
	/// stays in `paused`. The outbox shows "Uploading … X %" forever with 0 tasks running.
	@Test func f1_closingAnUnchangedComposerLetsTheUploadGoOn() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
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

		let f1 = try writeFile(dir, "video.bin", size: 30)
		try store.saveOutgoing(outgoing("00000000-0000-0000-0000-000000000011", attachments: [
			OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: f1, size: 30, large: true)
		]))
		let id = "00000000-0000-0000-0000-000000000011"

		await engine.sendOutgoingNow()
		#expect(await transfer.running().count == 2, "parts 1 and 2 are uploading")

		// User taps the uploading row in OutboxView to inspect it, then taps Cancel (unchanged):
		// ComposeModel.load() calls holdOutgoing(id), ComposeView.close() calls model.close() -> releaseOutgoing(id).
		#expect(await engine.holdOutgoing(id: id) == true)
		await coordinator.eventsHandled()
		#expect(await transfer.running().isEmpty, "paused while open")

		await engine.releaseOutgoing(id: id)
		// Even giving any background task and even an explicit coordinator.resume() a chance:
		try await Task.sleep(for: .milliseconds(50))
		await coordinator.resume()
		await coordinator.eventsHandled()

		let runningAfterClose = await transfer.running()
		#expect(!runningAfterClose.isEmpty,
		        "after closing unchanged composer, upload is permanently stuck in paused with 0 running parts")
	}

	/// Item 5 (Gemini F2a). After a swipe-away/relaunch, discarding a message whose foreground parts were written
	/// to `partsDirectory/<msg>/<att>/` leaves all those `.part-n` files on disk forever.
	/// F2b: Finishing a message whose early parts reached the server before relaunch (so Item K skips
	/// re-uploading them) also leaves those `.part-n` files on disk forever.
	@Test func f2_discardOrFinishAfterRelaunchLeavesNoPartFiles() async throws {
		// Case A: Discard after swipe-away
		do {
			let dir = try makeTempDir()
			let partsDir = dir.appending(path: "parts")
			let server = FakeServer()
			await server.setPartSize(10)
			let store = try MailStore.inMemory()
			let transfer1 = FakePartTransfer(server: server)
			let coord1 = LargeUploadCoordinator(
				accountId: "acc", api: server, store: store, transfer: transfer1,
				partsDirectory: partsDir, requestForPart: makePartRequest,
				isForeground: { true }, freeSpace: { _ in 2_000_000_000 }
			)
			let engine1 = SyncEngine(api: server, store: store, uploads: coord1)
			let id = "00000000-0000-0000-0000-000000000021"
			let f1 = try writeFile(dir, "clip.mov", size: 30)
			try store.saveOutgoing(outgoing(id, attachments: [
				OutgoingAttachment(id: "a1", filename: "clip.mov", type: "video/quicktime", file: f1, size: 30, large: true)
			]))
			await engine1.sendOutgoingNow()
			#expect(partFiles(under: partsDir).count == 3, "3 part files written on screen")

			// User swipes the app away: fresh transfer2 has no tasks, fresh coord2 + engine2.
			let transfer2 = FakePartTransfer(server: server)
			let coord2 = LargeUploadCoordinator(
				accountId: "acc", api: server, store: store, transfer: transfer2,
				partsDirectory: partsDir, requestForPart: makePartRequest
			)
			let engine2 = SyncEngine(api: server, store: store, uploads: coord2)
			let runner2 = Task { await coord2.run() }
			defer { runner2.cancel() }

			await engine2.discardOutgoing(id: id)
			await coord2.eventsHandled()

			let leftoverAfterDiscard = partFiles(under: partsDir)
			#expect(leftoverAfterDiscard.isEmpty,
			        "discarded message left orphaned part files on disk forever: \(leftoverAfterDiscard)")
		}

		// Case B: Finish after relaunch where part 1 already reached the server before swipe-away
		do {
			let dir = try makeTempDir()
			let partsDir = dir.appending(path: "parts")
			let server = FakeServer()
			await server.setPartSize(10)
			let store = try MailStore.inMemory()
			let transfer1 = FakePartTransfer(server: server)
			let coord1 = LargeUploadCoordinator(
				accountId: "acc", api: server, store: store, transfer: transfer1,
				partsDirectory: partsDir, requestForPart: makePartRequest,
				isForeground: { true }, freeSpace: { _ in 2_000_000_000 }
			)
			let engine1 = SyncEngine(api: server, store: store, uploads: coord1)
			let id = "00000000-0000-0000-0000-000000000022"
			let f1 = try writeFile(dir, "clip.mov", size: 20)
			try store.saveOutgoing(outgoing(id, attachments: [
				OutgoingAttachment(id: "a1", filename: "clip.mov", type: "video/quicktime", file: f1, size: 20, large: true)
			]))
			await engine1.sendOutgoingNow()
			// Part 1 reaches server, then app is swiped away before answer is recorded.
			await transfer1.dropAnswer(PartRef(accountId: "acc", messageId: id, attachmentId: "a1", part: 1))

			// Relaunch: Item K learns server already has part 1, only uploads part 2, then sends & finishes!
			let transfer2 = FakePartTransfer(server: server)
			let coord2 = LargeUploadCoordinator(
				accountId: "acc", api: server, store: store, transfer: transfer2,
				partsDirectory: partsDir, requestForPart: makePartRequest
			)
			let engine2 = SyncEngine(api: server, store: store, uploads: coord2)
			let runner2 = Task { await coord2.run() }
			defer { runner2.cancel() }

			await engine2.sendOutgoingNow()
			await transfer2.complete(PartRef(accountId: "acc", messageId: id, attachmentId: "a1", part: 2), status: 200)
			await coord2.eventsHandled()
			await engine2.sendOutgoingNow()
			#expect(await server.sent.count == 1)
			#expect(try store.outgoing(id: id) == nil)

			let leftoverAfterSend = partFiles(under: partsDir)
			#expect(leftoverAfterSend.isEmpty,
			        "sent message left orphaned part-1 file on disk forever: \(leftoverAfterSend)")
		}
	}

	/// Item 3 (Gemini F3). A late 413 refusal (or 500) for a large file the user already removed in the composer
	/// cancels the remaining healthy file's upload and fails the edited message.
	@Test func f3_lateRefusalOfRemovedFileLeavesTheEditedMessage() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		let store = try MailStore.inMemory()
		let transfer = LateEventTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		let engine = SyncEngine(api: server, store: store, uploads: coordinator)
		await engine.sendWhenUploadsFinish()
		let runner = Task { await coordinator.run() }
		defer { runner.cancel() }

		let f1 = try writeFile(dir, "bad.bin", size: 15)
		let f2 = try writeFile(dir, "good.bin", size: 15)
		let att1 = OutgoingAttachment(id: "a1", filename: "bad.bin", type: "application/octet-stream", file: f1, size: 15, large: true)
		let att2 = OutgoingAttachment(id: "a2", filename: "good.bin", type: "application/octet-stream", file: f2, size: 15, large: true)
		try store.saveOutgoing(outgoing("m1", attachments: [att1, att2], serverDraftId: "d1"))

		await engine.sendOutgoingNow()
		// User opens m1 in composer, removes bad.bin (a1), keeps good.bin (a2), and taps Send.
		#expect(await engine.holdOutgoing(id: "m1") == true)
		let previous = try #require(try store.outgoing(id: "m1"))
		var edited = previous
		edited.attachments = [att2]
		edited.state = .queued
		let reconciled = await engine.reconcileUploads(previous: previous, current: edited)
		_ = try store.updateOutgoing(id: "m1") { $0 = reconciled }
		await engine.releaseOutgoing(id: "m1")
		await engine.sendOutgoingNow()
		await coordinator.eventsHandled()

		let runningBefore = await transfer.running()
		#expect(runningBefore.contains(PartRef(accountId: "acc", messageId: "m1", attachmentId: "a2", part: 1)))

		// Late 413 response for the already-removed file a1 arrives from URLSession.
		await transfer.deliverLate(.finished(PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 1), status: 413, error: nil))
		await coordinator.eventsHandled()

		let state = try store.outgoing(id: "m1")?.state
		let runningAfter = await transfer.running()
		#expect(state == .queued, "late 413 of removed file a1 failed the edited message: \(String(describing: state))")
		#expect(!runningAfter.isEmpty, "late 413 of removed file a1 cancelled good.bin's uploads")
	}

	/// Item 6 (Gemini F4). `checkedUploads.insert` runs BEFORE `api.startUpload`. If the relaunch check fails
	/// transiently (e.g. app relaunched while offline), the next `resume()` once online skips
	/// querying the server and re-uploads parts the server already holds.
	@Test func f4_aTransientFailureOfTheRelaunchCheckAsksTheServerAgain() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		let store = try MailStore.inMemory()
		let f1 = try writeFile(dir, "video.bin", size: 30)

		// First run: starts upload and parts 1 & 2 reach the server, then app is swiped away.
		let transfer1 = FakePartTransfer(server: server)
		let coord1 = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer1,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		try store.saveOutgoing(outgoing("m1", attachments: [
			OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: f1, size: 30, large: true)
		], serverDraftId: "d1"))
		_ = try await coord1.advance(messageId: "m1")
		await transfer1.dropAnswer(PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 1))
		await transfer1.dropAnswer(PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 2))

		// Second run: relaunches while offline (first startUpload fails with APIError.offline).
		await server.failCalls("startUpload", [.offline])
		let transfer2 = FakePartTransfer(server: server)
		let coord2 = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer2,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest
		)
		await coord2.resume() // fails offline
		// Phone comes back online; resume() runs again.
		await coord2.resume()

		let started = await transfer2.started
		#expect(started == [PartRef(accountId: "acc", messageId: "m1", attachmentId: "a1", part: 3)],
		        "offline relaunch poisoned checkedUploads and re-uploaded finished parts: \(started)")
	}

	/// Item 4 (Gemini F5). A failing final `completeUpload` still strands the message at 100% with 0 running tasks:
	/// (a) In foreground / non-wake: a single transient 500 on `completeUpload` leaves it queued with nothing driving it.
	/// (b) In a background wake (`sendAfterUploadEvents`): repeated 429 (`rateLimited`) exhausts wakeSendPasses with attempts < 5 and 0 running tasks.
	@Test func f5_aFailingFinalCompleteDoesNotStrandTheUpload() async throws {
		// (a) Foreground: single transient 500 on final completeUpload
		do {
			let dir = try makeTempDir()
			let server = FakeServer()
			await server.setPartSize(10)
			let store = try MailStore.inMemory()
			let transfer = FakePartTransfer(server: server)
			let coordinator = LargeUploadCoordinator(
				accountId: "acc", api: server, store: store, transfer: transfer,
				partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest, retryDelay: .milliseconds(10)
			)
			let engine = SyncEngine(api: server, store: store, uploads: coordinator)
			await engine.sendWhenUploadsFinish()
			let runner = Task { await coordinator.run() }
			defer { runner.cancel() }

			let id = "00000000-0000-0000-0000-000000000051"
			let f1 = try writeFile(dir, "video.bin", size: 10)
			try store.saveOutgoing(outgoing(id, attachments: [
				OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: f1, size: 10, large: true)
			]))
			await engine.sendOutgoingNow()
			// Only ONE transient 500 on completeUpload; the second call would succeed!
			await server.failCalls("completeUpload", [.server(status: 500, message: "transient")])
			await transfer.complete(PartRef(accountId: "acc", messageId: id, attachmentId: "a1", part: 1), status: 200)
			await coordinator.eventsHandled()
			try await Task.sleep(for: .milliseconds(100))

			// Message is now at 100%, queued, 0 running tasks, not sent, and nothing will retry it.
			let sent = await server.sent
			let row = try store.outgoing(id: id)
			let running = await transfer.running()
			let progress = await coordinator.progress(messageId: id)
			#expect(!sent.isEmpty || !running.isEmpty || row?.state != .queued,
			        "single transient 500 on final completeUpload stranded upload in foreground: state=\(String(describing: row?.state)), progress=\(progress), running=\(running)")
		}

		// (b) Background wake: 429 rateLimited on completeUpload leaves wake with attempts=3, state=.queued, 0 running tasks
		do {
			let dir = try makeTempDir()
			let server = FakeServer()
			await server.setPartSize(10)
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

			let id = "00000000-0000-0000-0000-000000000052"
			let f1 = try writeFile(dir, "video.bin", size: 10)
			try store.saveOutgoing(outgoing(id, attachments: [
				OutgoingAttachment(id: "a1", filename: "video.bin", type: "application/octet-stream", file: f1, size: 10, large: true)
			]))
			await engine.sendOutgoingNow()
			await server.failCalls("completeUpload", Array(repeating: .rateLimited(retryAfter: 5), count: 20))
			await transfer.complete(PartRef(accountId: "acc", messageId: id, attachmentId: "a1", part: 1), status: 200)
			await coordinator.eventsHandled()

			await engine.sendAfterUploadEvents()

			let row = try store.outgoing(id: id)
			let running = await transfer.running()
			let sent = await server.sent
			#expect(!sent.isEmpty || !running.isEmpty || row?.state != .queued,
			        "wake ended with 429-failed completeUpload still .queued and 0 running tasks: state=\(String(describing: row?.state)), attempts=\(row?.attempts ?? -1)")
		}
	}

	/// Item 7 (Sol F7): planning one message does not start parts of another before that one's server check.
	@Test func round2FillWaitsForAnotherMessagesRelaunchCheck() async throws {
		let dir = try makeTempDir()
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		await server.addDraft(id: "d2")
		let store = try MailStore.inMemory()
		let transfer = FakePartTransfer(server: server)
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: dir.appending(path: "parts"), requestForPart: makePartRequest)
		let f1 = try writeFile(dir, "a.bin", size: 10)
		let f2 = try writeFile(dir, "b.bin", size: 20)
		let a1 = OutgoingAttachment(id: "a1", filename: "a.bin", type: "application/octet-stream", file: f1, size: 10, large: true)
		let a2 = OutgoingAttachment(id: "a2", filename: "b.bin", type: "application/octet-stream", file: f2, size: 20, large: true)
		try store.saveOutgoing(outgoing("m1", attachments: [a1], serverDraftId: "d1"))
		try store.saveOutgoing(outgoing("m2", attachments: [a2], serverDraftId: "d2"))
		guard case let .upload(otherUpload, partSize, parts, _) = try await server.startUpload(
			draftId: "d2", name: a2.filename, size: a2.size, contentType: a2.type, fingerprint: "ios:m2:a2")
		else { Issue.record("expected multipart upload"); return }
		try await server.receivePart(draftId: "d2", uploadId: otherUpload, part: 1)
		try store.updateOutgoing(id: "m2") { $0.uploads["a2"] = UploadState(serverUploadId: otherUpload, partSize: partSize, parts: parts) }

		await coordinator.resume()

		let started = await transfer.started
		let knownPart = PartRef(accountId: "acc", messageId: "m2", attachmentId: "a2", part: 1)
		#expect(!started.contains(knownPart), "coordinator resent a part that the server already had: \(started)")
	}

	/// Item 5: a coordinator that starts deletes the part files of messages no longer stored.
	@Test func round2StartDeletesPartFilesOfMessagesNoLongerStored() async throws {
		let dir = try makeTempDir()
		let partsDir = dir.appending(path: "parts")
		let server = FakeServer()
		let store = try MailStore.inMemory()
		try store.saveOutgoing(outgoing("kept"))
		for id in ["kept", "gone"] {
			let folder = partsDir.appending(path: "\(id)/a1", directoryHint: .isDirectory)
			try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
			try Data([1]).write(to: folder.appending(path: "\(id).part-1"))
		}
		let coordinator = LargeUploadCoordinator(
			accountId: "acc", api: server, store: store, transfer: FakePartTransfer(server: server),
			partsDirectory: partsDir, requestForPart: makePartRequest)
		let runner = Task { await coordinator.run() }
		defer { runner.cancel() }
		await coordinator.eventsHandled()

		#expect(partFiles(under: partsDir) == ["kept.part-1"])
	}
}
