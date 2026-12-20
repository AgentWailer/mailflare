import Foundation
import Synchronization
import Testing
@testable import MailflareKit

/// A coordinator over a `FakeServer` with small parts, a `FakePartTransfer` and a store in memory.
private struct Rig {
	let accountId: String
	let server: FakeServer
	let store: MailStore
	let transfer: FakePartTransfer
	let coordinator: LargeUploadCoordinator
	let directory: URL

	init(accountId: String = "acc", server: FakeServer = FakeServer(), transfer: FakePartTransfer? = nil, partSize: Int = 10,
	     isForeground: @escaping @Sendable () -> Bool = { false }, freeSpace: @escaping @Sendable (URL) -> Int64? = { _ in nil }) async throws {
		self.accountId = accountId
		self.server = server
		await server.setPartSize(partSize)
		store = try MailStore.inMemory()
		self.transfer = transfer ?? FakePartTransfer(server: server)
		directory = FileManager.default.temporaryDirectory.appending(path: "coordinator-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		coordinator = LargeUploadCoordinator(accountId: accountId, api: server, store: store, transfer: self.transfer,
			partsDirectory: directory.appending(path: "parts"),
			requestForPart: { draftId, uploadId, part in
				var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draftId)/uploads/\(uploadId)?part=\(part)")!)
				request.httpMethod = "PUT"
				return request
			}, isForeground: isForeground, freeSpace: freeSpace)
	}

	/// A queued message with large files of the given sizes, ids `a1`, `a2`, …, on server draft `draftId`.
	@discardableResult
	func queue(_ id: String = "m1", draftId: String = "d1", sizes: [Int]) async throws -> OutgoingMessage {
		await server.addDraft(id: draftId)
		let attachments = try sizes.enumerated().map { index, size in
			let file = directory.appending(path: "\(id)-file\(index + 1).bin")
			try Data(repeating: UInt8(index), count: size).write(to: file)
			return OutgoingAttachment(id: "a\(index + 1)", filename: "file\(index + 1).bin", type: "application/octet-stream", file: file, size: size, large: true)
		}
		let message = outgoing(id, attachments: attachments, serverDraftId: draftId)
		try store.saveOutgoing(message)
		return message
	}

	func ref(_ messageId: String, _ attachmentId: String, _ part: Int) -> PartRef {
		PartRef(accountId: accountId, messageId: messageId, attachmentId: attachmentId, part: part)
	}

	/// Part `part` of file `a1` of message `m1`.
	func ref(_ part: Int) -> PartRef { ref("m1", "a1", part) }

	func state(_ messageId: String = "m1", _ attachmentId: String = "a1") throws -> UploadState? {
		try store.outgoing(id: messageId)?.uploads[attachmentId]
	}

	func calls(_ prefix: String) async -> [String] {
		await server.composeCalls.filter { $0.hasPrefix(prefix) }
	}

	/// Hands the transfer's events to the coordinator until the test ends.
	func running() -> Task<Void, Never> {
		let coordinator = coordinator
		return Task { await coordinator.run() }
	}
}

private func eventually(_ what: String, _ condition: @Sendable () async throws -> Bool) async throws {
	for _ in 0..<400 {
		if try await condition() { return }
		try await Task.sleep(for: .milliseconds(5))
	}
	Issue.record("never happened: \(what)")
}

@Suite struct LargeUploadCoordinatorTests {
	@Test func uploadsAllPartsThenCompletes() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		let runner = rig.running()
		defer { runner.cancel() }

