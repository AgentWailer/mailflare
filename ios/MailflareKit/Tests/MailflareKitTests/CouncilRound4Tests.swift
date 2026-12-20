import Foundation
import Testing
@testable import MailflareKit

private let bigId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
private let otherId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"

private struct R4Rig {
	let server = FakeServer()
	let store: MailStore
	let transfer: FakePartTransfer
	let coordinator: LargeUploadCoordinator
	let engine: SyncEngine
	let directory: URL
	private let runner: Task<Void, Never>

	init(retryDelay: Duration = .seconds(30)) async throws {
		await server.setPartSize(10)
		store = try MailStore.inMemory()
		transfer = FakePartTransfer(server: server)
		directory = FileManager.default.temporaryDirectory.appending(path: "r4-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		coordinator = LargeUploadCoordinator(accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: directory.appending(path: "parts"),
			requestForPart: { draftId, uploadId, part in
				var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draftId)/uploads/\(uploadId)?part=\(part)")!)
				request.httpMethod = "PUT"
				return request
			}, retryDelay: retryDelay)
		engine = SyncEngine(api: server, store: store, settings: SyncSettings(pageSize: 50), uploads: coordinator, now: { testNow })
		let coordinator = coordinator
		runner = Task { await coordinator.run() }
	}

	@discardableResult
	func queue(_ id: String, sizes: [Int]) throws -> OutgoingMessage {
		let attachments = try sizes.enumerated().map { index, size in
			let file = directory.appending(path: "\(id)-file\(index + 1).bin")
			try Data(repeating: UInt8(index), count: size).write(to: file)
			return OutgoingAttachment(id: "a\(index + 1)", filename: "file\(index + 1).bin", type: "application/octet-stream", file: file, size: size, large: true)
		}
		let message = outgoing(id, subject: "Large", attachments: attachments)
		try store.saveOutgoing(message)
		return message
	}

	func ref(_ attachmentId: String, _ part: Int) -> PartRef { PartRef(accountId: "acc", messageId: bigId, attachmentId: attachmentId, part: part) }
	func calls(_ prefix: String) async -> [String] { await server.composeCalls.filter { $0.hasPrefix(prefix) } }
}

private func eventually(_ what: String, _ condition: @Sendable () async throws -> Bool) async throws {
	for _ in 0..<600 {
		if try await condition() { return }
		try await Task.sleep(for: .milliseconds(5))
	}
	Issue.record("never happened: \(what)")
}