		#expect(try await rig.coordinator.advance(messageId: "m1") == .uploading(fraction: 0))
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2)])
		let uploadId = try #require(try rig.state()?.serverUploadId)
		#expect(await rig.server.uploads[uploadId]?.fingerprint == "ios:m1:a1")

		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.transfer.complete(rig.ref(2), status: 200)
		try await eventually("part 3 started") { await rig.transfer.started.count == 3 }
		#expect(await rig.transfer.started.last == rig.ref(3))
		#expect(await rig.calls("complete-upload").isEmpty)

		await rig.transfer.complete(rig.ref(3), status: 200)
		try await eventually("file complete") { try rig.state()?.isComplete == true }
		#expect(try await rig.coordinator.advance(messageId: "m1") == .ready)
		#expect(await rig.calls("complete-upload") == ["complete-upload \(uploadId)"])
		#expect(await rig.calls("start-upload").count == 1)
		#expect(await rig.server.draftFiles["d1"]?.map(\.id) == [uploadId])
		#expect(try rig.store.outgoing(id: "m1")?.hasUnfinishedUploads == false)
	}

	@Test func onScreenPartsArePreparedUpToTheDiskBudget() async throws {
		// Room for the reserve and 40 bytes: four parts of 10 bytes on screen, two in the background.
		let free = LargeUploadCoordinator.diskReserve + 40
		let rig = try await Rig(isForeground: { true }, freeSpace: { _ in free })
		try await rig.queue(sizes: [60])
		_ = try await rig.coordinator.advance(messageId: "m1")
		#expect(await rig.transfer.started == (1...4).map { rig.ref($0) })

		// Less room than one part: nothing is cut into the reserve, and the message says why.
		let tight = try await Rig(isForeground: { true }, freeSpace: { _ in LargeUploadCoordinator.diskReserve + 5 })
		try await tight.queue(sizes: [60])
		#expect(try await tight.coordinator.advance(messageId: "m1") == .failed(reason: SyncEngine.notEnoughSpaceReason))
		#expect(await tight.transfer.started.isEmpty)

		let background = try await Rig(freeSpace: { _ in free })
		try await background.queue(sizes: [60])
		_ = try await background.coordinator.advance(messageId: "m1")
		#expect(await background.transfer.started == [background.ref(1), background.ref(2)])
	}

	@Test func aWindowFullOfAnotherMessagesPartsDoesNotFailTheNext() async throws {
		// Room for ten parts of 10 bytes; m1 has ten and takes the whole window.
		let free = LargeUploadCoordinator.diskReserve + 100
		let rig = try await Rig(isForeground: { true }, freeSpace: { _ in free })
		try await rig.queue("m1", draftId: "d1", sizes: [100])
		try await rig.queue("m2", draftId: "d2", sizes: [20])
		let runner = rig.running()
		defer { runner.cancel() }
		_ = try await rig.coordinator.advance(messageId: "m1")
		#expect(await rig.transfer.started.count == 10)

		#expect(try await rig.coordinator.advance(messageId: "m2") == .uploading(fraction: 0), "not failed for space")
		#expect(try rig.store.outgoing(id: "m2")?.state == .queued)
		#expect(await rig.transfer.started.allSatisfy { $0.messageId == "m1" })

		// A part of m1 ends: its slot goes to m2.
		await rig.transfer.complete(rig.ref(1), status: 200)
		try await eventually("m2 gets a part") { await rig.transfer.started.contains(rig.ref("m2", "a1", 1)) }
		#expect(try rig.store.outgoing(id: "m2")?.state == .queued)
	}

	@Test func aRefusedPartGivesItsSlotsToTheNextMessage() async throws {
		// Room for two parts of 10 bytes: m1 takes both, m2 waits for one.
		let free = LargeUploadCoordinator.diskReserve + 20
		let rig = try await Rig(isForeground: { true }, freeSpace: { _ in free })
		try await rig.queue("m1", draftId: "d1", sizes: [20])
		try await rig.queue("m2", draftId: "d2", sizes: [10])
		let runner = rig.running()
		defer { runner.cancel() }
		_ = try await rig.coordinator.advance(messageId: "m1")
		#expect(try await rig.coordinator.advance(messageId: "m2") == .uploading(fraction: 0))
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2)])

		// m1's part is refused for good: m1 stops, and m2 starts without a sync.
		await rig.transfer.complete(rig.ref(1), status: 413)
		try await eventually("m2 gets a part") { await rig.transfer.started.contains(rig.ref("m2", "a1", 1)) }
		#expect(await !rig.transfer.running().contains(rig.ref(2)), "m1's other part stopped")
	}

	@Test func spaceGoneWhenTheLastPartEndsFailsTheMessageAtOnce() async throws {
		let free = Mutex(LargeUploadCoordinator.diskReserve + 20)
		let rig = try await Rig(isForeground: { true }, freeSpace: { _ in free.withLock { $0 } })
		try await rig.queue(sizes: [30])
		let runner = rig.running()
		defer { runner.cancel() }
		_ = try await rig.coordinator.advance(messageId: "m1")
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2)])

		// The phone fills up meanwhile; a part still on its way will make room, the last one will not.
		free.withLock { $0 = LargeUploadCoordinator.diskReserve + 5 }
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.coordinator.eventsHandled()
		#expect(try rig.store.outgoing(id: "m1")?.state == .queued)
		await rig.transfer.complete(rig.ref(2), status: 200)
		try await eventually("failed in the store") { try rig.store.outgoing(id: "m1")?.state == .failed(reason: SyncEngine.notEnoughSpaceReason) }
		#expect(await rig.transfer.started.count == 2, "nothing cut into the reserve")
	}

	@Test func resumesFromServerUploadedParts() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		// An earlier run of the app started the upload and sent two parts before it was ended.
		guard case let .upload(uploadId, _, _, _) = try await rig.server.startUpload(draftId: "d1", name: "file1.bin", size: 25, contentType: "application/octet-stream", fingerprint: "ios:m1:a1") else {
			Issue.record("no upload"); return
		}
		try await rig.server.receivePart(draftId: "d1", uploadId: uploadId, part: 1)
		try await rig.server.receivePart(draftId: "d1", uploadId: uploadId, part: 2)

		#expect(try await rig.coordinator.advance(messageId: "m1") == .uploading(fraction: 20.0 / 25.0))
		#expect(await rig.transfer.started == [rig.ref(3)])
		#expect(try rig.state() == UploadState(serverUploadId: uploadId, partSize: 10, parts: 3, uploaded: [1, 2]))
	}

	@Test func lostCompleteAnswerIsSettledByDraftListing() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [15])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		await rig.server.loseNextCompleteAnswer()
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.transfer.complete(rig.ref(2), status: 200)
		try await eventually("complete tried") { await rig.calls("complete-upload").count == 1 }
		#expect(try rig.state()?.isComplete == false)

		#expect(try await rig.coordinator.advance(messageId: "m1") == .ready)
		let uploadId = try #require(try rig.state()?.serverUploadId)
		#expect(try rig.state()?.completedAttachmentId == uploadId)
		#expect(await rig.calls("start-upload").count == 1)
		#expect(await rig.calls("get-draft").count == 1)
		#expect(await rig.server.draftFiles["d1"]?.count == 1)
	}

	@Test func vanishedUploadRestartsFile() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		let first = try #require(try rig.state()?.serverUploadId)
		// The server discarded the idle upload; the draft is still there.
		try await rig.server.abandonUpload(draftId: "d1", uploadId: first)
		await rig.transfer.complete(rig.ref(1), status: 404)

		try await eventually("file restarted") { await rig.calls("start-upload").count == 2 }
		try await eventually("new upload recorded") { try rig.state()?.serverUploadId != nil && rig.state()?.serverUploadId != first }
		let second = try #require(try rig.state()?.serverUploadId)
		#expect(await rig.server.uploads[second]?.fingerprint == "ios:m1:a1")
		#expect(await rig.calls("get-draft").count == 1)
		#expect(try rig.state()?.uploaded == [])
		// The part still running for the vanished upload was cancelled, and both parts go again.
		try await eventually("parts started again") { await rig.transfer.running() == [rig.ref(1), rig.ref(2)] }
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2), rig.ref(1), rig.ref(2)])
	}

	@Test func missingDraftIsDraftGone() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		try await rig.server.deleteDraft(id: "d1")
		await rig.transfer.complete(rig.ref(1), status: 404)
		try await eventually("draft asked for") { await rig.calls("get-draft").count == 1 }

		#expect(try await rig.coordinator.advance(messageId: "m1") == .draftGone)
		#expect(await rig.calls("start-upload").count == 1)
		#expect(await rig.transfer.running().isEmpty)
	}

	@Test func linksUnavailableFailsMessage() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		await rig.server.setLinksAvailable(false)

		#expect(try await rig.coordinator.advance(messageId: "m1") == .failed(reason: "409 LINKS_UNAVAILABLE"))
		#expect(await rig.transfer.started.isEmpty)
	}

	@Test func refusedPartFailsMessageWithStatus() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		await rig.transfer.complete(rig.ref(1), status: 400)
		try await eventually("other part cancelled") { await rig.transfer.running().isEmpty }
		// Stored at once: the outbox shows it without waiting for an advance.
		try await eventually("failed in the store") { try rig.store.outgoing(id: "m1")?.state == .failed(reason: "400") }
	}

	@Test func serverErrorReplansPartAndCountsAttempt() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		await rig.transfer.complete(rig.ref(1), status: 503)
		try await eventually("part 1 again") { await rig.transfer.started.count == 3 }
		await rig.transfer.complete(rig.ref(2), status: 500)
		try await eventually("part 2 again") { await rig.transfer.started.count == 4 }
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2), rig.ref(1), rig.ref(2)])
		#expect(try rig.store.outgoing(id: "m1")?.attempts == 2)
	}

	@Test func lostConnectionReplansPartWithoutCountingAttempt() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		let runner = rig.running()
		defer { runner.cancel() }

		// Network loss on the way is the background session's to wait out, not a failure of the file.
		_ = try await rig.coordinator.advance(messageId: "m1")
		await rig.transfer.fail(rig.ref(1), URLError(.networkConnectionLost))
		try await eventually("part 1 again") { await rig.transfer.started.count == 3 }
		await rig.transfer.fail(rig.ref(2), URLError(.timedOut))
		try await eventually("part 2 again") { await rig.transfer.started.count == 4 }
		await rig.transfer.fail(rig.ref(1), URLError(.notConnectedToInternet))
		try await eventually("part 1 a third time") { await rig.transfer.started.count == 5 }
		#expect(try rig.store.outgoing(id: "m1")?.attempts == 0)
	}

	@Test func lateEndsOfAMessageThatIsGoneDoNotBringItBack() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		// Sent or thrown away meanwhile: its parts still end, with an answer and without.
		try rig.store.deleteOutgoing(id: "m1")
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.transfer.complete(rig.ref(2), status: 503)
		try await eventually("both ends handled") { await rig.transfer.running().isEmpty }
		try await Task.sleep(for: .milliseconds(50))
		#expect(try rig.store.outgoing(id: "m1") == nil)
		#expect(try rig.store.outgoingMessages().isEmpty)
	}

	@Test func staleEndOfRestartedPartIsTolerated() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		_ = try await rig.coordinator.advance(messageId: "m1")
		let file = rig.directory.appending(path: "parts/m1/a1/m1-file1.bin.part-1")
		#expect(FileManager.default.fileExists(atPath: file.path))

		// An error of an earlier task of part 1 arrives while part 1 runs again.
		await rig.coordinator.handle(.finished(rig.ref(1), status: 500, error: nil))
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2)])
		#expect(FileManager.default.fileExists(atPath: file.path), "the running task's file stays")
		#expect(try rig.store.outgoing(id: "m1")?.attempts == 0)

		// A late success is recorded all the same.
		await rig.coordinator.handle(.finished(rig.ref(1), status: 200, error: nil))
		#expect(try rig.state()?.uploaded == [1])
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2)])
	}

	@Test func signInNeededStopsUntilNextAdvance() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		await rig.transfer.fail(rig.ref(1), URLError(.userAuthenticationRequired))
		await rig.transfer.complete(rig.ref(2), status: 200)
		try await eventually("part 2 recorded") { try rig.state()?.uploaded == [2] }
		// Neither the redirected part nor anything else was started again.
		#expect(await rig.transfer.started.count == 2)
		await #expect(throws: APIError.accessDenied) { try await rig.coordinator.advance(messageId: "m1") }
		#expect(try await rig.coordinator.advance(messageId: "m1") == .uploading(fraction: 10.0 / 25.0))
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2), rig.ref(1), rig.ref(3)])
		#expect(try rig.store.outgoing(id: "m1")?.attempts == 0)
	}

	@Test func pauseCancelsWithoutReplanningOrCounting() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		let parts = rig.directory.appending(path: "parts/m1/a1")
		#expect(try FileManager.default.contentsOfDirectory(atPath: parts.path).count == 2)
		await rig.coordinator.pause(messageId: "m1")
		#expect(await rig.transfer.running().isEmpty)
		// The part files of the cancelled parts go with their end.
		try await eventually("part files deleted") { ((try? FileManager.default.contentsOfDirectory(atPath: parts.path)) ?? []).isEmpty }
		#expect(await rig.transfer.started.count == 2)
		#expect(try rig.store.outgoing(id: "m1")?.attempts == 0)

		_ = try await rig.coordinator.advance(messageId: "m1")
		#expect(await rig.transfer.running() == [rig.ref(1), rig.ref(2)])
	}

	@Test func progressIsReported() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		_ = try await rig.coordinator.advance(messageId: "m1")

		await rig.coordinator.handle(.progress(rig.ref(1), sent: 5))
		await rig.coordinator.handle(.progress(rig.ref(2), sent: 10))
		#expect(await rig.coordinator.progress(messageId: "m1") == 15.0 / 25.0)
	}

	@Test func reconcileRemovesCompletedAndAbandonsPending() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [15, 25, 15])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		await rig.transfer.complete(rig.ref("m1", "a1", 1), status: 200)
		await rig.transfer.complete(rig.ref("m1", "a1", 2), status: 200)
		try await eventually("a1 complete") { try rig.state("m1", "a1")?.isComplete == true }
		let done = try #require(try rig.state("m1", "a1")?.completedAttachmentId)
		let pending = try #require(try rig.state("m1", "a2")?.serverUploadId)
		await rig.coordinator.pause(messageId: "m1")

		var current = try #require(try rig.store.outgoing(id: "m1"))
		current.attachments.removeFirst(2)
		try await rig.coordinator.reconcile(previous: try #require(try rig.store.outgoing(id: "m1")), current: current)

		// The pending upload's id is also removed as a file, in case its complete went through unseen.
		#expect(await rig.calls("remove-attachment") == ["remove-attachment \(done)", "remove-attachment \(pending)"])
		#expect(await rig.calls("abandon-upload") == ["abandon-upload \(pending)"])
		#expect(await rig.server.draftFiles["d1"]?.isEmpty == true)
		#expect(await rig.server.uploads[pending] == nil)
		let stored = try #require(try rig.store.outgoing(id: "m1"))
		#expect(stored.uploads["a1"] == nil && stored.uploads["a2"] == nil)
		#expect(stored.uploads["a3"] != nil)
	}

	@Test func reconcileRemovesFileWhoseCompleteAnswerWasLost() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [15])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		await rig.server.loseNextCompleteAnswer()
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.transfer.complete(rig.ref(2), status: 200)
		try await eventually("complete tried") { await rig.calls("complete-upload").count == 1 }
		#expect(try rig.state()?.isComplete == false)
		#expect(await rig.server.draftFiles["d1"]?.count == 1)

		var current = try #require(try rig.store.outgoing(id: "m1"))
		current.attachments = []
		try await rig.coordinator.reconcile(previous: try #require(try rig.store.outgoing(id: "m1")), current: current)

		#expect(await rig.server.draftFiles["d1"]?.isEmpty == true)
		#expect(try rig.state() == nil)
	}

	@Test func reconcileWaitsForCompleteUnderWay() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [15])
		let (entered, enter) = AsyncStream.makeStream(of: Void.self)
		let (gate, open) = AsyncStream.makeStream(of: Void.self)
		await rig.server.onComplete {
			enter.yield()
			var waiting = gate.makeAsyncIterator()
			_ = await waiting.next()
		}
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.transfer.complete(rig.ref(2), status: 200)
		var arrivals = entered.makeAsyncIterator()
		_ = await arrivals.next()

		// The file is removed while its complete has not reached the server yet.
		let previous = try #require(try rig.store.outgoing(id: "m1"))
		var current = previous
		current.attachments = []
		let coordinator = rig.coordinator
		let reconciling = Task { try await coordinator.reconcile(previous: previous, current: current) }
		try await Task.sleep(for: .milliseconds(30))
		open.yield()
		try await reconciling.value

		#expect(await rig.calls("complete-upload").count == 1)
		#expect(await rig.server.draftFiles["d1"]?.isEmpty == true, "the file the late complete made is removed")
		#expect(try rig.state() == nil)
		#expect(await rig.calls("start-upload").count == 1, "the removed file is not started again")
	}

	@Test func completeNotFoundWithDraftRestartsFile() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [15])
		_ = try await rig.coordinator.advance(messageId: "m1")
		let first = try #require(try rig.state()?.serverUploadId)
		// Both parts reach the server, then the server discards the upload before the complete.
		await rig.transfer.dropAnswer(rig.ref(1))
		await rig.transfer.dropAnswer(rig.ref(2))
		try await rig.server.abandonUpload(draftId: "d1", uploadId: first)
		await rig.coordinator.handle(.finished(rig.ref(1), status: 200, error: nil))
		await rig.coordinator.handle(.finished(rig.ref(2), status: 200, error: nil))

		#expect(await rig.calls("complete-upload") == ["complete-upload \(first)"])
		#expect(await rig.calls("get-draft").count == 1)
		#expect(await rig.calls("start-upload").count == 2)
		let second = try #require(try rig.state()?.serverUploadId)
		#expect(second != first)
		#expect(try rig.state()?.uploaded == [])
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2), rig.ref(1), rig.ref(2)])
	}

	@Test func rateLimitIsRetriedNotRefused() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [25])
		let runner = rig.running()
		defer { runner.cancel() }

		// A part answered 429 goes again and counts as an attempt.
		_ = try await rig.coordinator.advance(messageId: "m1")
		await rig.transfer.complete(rig.ref(1), status: 429)
		try await eventually("part 1 again") { await rig.transfer.started.count == 3 }
		#expect(await rig.transfer.started.last == rig.ref(1))
		#expect(try rig.store.outgoing(id: "m1")?.attempts == 1)
		#expect(try await rig.coordinator.advance(messageId: "m1") == .uploading(fraction: 0))

		// A start or complete answered 429 goes back to the engine, which counts it like a 5xx.
		try await rig.queue("m2", draftId: "d2", sizes: [25])
		await rig.server.failCalls("startUpload", [.rateLimited(retryAfter: 5)])
		await #expect(throws: APIError.rateLimited(retryAfter: 5)) { try await rig.coordinator.advance(messageId: "m2") }
		await rig.server.failCalls("completeUpload", [.rateLimited(retryAfter: 5)])
		await rig.transfer.complete(rig.ref(2), status: 200)
		await rig.transfer.complete(rig.ref(1), status: 200)
		try await eventually("part 3 started") { await rig.transfer.started.contains(rig.ref(3)) }
		await rig.transfer.complete(rig.ref(3), status: 200)
		try await eventually("complete refused") { await rig.calls("complete-upload").count == 1 }
		await #expect(throws: Never.self) { try await rig.coordinator.advance(messageId: "m1") }
		#expect(try rig.state()?.isComplete == true, "the next advance completes it")
	}

	@Test func windowNeverExceedsThreeInFlight() async throws {
		let rig = try await Rig()
		try await rig.queue(sizes: [100, 100])
		let runner = rig.running()
		defer { runner.cancel() }

		_ = try await rig.coordinator.advance(messageId: "m1")
		var finished = 0
		while finished < 20 {
			try await eventually("a part running") { await !rig.transfer.running().isEmpty }
			let running = await rig.transfer.running()
			#expect(running.count <= 3)
			#expect(running.filter { $0.attachmentId == "a1" }.count <= 2)
			#expect(running.filter { $0.attachmentId == "a2" }.count <= 2)
			guard let next = running.sorted(by: { ($0.attachmentId, $0.part) < ($1.attachmentId, $1.part) }).first else {
				Issue.record("nothing running with \(finished) parts done"); return
			}
			await rig.transfer.complete(next, status: 200)
			finished += 1
			try await eventually("part \(next.attachmentId) \(next.part) recorded") {
				try rig.state("m1", next.attachmentId)?.uploaded.contains(next.part) == true || rig.state("m1", next.attachmentId)?.isComplete == true
			}
		}
		try await eventually("both complete") { await rig.calls("complete-upload").count == 2 }
		#expect(try await rig.coordinator.advance(messageId: "m1") == .ready)
		let started = await rig.transfer.started
		#expect(started.count == 20 && Set(started).count == 20, "every part went exactly once")
	}

	@Test func switchingAccountsCancelsAndResumes() async throws {
		let server = FakeServer()
		let transfer = FakePartTransfer(server: server)
		let a = try await Rig(accountId: "accA", server: server, transfer: transfer)
		let b = try await Rig(accountId: "accB", server: server, transfer: transfer)
		try await a.queue("mA", draftId: "dA", sizes: [25])
		try await b.queue("mB", draftId: "dB", sizes: [25])
		// One reader hands every event to both; each takes only its own account's.
		let reader = Task {
			for await event in transfer.events {
				await a.coordinator.handle(event)
				await b.coordinator.handle(event)
			}
		}
		defer { reader.cancel() }

		_ = try await a.coordinator.advance(messageId: "mA")
		_ = try await b.coordinator.advance(messageId: "mB")
		await transfer.complete(a.ref("mA", "a1", 1), status: 200)
		try await eventually("A part 3 started") { await transfer.running().contains(a.ref("mA", "a1", 3)) }

		await a.coordinator.cancelAll()
		#expect(await transfer.running() == [b.ref("mB", "a1", 1), b.ref("mB", "a1", 2)])
		try await Task.sleep(for: .milliseconds(50))
		#expect(await transfer.running() == [b.ref("mB", "a1", 1), b.ref("mB", "a1", 2)], "nothing of A came back on its own")

		let startedBefore = await transfer.started.count
		await a.coordinator.resume()
		let resumed = await Array(transfer.started.dropFirst(startedBefore))
		#expect(Set(resumed) == [a.ref("mA", "a1", 2), a.ref("mA", "a1", 3)])
		#expect(await transfer.running() == [a.ref("mA", "a1", 2), a.ref("mA", "a1", 3), b.ref("mB", "a1", 1), b.ref("mB", "a1", 2)])
		#expect(try a.state("mA")?.uploaded == [1])
	}
}