private actor Gate {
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

/// Council review round 4 (Claude Fable): `h_` is the repro of item 1 on the engine; the others guard round 3.
@Suite struct CouncilRound4Tests {
	// Item 1: a start that keeps failing is counted once per failure and ends at the limit.
	@Test func a_aStartThatKeepsFailingIsCountedOncePerCallAndEnds() async throws {
		let rig = try await R4Rig(retryDelay: .milliseconds(5))
		try rig.queue(bigId, sizes: [10])
		await rig.engine.sendWhenUploadsFinish()
		await rig.server.failCalls("startUpload", Array(repeating: .server(status: 503, message: nil), count: 30))
		await rig.engine.sendOutgoingNow()
		try await Task.sleep(for: .milliseconds(500))
		let calls = await rig.calls("start-upload")
		let row = try #require(try rig.store.outgoing(id: bigId))
		#expect(calls.count == SyncEngine.maxAttempts, "start calls = \(calls.count), attempts = \(row.attempts), state = \(row.state)")
		#expect(row.attempts == SyncEngine.maxAttempts)
		if case .failed = row.state {} else { Issue.record("still \(row.state)") }
		#expect(await rig.server.sent.isEmpty)
	}

	// Item 1: the retry scheduled by an outbox pass does nothing while the composer holds the message.
	@Test func b_aScheduledRetryLeavesAHeldMessageAlone() async throws {
		let rig = try await R4Rig(retryDelay: .milliseconds(40))
		try rig.queue(bigId, sizes: [10])
		await rig.server.failCalls("startUpload", [.server(status: 503, message: nil)])
		await rig.engine.sendOutgoingNow()
		#expect(await rig.calls("start-upload").count == 1)
		#expect(await rig.engine.holdOutgoing(id: bigId))
		try await Task.sleep(for: .milliseconds(250))
		#expect(await rig.calls("start-upload").count == 1, "the retry started the file of a message open in the composer")
		#expect(await rig.transfer.running().isEmpty)
		await rig.engine.releaseOutgoing(id: bigId)
		try await eventually("the part starts after the release") { await rig.transfer.running().count == 1 }
		try await Task.sleep(for: .milliseconds(150))
		#expect(await rig.transfer.started.count == 1, "a part was started twice")
		#expect(try rig.store.outgoing(id: bigId)?.attempts == 1)
	}

	// Item 1: the second file's start fails before any part is planned; the retry starts both files.
	@Test func c_aFailedStartOfTheSecondFileGoesAgainAndBothFilesUpload() async throws {
		let rig = try await R4Rig(retryDelay: .milliseconds(10))
		try rig.queue(bigId, sizes: [10, 10])
		await rig.engine.sendWhenUploadsFinish()
		await rig.server.failCalls("startUpload", [nil, .rateLimited(retryAfter: 1)])
		await rig.engine.sendOutgoingNow()
		try await eventually("both parts run") { await rig.transfer.running().count == 2 }
		#expect(try rig.store.outgoing(id: bigId)?.attempts == 1)
		await rig.transfer.complete(rig.ref("a1", 1), status: 200)
		await rig.transfer.complete(rig.ref("a2", 1), status: 200)
		try await eventually("sent") { await rig.server.sent.count == 1 }
		try await Task.sleep(for: .milliseconds(100))
		let sent = await rig.server.sent
		#expect(sent.count == 1)
		#expect(sent.first?.linked.sorted() == ["file1.bin", "file2.bin"])
	}

	// Item 2: while the removal keeps failing the reopened web draft waits; once it is made, it goes once, without the file.
	@Test func d_aDraftWaitsForItsRemovalAndThenGoesOnceWithoutTheFile() async throws {
		let rig = try await R4Rig()
		let web = "web-draft"
		await rig.server.addDraft(id: web)
		let old = try rig.queue(bigId, sizes: [10])
		try rig.store.updateOutgoing(id: old.id) { $0.serverDraftId = web }
		await rig.engine.sendOutgoingNow()
		await rig.transfer.complete(rig.ref("a1", 1), status: 200)
		await rig.coordinator.eventsHandled()
		#expect(await rig.server.draftFiles[web]?.map(\.filename) == ["file1.bin"])

		await rig.server.failCalls("removeDraftAttachment", Array(repeating: .server(status: 503, message: nil), count: 3))
		await rig.engine.discardOutgoing(id: old.id)
		try await eventually("the pass after the discard tried the removal") { await rig.calls("remove-attachment").count == 1 }
		#expect(try rig.store.pendingDraftFileRemovals().count == 1)

		try rig.store.saveOutgoing(outgoing(otherId, subject: "Reopened web draft", serverDraftId: web))
		await rig.engine.sendOutgoingNow()
		await rig.engine.sendOutgoingNow()
		#expect(await rig.server.sent.isEmpty)
		let waiting = try #require(try rig.store.outgoing(id: otherId))
		#expect(waiting.state == .queued)
		#expect(waiting.sendAttempted == false)

		await rig.engine.syncNow()
		let sent = await rig.server.sent
		#expect(sent.count == 1)
		#expect(sent.first?.linked == [])
		#expect(try rig.store.outgoing(id: otherId) == nil)
		#expect(try rig.store.pendingDraftFileRemovals().isEmpty)
	}

	// Item 2: a discard while offline keeps the deletion for the next sync, and deletes once.
	@Test func e_aDiscardWhileOfflineDeletesTheDraftWithTheNextSync() async throws {
		let rig = try await R4Rig()
		try rig.queue(bigId, sizes: [10])
		await rig.engine.sendOutgoingNow()
		let draftId = try #require(try rig.store.outgoing(id: bigId)?.serverDraftId)
		await rig.server.setFailure(.offline)
		await rig.engine.discardOutgoing(id: bigId)
		try await Task.sleep(for: .milliseconds(100))
		#expect(try rig.store.pendingDraftDeletions() == [draftId])
		await rig.server.setFailure(nil)
		await rig.engine.syncNow()
		#expect(try rig.store.pendingDraftDeletions().isEmpty)
		// The fake logs the offline attempt too: one refused offline, one made.
		#expect(await rig.calls("delete-draft") == ["delete-draft \(draftId)", "delete-draft \(draftId)"])
		#expect(await rig.server.draftCount == 0)
		#expect(await rig.transfer.running().isEmpty)
	}

	// Items 3 and 1 together: a settle that fails with a server error inside a pass is made again by
	// itself, the replaced upload starts over, and the mail goes once with one copy of the file.
	@Test func g_aFailedSettleOfAReplacedUploadHealsByItself() async throws {
		let rig = try await R4Rig(retryDelay: .milliseconds(10))
		try rig.queue(bigId, sizes: [10])
		let web = "own-draft"
		await rig.server.addDraft(id: web)
		try rig.store.updateOutgoing(id: bigId) {
			$0.serverDraftId = web
			$0.serverDraftOwned = true
			$0.uploads["a1"] = UploadState(serverUploadId: "expired", partSize: 10, parts: 1)
		}
		await rig.engine.sendWhenUploadsFinish()
		await rig.server.failCalls("draft", [.server(status: 503, message: nil)])
		await rig.engine.sendOutgoingNow()
		try await eventually("the part of the new upload runs") { await rig.transfer.running().count == 1 }
		#expect(try rig.store.outgoing(id: bigId)?.attempts == 1)
		await rig.transfer.complete(rig.ref("a1", 1), status: 200)
		try await eventually("sent") { await rig.server.sent.count == 1 }
		try await Task.sleep(for: .milliseconds(100))
		let sent = await rig.server.sent
		#expect(sent.count == 1)
		#expect(sent.first?.linked == ["file1.bin"])
		#expect(await rig.server.uploads.isEmpty, "a stray upload is left on the server")
	}

	// Item 5, the window `leave()` leaves open: the composer goes (a notification is tapped) while
	// Send or Save is still taking a removed large file off the draft. `leave()` cannot save
	// (`isSaving`), so it only closes: the hold is given back while the stored message is still the
	// original. Replayed on the engine as `ComposeModel.store` and `leave()` call it.
	@Test func h_aComposerThatGoesWhileItKeepsTheMessageDoesNotSendTheRemovedFile() async throws {
		let rig = try await R4Rig()
		try rig.queue(bigId, sizes: [10])
		await rig.engine.sendOutgoingNow()
		await rig.transfer.complete(rig.ref("a1", 1), status: 200)
		await rig.coordinator.eventsHandled()
		let previous = try #require(try rig.store.outgoing(id: bigId))
		let draftId = try #require(previous.serverDraftId)
		#expect(previous.uploads["a1"]?.isComplete == true)
		#expect(await rig.server.sent.isEmpty)

		// The composer opens the queued message; the user removes the file and taps Send (or Save as draft).
		#expect(await rig.engine.holdOutgoing(id: bigId))
		var current = previous
		current.attachments = []
		let gate = Gate()
		await rig.server.onRemoveAttachment { await gate.wait() }
		let engine = rig.engine
		let keeping = Task { await engine.reconcileUploads(previous: previous, current: current) }
		try await eventually("the removal is on its way") { await gate.reached }

		// The composer goes meanwhile: leave() -> saveDraft() refused (isSaving) -> close() -> release().
		await rig.engine.releaseOutgoing(id: bigId)
		try await Task.sleep(for: .milliseconds(200))
		let sentMeanwhile = await rig.server.sent
		await gate.release()
		_ = await keeping.value
		#expect(sentMeanwhile.isEmpty, "the stored original went out while the composer was keeping the change: linked \(sentMeanwhile.map(\.linked)) from draft \(draftId)")
	}
}
