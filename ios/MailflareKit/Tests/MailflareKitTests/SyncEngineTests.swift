import Foundation
import Synchronization
import Testing
@testable import MailflareKit

@Suite struct SyncEngineTests {
	private func engine(_ server: FakeServer, _ store: MailStore, settings: SyncSettings = SyncSettings(pageSize: 10)) -> SyncEngine {
		SyncEngine(api: server, store: store, settings: settings, now: { testNow })
	}

	private func ids(_ store: MailStore, _ folder: SystemFolder = .all) throws -> Set<String> {
		Set(try store.list(ListScope(folder: folder), limit: 1000, now: testNow).map(\.message.id))
	}

	@Test func `folder refresh limits concurrency and preserves the complete ordered tree on failure`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		let engine = engine(server, store)
		let ids = (0..<8).map { "box-\($0)" }
		await server.setReadable(Set(ids))
		await server.onFolders { id in
			try await Task.sleep(for: .milliseconds(id == "box-0" ? 30 : 5))
		}
		await engine.syncNow()
		#expect(await server.maxConcurrentFolders == 3)
		let expected = ids.map { "folder-\($0)" }
		#expect(try store.mailboxTree().folders.map(\.id) == expected)

		await server.onFolders { id in
			if id == "box-5" { throw APIError.offline }
		}
		await engine.syncNow()
		#expect(await engine.currentStatus == .offline(last: testNow))
		#expect(try store.mailboxTree().folders.map(\.id) == expected)
	}

	@Test func `a first run stores the window and the mail is listed after the first page`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put((0..<25).map { mail("m\($0)", age: Double($0) * 60) })
		await server.put(mail("too-old", age: 31 * 86_400))
		let seenAtSecondPage = Mutex(0)
		await server.onSyncAnswer { call in
			if call == 2 { seenAtSecondPage.withLock { $0 = (try? store.list(ListScope(folder: .all), limit: 100, now: testNow).count) ?? -1 } }
		}
		let engine = engine(server, store)
		await engine.syncNow()
		#expect(seenAtSecondPage.withLock { $0 } == 10)
		#expect(try ids(store).count == 25)
		#expect(try !ids(store).contains("too-old"))
		#expect(await engine.currentStatus == .idle(last: testNow))
		#expect(try store.lastSync() == testNow)
		#expect(try store.mailboxTree().mailboxes.map(\.id) == ["box"])
		#expect(try store.mailboxTree().folders.map(\.id) == ["folder-box"])
		#expect(try store.mailboxTree().counts.folders["inbox"]?.total == 26)
	}

	@Test func `a second run asks only for changes and applies reads and removals`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put((0..<5).map { mail("m\($0)", age: Double($0) * 60) })
		let engine = engine(server, store)
		await engine.syncNow()
		await server.forgetCalls()

		await server.put(mail("m1", read: true, age: 60))
		await server.remove("m2")
		await server.put(mail("new", age: 1))
		await engine.syncNow()
		#expect(try ids(store) == ["m0", "m1", "m3", "m4", "new"])
		#expect(try store.message(id: "m1")?.row.read == true)
		let cursors = await server.syncCursors
		#expect(cursors.count == 1)
		#expect(cursors.first != .some(nil), "no fresh start")
	}

	@Test func `counts are asked for again only after a change or when they are five minutes old`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put((0..<3).map { mail("m\($0)", age: Double($0) * 60) })
		let clock = Mutex(testNow)
		let engine = SyncEngine(api: server, store: store, settings: SyncSettings(pageSize: 10), now: { clock.withLock { $0 } })
		await engine.syncNow()
		#expect(await server.countsRequests == 1)

		// Nothing changed: the server is not asked to count the mailbox again, and the counts stay.
		await engine.syncNow()
		await engine.syncNow()
		#expect(await server.countsRequests == 1)
		#expect(try store.mailboxTree().counts.folders["inbox"]?.total == 3)

		// A change from the server.
		await server.put(mail("new", age: 1))
		await engine.syncNow()
		#expect(await server.countsRequests == 2)
		#expect(try store.mailboxTree().counts.folders["inbox"]?.total == 4)

		// An action sent from the device.
		await engine.perform(.markRead(true), messageIds: ["m1"])
		await engine.syncNow()
		#expect(await server.countsRequests == 3)

		// Unchanged, but old enough to be checked.
		clock.withLock { $0 = testNow.addingTimeInterval(SyncEngine.countsMaxAge) }
		await engine.syncNow()
		#expect(await server.countsRequests == 4)
	}

	@Test func `a reset from the server clears the store and resyncs without duplicates`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put((0..<12).map { mail("m\($0)", age: Double($0) * 60) })
		let engine = engine(server, store)
		await engine.syncNow()
		await server.remove("m3")
		await server.prune()
		await server.put(mail("after-prune", age: 2))
		await engine.syncNow()
		var expected = Set((0..<12).map { "m\($0)" })
		expected.remove("m3")
		expected.insert("after-prune")
		#expect(try ids(store) == expected, "the removal lost with the log is honoured by the fresh start")
		#expect(await engine.currentStatus == .idle(last: testNow))
	}

	@Test func `a revoked mailbox disappears and a newly shared one arrives with its window`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.setReadable(["box", "team"])
		await server.put([mail("mine", age: 10), mail("theirs", mailbox: "team", age: 20), mail("hidden", mailbox: "later", age: 30)])
		let engine = engine(server, store)
		await engine.syncNow()
		#expect(try ids(store) == ["mine", "theirs"])

		await server.setReadable(["box"])
		await engine.syncNow()
		#expect(try ids(store) == ["mine"])
		#expect(try store.mailboxTree().mailboxes.map(\.id) == ["box"])

		await server.setReadable(["box", "later"])
		await engine.syncNow()
		#expect(try ids(store) == ["mine", "hidden"])
	}

	@Test func `a run cut off after two pages resumes at the third`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put((0..<35).map { mail("m\(String(format: "%02d", $0))", age: Double($0) * 60) })
		await server.failSync(afterCalls: 2)
		let first = engine(server, store)
		await first.syncNow()
		#expect(await first.currentStatus == .failed(message: "500 interrupted"))
		#expect(try ids(store).count == 20, "what arrived stays")
		let resumeFrom = try #require(try store.cursor())

		await server.failSync(afterCalls: nil)
		await server.forgetCalls()
		let second = engine(server, store)
		await second.syncNow()
		#expect(await server.syncCursors.first == .some(resumeFrom))
		#expect(try ids(store).count == 35)
		#expect(await second.currentStatus == .idle(last: testNow))
	}

	@Test func `bodies are fetched for the window, newest first, a few at a time, and one failure does not stop the rest`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put((0..<30).map { mail("m\(String(format: "%02d", $0))", age: Double($0) * 60) })
		await server.failBodies(["m05"])
		let engine = engine(server, store, settings: SyncSettings(pageSize: 50))
		await engine.syncNow()
		let fetched = await server.bodyRequests
		#expect(Set(fetched).count == 30)
		#expect(fetched.filter { $0 == "m05" }.count == 1, "a failing body is not retried within the run")
		#expect(Set(fetched.prefix(20)) == Set((0..<20).map { "m\(String(format: "%02d", $0))" }), "the newest batch first")
		#expect(await server.maxConcurrentBodies <= 4)
		#expect(try store.message(id: "m00")?.body?.textBody == "Body of m00")
		#expect(try store.message(id: "m05")?.body == nil)
		#expect(try store.messagesNeedingBody(newerThan: .distantPast, limit: 50) == ["m05"])
		#expect(await engine.currentStatus == .idle(last: testNow))
	}

	@Test func `a body opened by hand is fetched once and then read from the store`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put(mail("far", age: 400 * 86_400))
		let engine = engine(server, store)
		#expect(try await engine.fetchBody(messageId: "far").body?.textBody == "Body of far")
		#expect(try await engine.fetchBody(messageId: "far").body?.textBody == "Body of far")
		#expect(await server.bodyRequests == ["far"])
		await #expect(throws: APIError.notFound) { try await engine.fetchBody(messageId: "missing") }
	}

	@Test func `mail that left the window keeps its row and loses its body`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		try store.apply(page([mail("aged", age: 45 * 86_400)], cursor: "0|30|-1"))
		try store.saveBody(MessageDetail(message: mail("aged", age: 45 * 86_400), body: MessageBody(textBody: "Old", htmlBody: nil)))
		await engine(server, store).syncNow()
		#expect(try store.message(id: "aged")?.row.id == "aged")
		#expect(try store.message(id: "aged")?.body == nil)
	}

	@Test(arguments: [
		(APIError.offline, SyncStatus.offline(last: nil)), (.accessDenied, .accessDenied), (.signedOut, .signedOut),
		// A failure names what went wrong, so it can be told apart on the phone.
		(.decoding, .failed(message: "unreadable answer")),
		(.server(status: 503, message: nil), .failed(message: "503")),
		(.server(status: 403, message: "Forbidden here"), .failed(message: "403 Forbidden here")),
		(.rateLimited(retryAfter: 60), .failed(message: "429")),
		(.notFound, .failed(message: "404")),
	])
	func `a failed run reports why and leaves the stored mail alone`(failure: APIError, expected: SyncStatus) async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		try store.apply(page([mail("kept")], cursor: "0|30|-1"))
		await server.setFailure(failure)
		let engine = engine(server, store)
		await engine.syncNow()
		#expect(await engine.currentStatus == expected)
		#expect(try ids(store) == ["kept"])
		#expect(try store.cursor() == "0|30|-1")
	}

	@Test func `offline remembers when the mail was last brought up to date`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put(mail("a"))
		let engine = engine(server, store)
		await engine.syncNow()
		await server.setFailure(.offline)
		await engine.syncNow()
		#expect(await engine.currentStatus == .offline(last: testNow))
	}

	@Test func `two simultaneous requests make one pass over the server`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put((0..<5).map { mail("m\($0)", age: Double($0)) })
		let engine = engine(server, store)
		async let first: Void = engine.syncNow()
		async let second: Void = engine.syncNow()
		_ = await (first, second)
		#expect(await server.syncCursors.filter { $0 == nil }.count == 1)
		#expect(try ids(store).count == 5)
	}

	@Test func `status updates start with the current state and follow a run`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put(mail("a"))
		let engine = engine(server, store)
		var updates = await engine.statusUpdates().makeAsyncIterator()
		#expect(await updates.next() == .idle(last: nil))
		await engine.syncNow()
		#expect(await updates.next() == .syncing(firstRun: true))
		#expect(await updates.next() == .idle(last: testNow))
	}

	@Test func `a different offline window starts over with that window`() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		await server.put([mail("recent", age: 86_400), mail("older", age: 20 * 86_400)])
		await engine(server, store, settings: SyncSettings(days: 30)).syncNow()
		#expect(try ids(store) == ["recent", "older"])
		await engine(server, store, settings: SyncSettings(days: 7)).syncNow()
		#expect(try ids(store) == ["recent"])
	}

	private func attachmentSetup() async throws -> (FakeServer, MailStore, AttachmentCache, URL) {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		let directory = FileManager.default.temporaryDirectory.appending(path: "mailflare-engine-cache-\(UUID().uuidString)")
		await server.put([mail("small", age: 10, attachments: 1), mail("big", age: 20, attachments: 1), mail("old", age: 40 * 86_400, attachments: 1)])
		await server.attach(AttachmentInfo(id: "a-small", messageId: "small", filename: "small.pdf", type: "application/pdf", size: 4_000_000))
		await server.attach(AttachmentInfo(id: "a-inline", messageId: "small", filename: "logo.png", type: "image/png", size: 2_000, disposition: "inline", contentId: "logo"))
		await server.attach(AttachmentInfo(id: "a-big", messageId: "big", filename: "big.zip", type: "application/zip", size: 6_000_000))
		return (server, store, AttachmentCache(directory: directory), directory)
	}

	@Test func `attachments up to the limit are fetched on Wi-Fi and larger ones wait for a tap`() async throws {
		let (server, store, cache, directory) = try await attachmentSetup()
		defer { try? FileManager.default.removeItem(at: directory) }
		let engine = SyncEngine(api: server, store: store, settings: SyncSettings(), attachments: cache, isOnWiFi: { true }, now: { testNow })
		await engine.syncNow()
		#expect(Set(await server.attachmentRequests) == ["a-small", "a-inline"])
		let stored = try #require(try store.message(id: "small"))
		#expect(stored.attachments.allSatisfy { cache.file(for: $0) != nil })
		await engine.syncNow()
		#expect(await server.attachmentRequests.count == 2, "what is on the device is not fetched again")

		let big = try #require(try store.message(id: "big")?.attachments.first)
		let file = try await engine.attachmentFile(big)
		#expect(cache.file(for: big) == file)
		#expect(await server.attachmentRequests.last == "a-big")
	}

	@Test func `attachments wait when the device is not on Wi-Fi, unless the user allowed mobile data`() async throws {
		let (server, store, cache, directory) = try await attachmentSetup()
		defer { try? FileManager.default.removeItem(at: directory) }
		await SyncEngine(api: server, store: store, settings: SyncSettings(), attachments: cache, isOnWiFi: { false }, now: { testNow }).syncNow()
		#expect(await server.attachmentRequests.isEmpty)
		await SyncEngine(api: server, store: store, settings: SyncSettings(attachmentsOnWiFiOnly: false), attachments: cache, isOnWiFi: { false }, now: { testNow }).syncNow()
		#expect(Set(await server.attachmentRequests) == ["a-small", "a-inline"])
		await server.forgetCalls()
		await SyncEngine(api: server, store: store, settings: SyncSettings(autoAttachmentBytes: 0), attachments: AttachmentCache(directory: directory.appending(path: "other")), isOnWiFi: { true }, now: { testNow }).syncNow()
		#expect(await server.attachmentRequests.isEmpty, "switched off means none")
	}

	@Test func `cached attachments of mail that left the device are removed`() async throws {
		let (server, store, cache, directory) = try await attachmentSetup()
		defer { try? FileManager.default.removeItem(at: directory) }
		let engine = SyncEngine(api: server, store: store, settings: SyncSettings(), attachments: cache, isOnWiFi: { true }, now: { testNow })
		await engine.syncNow()
		let small = try #require(try store.message(id: "small")?.attachments.first { $0.id == "a-small" })
		#expect(cache.file(for: small) != nil)
		await server.remove("small")
		await engine.syncNow()
		#expect(cache.file(for: small) == nil)
	}

	// MARK: Large files in the outbox

	@Test func largeUploadDoesNotBlockLaterMessage() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [25])
		try rig.store.saveOutgoing(outgoing(plainId, subject: "Plain"))
		await rig.engine.syncNow()

		#expect(await rig.server.sent.map(\.subject) == ["Plain"])
		#expect(await rig.calls("send").count == 1)
		#expect(try rig.store.outgoing(id: uploadId)?.state == .queued)
		#expect(try rig.store.outgoing(id: plainId) == nil)
		#expect(await !rig.transfer.started.isEmpty, "the upload was started")
	}

	@Test func sendOnlyPassSendsWithoutPulling() async throws {
		let rig = try await UploadRig()
		try rig.store.saveOutgoing(outgoing(plainId, subject: "Plain"))
		await rig.engine.sendOutgoingNow()

		#expect(await rig.server.sent.map(\.subject) == ["Plain"])
		#expect(await rig.server.syncCursors.isEmpty, "nothing was pulled")
		#expect(try rig.store.outgoing(id: plainId) == nil)
	}

	@Test func heldMessageIsNeitherAdvancedNorSentUntilReleased() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [25])
		try rig.store.saveOutgoing(outgoing(plainId, subject: "Plain"))
		await rig.engine.holdOutgoing(id: uploadId)
		await rig.engine.holdOutgoing(id: plainId)
		await rig.engine.syncNow()
		await rig.engine.sendOutgoingNow()

		#expect(await rig.server.composeCalls.isEmpty, "no draft, no upload, no send for a message in the composer")
		#expect(await rig.transfer.started.isEmpty)
		#expect(try rig.store.outgoing(id: plainId)?.state == .queued)

		await rig.engine.releaseOutgoing(id: plainId)
		await rig.engine.syncNow()
		await rig.engine.syncNow()
		#expect(await rig.server.sent.map(\.subject) == ["Plain"], "sent once after release")
		#expect(await rig.calls("send").count == 1)
		#expect(try rig.store.outgoing(id: plainId) == nil)
		#expect(await rig.calls("startUpload").isEmpty, "the large one is still held")

		await rig.engine.releaseOutgoing(id: uploadId)
		await rig.engine.syncNow()
		#expect(await !rig.transfer.started.isEmpty, "released, its upload starts")
	}

	@Test func onlyADraftTheOutboxCreatedIsOwned() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [25])
		var opened = outgoing(plainId, subject: "From the web")
		opened.serverDraftId = "msg_web"
		try rig.store.saveOutgoing(opened)
		await rig.engine.holdOutgoing(id: plainId)
		await rig.engine.syncNow()

		let created = try #require(try rig.store.outgoing(id: uploadId))
		#expect(created.serverDraftId != nil && created.serverDraftOwned)
		#expect(try rig.store.outgoing(id: plainId)?.serverDraftOwned == false)
	}

	@Test func stoppedEngineStartsNoMoreWork() async throws {
		let rig = try await UploadRig()
		try rig.store.saveOutgoing(outgoing(plainId, subject: "Plain"))
		await rig.engine.stop()
		await rig.engine.syncNow()
		await rig.engine.sendOutgoingNow()

		#expect(await rig.server.sent.isEmpty)
		#expect(await rig.server.syncCursors.isEmpty)
	}

	@Test func noSendWhileUploadUnfinished() async throws {
		let rig = try await UploadRig()
		var message = try rig.queue(uploadId, sizes: [25])
		message.attempts = SyncEngine.maxAttempts - 1
		try rig.store.saveOutgoing(message)
		await rig.server.failCalls("startUpload", [.server(status: 500, message: "Upload failed")])
		await rig.engine.syncNow()

		#expect(try rig.store.outgoing(id: uploadId)?.state == .failed(reason: "500 Upload failed"))
		#expect(await rig.calls("send").isEmpty)
		#expect(await rig.server.sent.isEmpty)
		// Tried again by the user: still nothing goes while the file is not up.
		var retried = try #require(try rig.store.outgoing(id: uploadId))
		retried.state = .queued
		retried.attempts = 0
		try rig.store.saveOutgoing(retried)
		await rig.engine.syncNow()
		#expect(await rig.calls("send").isEmpty)
	}

	@Test func draftDeletedOnWebFailsMessageAndKeepsFiles() async throws {
		let rig = try await UploadRig()
		let message = try rig.queue(uploadId, sizes: [25])
		await rig.engine.syncNow()
		let draftId = try #require(try rig.store.outgoing(id: uploadId)?.serverDraftId)
		await rig.server.failCalls("draft", [.notFound])
		await rig.transfer.complete(rig.ref(1), status: 404)
		try await eventually("draft asked for") { await rig.calls("get-draft").count == 1 }
		await rig.engine.syncNow()

		let stored = try #require(try rig.store.outgoing(id: uploadId), "the message is not finished")
		#expect(stored.state == .failed(reason: "Der Entwurf wurde auf einem anderen Gerät gelöscht oder gesendet."))
		#expect(FileManager.default.fileExists(atPath: message.attachments[0].file.path))
		#expect(await rig.calls("send").isEmpty)
		#expect(await rig.calls("update \(draftId)").count == 1, "the draft was there for the update")
	}

	@Test func draftGoneBeforeUpdateFailsMessageInsteadOfFinishingIt() async throws {
		let rig = try await UploadRig()
		let message = try rig.queue(uploadId, sizes: [25])
		await rig.engine.syncNow()
		let draftId = try #require(try rig.store.outgoing(id: uploadId)?.serverDraftId)
		try await rig.server.deleteDraft(id: draftId)
		await rig.engine.syncNow()

		let failed = try #require(try rig.store.outgoing(id: uploadId))
		#expect(failed.state == .failed(reason: "Der Entwurf wurde auf einem anderen Gerät gelöscht oder gesendet."))
		#expect(FileManager.default.fileExists(atPath: message.attachments[0].file.path))
		#expect(await rig.calls("send").isEmpty)
		// Its draft and uploads are forgotten; only the composer sends it again, as a new message.
		#expect(failed.serverDraftId == nil)
		#expect(failed.uploads.isEmpty)
		#expect(failed.mustBeSentAsNew)
		await rig.engine.syncNow()
		#expect(await rig.calls("draft ").count == 1, "never tried again by itself")
	}

	@Test func draftDeletedAfterUploadsCompletedFailsInsteadOfFinishing() async throws {
		let rig = try await UploadRig()
		let message = try rig.queue(uploadId, sizes: [10])
		await rig.engine.syncNow()
		await rig.transfer.complete(rig.ref(1), status: 200)
		try await eventually("upload completed") { try rig.store.outgoing(id: uploadId)?.hasUnfinishedUploads == false }
		let draftId = try #require(try rig.store.outgoing(id: uploadId)?.serverDraftId)
		// Deleted on the web while the phone waited: nothing was ever sent from here.
		try await rig.server.deleteDraft(id: draftId)
		await rig.engine.syncNow()

		#expect(try rig.store.outgoing(id: uploadId)?.state == .failed(reason: SyncEngine.draftGoneReason))
		#expect(FileManager.default.fileExists(atPath: message.attachments[0].file.path))
		#expect(await rig.calls("send").isEmpty)
	}

	@Test func staleDraftGoneVerdictDoesNotFailTheNewDraft() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [25])
		await rig.engine.syncNow()
		let draftId = try #require(try rig.store.outgoing(id: uploadId)?.serverDraftId)
		// The draft goes; a part learns it first and the coordinator keeps `.draftGone`,
		// then the engine's own update finds the draft missing.
		try await rig.server.deleteDraft(id: draftId)
		await rig.transfer.complete(rig.ref(1), status: 404)
		try await eventually("draft asked for") { await rig.calls("get-draft").count == 1 }
		await rig.engine.syncNow()
		#expect(try rig.store.outgoing(id: uploadId)?.state == .failed(reason: SyncEngine.draftGoneReason))

		var retried = try #require(try rig.store.outgoing(id: uploadId))
		retried.state = .queued
		try rig.store.saveOutgoing(retried)
		await rig.engine.syncNow()
		#expect(try rig.store.outgoing(id: uploadId)?.state == .queued)
		#expect(try rig.store.outgoing(id: uploadId)?.serverDraftId != nil)
		for part in 1...3 {
			try await eventually("part \(part) started") { await rig.transfer.running().contains(rig.ref(part)) }
			await rig.transfer.complete(rig.ref(part), status: 200)
		}
		try await eventually("upload completed") { try rig.store.outgoing(id: uploadId)?.hasUnfinishedUploads == false }
		await rig.engine.syncNow()
		#expect(await rig.server.sent.first?.linked == ["file1.bin"])
		#expect(try rig.store.outgoing(id: uploadId) == nil)
	}

	@Test func readyMessageSendsWithLinkExpiry() async throws {
		let rig = try await UploadRig()
		var message = try rig.queue(uploadId, sizes: [25])
		let small = rig.directory.appending(path: "small.txt")
		try Data("hello".utf8).write(to: small)
		message.attachments.append(OutgoingAttachment(id: "s1", filename: "small.txt", type: "text/plain", file: small, size: 5))
		message.linkExpiryDays = 7
		try rig.store.saveOutgoing(message)
		await rig.engine.syncNow()
		#expect(await rig.calls("send").isEmpty)

		for part in 1...3 {
			try await eventually("part \(part) started") { await rig.transfer.running().contains(rig.ref(part)) }
			await rig.transfer.complete(rig.ref(part), status: 200)
		}
		try await eventually("upload completed") { try rig.store.outgoing(id: uploadId)?.hasUnfinishedUploads == false }
		await rig.engine.syncNow()

		let sent = try #require(await rig.server.sent.first)
		#expect(sent.linkExpiryDays == 7)
		#expect(sent.attachments == ["small.txt:5"], "the large file is not inline")
		#expect(sent.linked == ["file1.bin"])
		#expect(!sent.unfinishedUploads)
		#expect(try rig.store.outgoing(id: uploadId) == nil)
	}

	@Test func refusedSendForgetsTheAttemptSoAMissingDraftFailsInsteadOfFinishing() async throws {
		let rig = try await UploadRig()
		let small = rig.directory.appending(path: "small.txt")
		try Data("hello".utf8).write(to: small)
		try rig.store.saveOutgoing(outgoing(plainId, subject: "Refused", attachments: [OutgoingAttachment(id: "s1", filename: "small.txt", type: "text/plain", file: small, size: 5)]))
		await rig.server.refuseSend(subject: "Refused", with: .server(status: 400, message: "bad"))
		await rig.engine.sendOutgoingNow()

		let refused = try #require(try rig.store.outgoing(id: plainId))
		#expect(refused.state == .failed(reason: "400 bad"))
		#expect(!refused.sendAttempted, "the server said it did not go")

		// Tried again after the draft was deleted on the web: nothing went, so the message stays.
		let draftId = try #require(refused.serverDraftId)
		try await rig.server.deleteDraft(id: draftId)
		await rig.server.allowSend(subject: "Refused")
		try rig.store.updateOutgoing(id: plainId) { $0.state = .queued; $0.attempts = 0 }
		await rig.engine.sendOutgoingNow()

		#expect(try rig.store.outgoing(id: plainId)?.state == .failed(reason: SyncEngine.draftGoneReason))
		#expect(FileManager.default.fileExists(atPath: small.path), "the files stay")
		#expect(await rig.server.sent.isEmpty)
	}

	@Test func sendThatMayHaveGoneIsKeptAndNeverFinishedWhenItsDraftIsGone() async throws {
		let rig = try await UploadRig()
		// A server error: whether the mail went is unknown.
		try rig.store.saveOutgoing(outgoing(plainId, subject: "Unsure"))
		await rig.server.refuseSend(subject: "Unsure", with: .server(status: 503, message: nil))
		await rig.engine.sendOutgoingNow()
		let unsure = try #require(try rig.store.outgoing(id: plainId))
		#expect(unsure.state == .queued && unsure.sendAttempted)
		try await rig.server.deleteDraft(id: try #require(unsure.serverDraftId))
		await rig.engine.sendOutgoingNow()
		let kept = try #require(try rig.store.outgoing(id: plainId), "a missing draft never finishes the message (R13)")
		#expect(kept.state == .failed(reason: SyncEngine.maybeSentReason))
		#expect(kept.mustBeSentAsNew, "no plain retry")

		// A transport error: the same, and it was sent once.
		try rig.store.saveOutgoing(outgoing(uploadId, subject: "Lost"))
		await rig.server.loseNextSendAnswer()
		await rig.engine.sendOutgoingNow()
		#expect(try rig.store.outgoing(id: uploadId)?.sendAttempted == true)
		await rig.engine.sendOutgoingNow()
		#expect(try rig.store.outgoing(id: uploadId)?.state == .failed(reason: SyncEngine.maybeSentReason))
		await rig.engine.sendOutgoingNow()
		#expect(await rig.server.sent.map(\.subject) == ["Lost"], "sent once")
	}

	@Test func missingDraftAfterASendAttemptKeepsTheLargeFiles() async throws {
		let rig = try await UploadRig()
		let message = try rig.queue(uploadId, sizes: [10])
		await rig.engine.syncNow()
		await rig.transfer.complete(rig.ref(1), status: 200)
		try await eventually("upload completed") { try rig.store.outgoing(id: uploadId)?.hasUnfinishedUploads == false }
		await rig.server.refuseSend(subject: "Large", with: .server(status: 503, message: nil))
		await rig.engine.syncNow()
		let draftId = try #require(try rig.store.outgoing(id: uploadId)?.serverDraftId)
		try await rig.server.deleteDraft(id: draftId)
		await rig.engine.syncNow()

		let kept = try #require(try rig.store.outgoing(id: uploadId))
		#expect(kept.state == .failed(reason: SyncEngine.maybeSentReason))
		#expect(kept.mustBeSentAsNew)
		#expect(FileManager.default.fileExists(atPath: message.attachments[0].file.path), "its files stay")
		#expect(kept.attachments == message.attachments)
	}

	@Test func holdDuringASendWaitsForItsOutcome() async throws {
		let rig = try await UploadRig()
		try rig.store.saveOutgoing(outgoing(plainId, subject: "Plain"))
		let engine = rig.engine
		let hold = Mutex<Task<Bool, Never>?>(nil)
		await rig.server.onSend {
			// The composer opens the message while its send is on the way.
			hold.withLock { $0 = Task { await engine.holdOutgoing(id: plainId) } }
			try? await Task.sleep(for: .milliseconds(50))
		}
		await rig.engine.sendOutgoingNow()
		let went = try #require(hold.withLock { $0 })
		#expect(await went.value == false, "it went: there is nothing to open")
		#expect(await rig.server.sent.map(\.subject) == ["Plain"])

		// A send that fails leaves the message to the composer, and no run sends it while it is held.
		try rig.store.saveOutgoing(outgoing(uploadId, subject: "Unsure"))
		await rig.server.refuseSend(subject: "Unsure", with: .server(status: 503, message: nil))
		await rig.server.onSend {
			hold.withLock { $0 = Task { await engine.holdOutgoing(id: uploadId) } }
			try? await Task.sleep(for: .milliseconds(50))
		}
		await rig.engine.sendOutgoingNow()
		let stays = try #require(hold.withLock { $0 })
		#expect(await stays.value == true)
		await rig.server.allowSend(subject: "Unsure")
		await rig.engine.sendOutgoingNow()
		#expect(await rig.calls("send").count == 2, "held: not sent again")
	}

	@Test func lastPartEndingDuringTheWakeSendPassIsSentInTheSameWake() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendOutgoingNow()
		try await eventually("part 1 started") { await rig.transfer.running().contains(rig.ref(1)) }
		// The last part's end arrives once the wake's send pass has brought the draft up to date,
		// while the coordinator is working out what is left: that pass finds the file unfinished.
		let server = rig.server
		await rig.transfer.complete(rig.ref(1), status: 200, duringRunningOnce: {
			await server.composeCalls.contains { $0.hasPrefix("update ") }
		})
		await rig.engine.sendAfterUploadEvents()

		// Done when the wake's work returns: iOS's completion handler is called only after it.
		#expect(await rig.server.sent.map(\.subject) == ["Large"])
		#expect(try rig.store.outgoing(id: uploadId) == nil)
		#expect(await rig.server.syncCursors.isEmpty, "nothing was pulled")
	}

	@Test func partEndsDeliveredBeforeTheWakeAreHandledBeforeItsSendPass() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendOutgoingNow()
		try await eventually("part 1 started") { await rig.transfer.running().contains(rig.ref(1)) }
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.engine.sendAfterUploadEvents()

		#expect(await rig.server.sent.map(\.subject) == ["Large"])
		#expect(await rig.calls("send").count == 1)
	}

	@Test func uploadFinishedWhileTheAppIsOpenIsSentWithoutWaitingForASync() async throws {
		let rig = try await UploadRig()
		await rig.engine.sendWhenUploadsFinish()
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendOutgoingNow()
		try await eventually("part 1 started") { await rig.transfer.running().contains(rig.ref(1)) }
		await rig.transfer.complete(rig.ref(1), status: 200)

		try await eventually("sent") { await rig.server.sent.count == 1 }
		#expect(await rig.calls("send").count == 1)
		#expect(try rig.store.outgoing(id: uploadId) == nil)
	}

	@Test func uploadFinishedWhileARunPullsIsSentBeforeTheRunEnds() async throws {
		let rig = try await UploadRig()
		await rig.engine.sendWhenUploadsFinish()
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendOutgoingNow()
		try await eventually("part 1 started") { await rig.transfer.running().contains(rig.ref(1)) }
		// The last part ends while a sync pulls changes, after it passed the outbox.
		let (transfer, coordinator, ref) = (rig.transfer, rig.coordinator, rig.ref(1))
		await rig.server.onSyncAnswer { call in
			guard call == 1 else { return }
			await transfer.complete(ref, status: 200)
			for _ in 0..<400 where await coordinator.readyCount == 0 { try? await Task.sleep(for: .milliseconds(5)) }
			// The ready message's request for a pass reaches the engine while the run is still under way.
			try? await Task.sleep(for: .milliseconds(50))
		}
		await rig.engine.syncNow()

		#expect(await rig.server.sent.map(\.subject) == ["Large"], "sent by the run it joined, not at the next sync")
		#expect(try rig.store.outgoing(id: uploadId) == nil)
	}

	@Test func partThatKeepsFailingFailsTheMessageWithoutWaitingForASync() async throws {
		let rig = try await UploadRig()
		var message = try rig.queue(uploadId, sizes: [25])
		message.attempts = SyncEngine.maxAttempts - 1
		try rig.store.saveOutgoing(message)
		await rig.engine.syncNow()
		let started = await rig.transfer.started.count
		await rig.transfer.complete(rig.ref(1), status: 503)

		try await eventually("failed") { try rig.store.outgoing(id: uploadId)?.state == .failed(reason: SyncEngine.uploadFailedReason) }
		try await eventually("its parts stop") { await rig.transfer.running().isEmpty }
		#expect(await rig.transfer.started.count == started, "the failed part is not started again")
	}

	@Test func uploadThatKeepsFailingReachesMaxAttempts() async throws {
		let rig = try await UploadRig()
		var message = try rig.queue(uploadId, sizes: [25])
		message.attempts = SyncEngine.maxAttempts - 1
		try rig.store.saveOutgoing(message)
		await rig.engine.syncNow()
		await rig.transfer.complete(rig.ref(1), status: 503)
		try await eventually("attempt counted") { try rig.store.outgoing(id: uploadId)?.attempts == SyncEngine.maxAttempts }
		await rig.engine.syncNow()

		#expect(try rig.store.outgoing(id: uploadId)?.state == .failed(reason: SyncEngine.uploadFailedReason))
		#expect(await rig.calls("send").isEmpty)
		#expect(await rig.transfer.running().isEmpty, "its parts stop")
	}

	@Test func savingAfterAdvanceKeepsTheUploadProgress() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [25, 25])
		// The first file starts, the second answers 500: the message counts an attempt and is saved.
		await rig.server.failCalls("startUpload", [nil, .server(status: 500, message: nil)])
		await rig.engine.syncNow()

		let stored = try #require(try rig.store.outgoing(id: uploadId))
		#expect(stored.attempts == 1)
		#expect(stored.uploads["a1"]?.serverUploadId != nil, "what the coordinator stored meanwhile is kept")
		#expect(stored.serverDraftId != nil)
	}

	@Test func removedFileOfflineIsRemovedOnlineBeforeSending() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10, 10])
		await rig.engine.syncNow()
		await rig.transfer.complete(rig.ref(uploadId, "a1", 1), status: 200)
		await rig.transfer.complete(rig.ref(uploadId, "a2", 1), status: 200)
		try await eventually("both files complete") { try rig.store.outgoing(id: uploadId)?.hasUnfinishedUploads == false }
		let previous = try #require(try rig.store.outgoing(id: uploadId))
		let removedId = try #require(previous.uploads["a2"]?.completedAttachmentId)

		// The composer opens the message and removes the second file without a connection.
		await rig.engine.pauseUploads(messageId: uploadId)
		await rig.server.setFailure(.offline)
		var edited = previous
		edited.attachments.removeAll { $0.id == "a2" }
		let reconciled = await rig.engine.reconcileUploads(previous: previous, current: edited)
		#expect(reconciled.pendingRemovals == [removedId])
		#expect(reconciled.uploads["a2"] == nil)
		#expect(reconciled.uploads["a1"] != nil)
		try rig.store.saveOutgoing(reconciled)
		await rig.engine.syncNow()
		#expect(await rig.server.sent.isEmpty)

		await rig.server.setFailure(nil)
		await rig.engine.syncNow()
		let calls = await rig.server.composeCalls
		let removal = try #require(calls.firstIndex(of: "remove-attachment \(removedId)"))
		let send = try #require(calls.firstIndex { $0.hasPrefix("send") })
		#expect(removal < send)
		#expect(await rig.server.sent.first?.linked == ["file1.bin"])
	}

	@Test func pendingRemovalThatFailsHoldsTheMessageBack() async throws {
		let rig = try await UploadRig()
		var message = try rig.queue(uploadId, sizes: [])
		message.pendingRemovals = ["att_gone"]
		try rig.store.saveOutgoing(message)
		await rig.server.failCalls("removeDraftAttachment", [.server(status: 500, message: nil)])
		await rig.engine.syncNow()
		#expect(await rig.calls("send").isEmpty)
		#expect(try rig.store.outgoing(id: uploadId)?.pendingRemovals == ["att_gone"])
		#expect(try rig.store.outgoing(id: uploadId)?.attempts == 1)

		await rig.engine.syncNow()
		#expect(await rig.calls("send").count == 1)
		#expect(try rig.store.outgoing(id: uploadId) == nil)
	}

	@Test func discardQueuesServerDraftDeletion() async throws {
		let rig = try await UploadRig()
		let message = try rig.queue(uploadId, sizes: [25])
		await rig.engine.syncNow()
		let draftId = try #require(try rig.store.outgoing(id: uploadId)?.serverDraftId)

		await rig.engine.discardOutgoing(id: uploadId)
		#expect(try rig.store.outgoing(id: uploadId) == nil)
		#expect(!FileManager.default.fileExists(atPath: message.attachments[0].file.path))
		#expect(try rig.store.pendingDraftDeletions() == [draftId])
		#expect(await rig.transfer.running().isEmpty)

		await rig.engine.syncNow()
		#expect(await rig.calls("delete-draft") == ["delete-draft \(draftId)"])
		#expect(try rig.store.pendingDraftDeletions().isEmpty)
		await rig.engine.syncNow()
		#expect(await rig.calls("delete-draft").count == 1)

		// A draft the server no longer has counts as deleted; a server error waits for the next run.
		try rig.store.queueDraftDeletion("msg_gone")
		try rig.store.queueDraftDeletion("msg_later")
		await rig.server.failCalls("deleteDraft", [.notFound, .server(status: 500, message: nil)])
		await rig.engine.syncNow()
		#expect(try rig.store.pendingDraftDeletions() == ["msg_later"])
		await rig.engine.syncNow()
		#expect(try rig.store.pendingDraftDeletions().isEmpty)
	}

	@Test func discardServerDraftClearsTheMessage() async throws {
		let rig = try await UploadRig()
		var message = try rig.queue(uploadId, sizes: [25])
		await rig.engine.syncNow()
		message = try #require(try rig.store.outgoing(id: uploadId))
		message.pendingRemovals = ["att_x"]
		let draftId = try #require(message.serverDraftId)
		// The composer holds the message while it keeps it.
		#expect(await rig.engine.holdOutgoing(id: uploadId))

		let kept = await rig.engine.discardServerDraft(of: message)
		#expect(kept.serverDraftId == nil)
		#expect(kept.uploads.isEmpty)
		#expect(kept.pendingRemovals.isEmpty)
		#expect(kept.attachments == message.attachments)
		// Queued, and sent at once by a pass of its own (council round 3, item 2).
		try await eventually("the draft is deleted") { try rig.store.pendingDraftDeletions().isEmpty }
		#expect(await rig.calls("delete-draft") == ["delete-draft \(draftId)"])
	}

	@Test func outboxDraftIsHiddenFromDrafts() throws {
		let store = try MailStore.inMemory()
		try store.apply(page([
			mail("msg_outbox", direction: "outbound", status: "draft"),
			mail("msg_web", direction: "outbound", status: "draft"),
		]))
		try store.saveOutgoing(outgoing(uploadId, serverDraftId: "msg_outbox"))
		try store.saveOutgoing(outgoing(plainId))
		#expect(try ids(store, .drafts) == ["msg_web"])
	}
}

private let uploadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
private let plainId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

/// An engine with an upload coordinator over a `FakeServer` with parts of 10 bytes.
private struct UploadRig {
	let server = FakeServer()
	let store: MailStore
	let transfer: FakePartTransfer
	let coordinator: LargeUploadCoordinator
	let engine: SyncEngine
	let directory: URL
	private let runner: Task<Void, Never>

	init(isForeground: @escaping @Sendable () -> Bool = { false },
	     freeSpace: @escaping @Sendable (URL) -> Int64? = LargeUploadCoordinator.availableCapacity(at:),
	     retryDelay: Duration = .seconds(30)) async throws {
		await server.setPartSize(10)
		store = try MailStore.inMemory()
		transfer = FakePartTransfer(server: server)
		directory = FileManager.default.temporaryDirectory.appending(path: "engine-uploads-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		coordinator = LargeUploadCoordinator(accountId: "acc", api: server, store: store, transfer: transfer,
			partsDirectory: directory.appending(path: "parts"),
			requestForPart: { draftId, uploadId, part in
				var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draftId)/uploads/\(uploadId)?part=\(part)")!)
				request.httpMethod = "PUT"
				return request
			}, isForeground: isForeground, freeSpace: freeSpace, retryDelay: retryDelay)
		engine = SyncEngine(api: server, store: store, settings: SyncSettings(pageSize: 50), uploads: coordinator, now: { testNow })
		let coordinator = coordinator
		runner = Task { await coordinator.run() }
	}

	/// A queued message without a server draft, with large files of the given sizes, ids `a1`, `a2`, ….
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

	func ref(_ messageId: String, _ attachmentId: String, _ part: Int) -> PartRef {
		PartRef(accountId: "acc", messageId: messageId, attachmentId: attachmentId, part: part)
	}

	func ref(_ part: Int) -> PartRef { ref(uploadId, "a1", part) }

	func calls(_ prefix: String) async -> [String] {
		await server.composeCalls.filter { $0.hasPrefix(prefix) }
	}
}

private func eventually(_ what: String, _ condition: @Sendable () async throws -> Bool) async throws {
	for _ in 0..<400 {
		if try await condition() { return }
		try await Task.sleep(for: .milliseconds(5))
	}
	Issue.record("never happened: \(what)")
}

/// Council review round 1: regressions found by the three reviewers. The steps of
/// `ComposeModel.store(_:)` are replayed on the engine where the composer is part of the path.
extension SyncEngineTests {
	// A (Fable F1, ruling R17): Save as draft after a lost send answer keeps the attempt and its draft.
	@Test func saveAsDraftAfterALostSendAnswerNeverSendsTheMessageASecondTime() async throws {
		let server = FakeServer()
		let store = try MailStore.inMemory()
		let engine = SyncEngine(api: server, store: store, settings: SyncSettings(pageSize: 50), now: { testNow })
		await engine.syncNow()
		let id = plainId
		try store.saveOutgoing(outgoing(id))
		await server.loseNextSendAnswer()
		await engine.syncNow()
		#expect(await server.sent.count == 1)
		#expect(try store.outgoing(id: id)?.sendAttempted == true)

		// Opened from the outbox, closed with "Save as draft" (ComposeModel.store(.draft)).
		#expect(await engine.holdOutgoing(id: id))
		let previous = try #require(try store.outgoing(id: id))
		var current = previous
		current.state = .draft
		current = await engine.reconcileUploads(previous: previous, current: current)
		if current.serverDraftId != nil, previous.serverDraftOwned { current = await engine.discardServerDraft(of: current) }
		try store.updateOutgoing(id: id) { $0 = current }
		await engine.releaseOutgoing(id: id)
		let kept = try #require(try store.outgoing(id: id))
		#expect(kept.sendAttempted, "the note that it may have gone stays")
		#expect(kept.serverDraftId == previous.serverDraftId)

		// Later sent from the composer again (ComposeModel.store(.queued)).
		var again = kept
		again.state = .queued
		again = await engine.reconcileUploads(previous: kept, current: again)
		try store.updateOutgoing(id: id) { $0 = again }
		await engine.noteLocalChange()
		await engine.syncNow()

		#expect(await server.sent.count == 1, "the same mail went out twice")
		#expect(try store.outgoing(id: id)?.state == .failed(reason: SyncEngine.maybeSentReason))
	}

	// C (Fable F3): a complete under way when the message is saved as a draft lands first; nothing
	// of it is written onto the message once it has left its server draft.
	@Test func completeLandingAfterSaveAsDraftNeverSendsTheMailWithoutItsLargeFile() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [25])
		await rig.engine.syncNow()
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2)])
		let engine = rig.engine
		let store = rig.store
		let saving = TaskBox()
		// The user opens the message from the outbox and saves it as a draft while the complete call
		// is with the server. The save is given time to finish before the server answers.
		let server = rig.server
		await rig.server.onComplete {
			await server.onComplete(nil)
			let task = Task {
				_ = await engine.holdOutgoing(id: uploadId)
				guard let previous = try? store.outgoing(id: uploadId) else { return }
				var current = previous
				current.state = .draft
				current = await engine.reconcileUploads(previous: previous, current: current)
				if current.serverDraftId != nil, previous.serverDraftOwned { current = await engine.discardServerDraft(of: current) }
				_ = try? store.updateOutgoing(id: uploadId) { $0 = current }
				await engine.releaseOutgoing(id: uploadId)
			}
			await saving.set(task)
			// Long enough for a save that does not wait for the complete to finish first.
			try? await Task.sleep(for: .milliseconds(200))
		}
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.transfer.complete(rig.ref(2), status: 200)
		try await eventually("part 3 started") { await rig.transfer.started.count == 3 }
		await rig.transfer.complete(rig.ref(3), status: 200)
		try await eventually("the save started") { await saving.task != nil }
		await saving.task?.value
		await rig.coordinator.eventsHandled()

		let draft = try #require(try store.outgoing(id: uploadId))
		#expect(draft.state == .draft)
		#expect(draft.serverDraftId == nil)
		#expect(draft.uploads.isEmpty, "a message without a server draft holds no upload state; found \(draft.uploads)")

		var again = draft
		again.state = .queued
		again = await engine.reconcileUploads(previous: draft, current: again)
		_ = try store.updateOutgoing(id: uploadId) { $0 = again }
		await engine.noteLocalChange()
		await engine.syncNow()
		let sent = await rig.server.sent
		#expect(sent.allSatisfy { $0.linked == ["file1.bin"] }, "the mail went out without its large file: \(sent)")
	}

	// D (Sol F1, ruling R18): a finished file missing from the draft stops the send; the files stay.
	@Test func aCompletedFileMissingFromTheDraftIsNotSentWithout() async throws {
		let rig = try await UploadRig()
		let original = try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendOutgoingNow()
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.coordinator.eventsHandled()
		let stored = try #require(try rig.store.outgoing(id: uploadId))
		let draftId = try #require(stored.serverDraftId)
		let completed = try #require(stored.uploads["a1"]?.completedAttachmentId)
		try await rig.server.removeDraftAttachment(draftId: draftId, attachmentId: completed)

		await rig.engine.sendOutgoingNow()

		#expect(await rig.server.sent.isEmpty, "not sent until the missing file is back on the draft")
		let failed = try #require(try rig.store.outgoing(id: uploadId))
		#expect(failed.state == .failed(reason: SyncEngine.fileMissingOnDraftReason))
		#expect(FileManager.default.fileExists(atPath: original.attachments[0].file.path))
		// "Try again" uploads the missing file again and then sends it.
		#expect(try rig.store.retryOutgoing(id: uploadId))
		await rig.engine.sendOutgoingNow()
		try await eventually("the file goes up again") { await rig.transfer.running().contains(rig.ref(1)) }
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.coordinator.eventsHandled()
		await rig.engine.sendOutgoingNow()
		#expect(await rig.server.sent.map(\.linked) == [["file1.bin"]])
	}

	// G (Sol F4): a part the server refuses fails the message once its event is handled.
	@Test func aRefusedPartReachesTheOutboxAtOnce() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendWhenUploadsFinish()
		await rig.engine.sendOutgoingNow()
		await rig.transfer.complete(rig.ref(1), status: 413)
		await rig.coordinator.eventsHandled()
		let row = try #require(try rig.store.outgoing(id: uploadId))
		#expect(row.state == .failed(reason: "413"), "the refusal is visible once its event was handled: \(row.state)")
	}

	// H (Sol F3): a complete that fails for a while is tried again by the wake itself.
	@Test func aFailingFinalCompleteDoesNotStrandTheUploadAfterAWake() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendWhenUploadsFinish()
		await rig.engine.sendOutgoingNow()
		let refusal = APIError.server(status: 500, message: "Complete temporarily unavailable")
		await rig.server.failCalls("completeUpload", Array(repeating: refusal, count: 3))
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.coordinator.eventsHandled()

		await rig.engine.sendAfterUploadEvents()

		let row = try rig.store.outgoing(id: uploadId)
		let active = await rig.transfer.running()
		let sent = await rig.server.sent
		#expect(!sent.isEmpty || !active.isEmpty || row?.state != .queued,
		        "a wake leaves recovery work or a failure: state=\(String(describing: row?.state)), attempts=\(row?.attempts ?? -1)")
	}

	// H: a complete that keeps failing ends in a failure the user can try again.
	@Test func aCompleteThatKeepsFailingFailsTheMessageWithARetry() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendWhenUploadsFinish()
		await rig.engine.sendOutgoingNow()
		await rig.server.failCalls("completeUpload", Array(repeating: APIError.server(status: 503, message: nil), count: 20))
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.coordinator.eventsHandled()
		for _ in 0..<3 { await rig.engine.sendAfterUploadEvents() }
		let row = try #require(try rig.store.outgoing(id: uploadId))
		guard case .failed = row.state else { Issue.record("still \(row.state) after \(row.attempts) attempts"); return }
		#expect(!row.mustBeSentAsNew)
	}

	// M (Fable F4, ruling R15): scattered part errors in a long upload never add up to a failure.
	@Test func fiveScatteredPartErrorsInALongUploadDoNotStopIt() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [400]) // 40 parts
		await rig.engine.syncNow()
		var failures = 0
		var next = 1
		// Every sixth part answers 503 once and then goes up; all others go up at once.
		while next <= 40, try rig.store.outgoing(id: uploadId)?.state == .queued {
			let part = next
			try await eventually("part \(part) started") { await rig.transfer.started.contains(rig.ref(part)) }
			if part % 6 == 0 {
				failures += 1
				await rig.transfer.complete(rig.ref(part), status: 503)
				await rig.coordinator.eventsHandled()
				guard try rig.store.outgoing(id: uploadId)?.state == .queued else { break }
				try await eventually("part \(part) started again") { await rig.transfer.started.filter { $0 == rig.ref(part) }.count >= 2 }
			}
			await rig.transfer.complete(rig.ref(part), status: 200)
			await rig.coordinator.eventsHandled()
			next += 1
		}
		let message = try rig.store.outgoing(id: uploadId)
		let up = message?.uploads["a1"]?.uploaded.count ?? 0
		#expect(failures == 6)
		#expect(message == nil || message?.state == .queued, "stopped after \(failures) scattered 503s with \(up) of 40 parts up: \(String(describing: message?.state))")
	}

	// P (Fable F5): on screen, free space that cannot be told is not "no space".
	@Test func unknownFreeSpaceOnScreenDoesNotFailTheMessageForSpace() async throws {
		let rig = try await UploadRig(isForeground: { true }, freeSpace: { _ in nil })
		try rig.queue(uploadId, sizes: [25])
		await rig.engine.syncNow()
		#expect(try rig.store.outgoing(id: uploadId)?.state == .queued)
		#expect(await rig.transfer.started == [rig.ref(1), rig.ref(2)], "the background window is used")
	}

	// N (Sol F5): discarding after the answer of the draft's creation was lost still removes the draft.
	@Test func discardAfterALostCreateAnswerRemovesTheDraft() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10])
		await rig.server.loseNextDraftAnswer()
		await rig.engine.sendOutgoingNow()
		#expect(await rig.server.draftCount == 1)
		#expect(try rig.store.outgoing(id: uploadId)?.serverDraftId == nil)

		await rig.engine.discardOutgoing(id: uploadId)
		await rig.engine.sendOutgoingNow()

		#expect(await rig.server.draftCount == 0, "discard cleans up the draft even when its creation had no answer")
		#expect(try rig.store.pendingDraftDeletions().isEmpty)
	}

	// O (Fable F8, ruling R17): throwing away a message opened from the web's Drafts keeps that draft.
	@Test func discardingAMessageMadeFromAServerDraftKeepsThatDraft() async throws {
		let rig = try await UploadRig()
		await rig.server.addDraft(id: "msg_written_on_the_web")
		try rig.store.saveOutgoing(outgoing(uploadId, state: .draft, serverDraftId: "msg_written_on_the_web"))
		#expect(try rig.store.outgoing(id: uploadId)?.serverDraftOwned == false)
		await rig.engine.discardOutgoing(id: uploadId)
		await rig.engine.syncNow()
		#expect(await rig.server.draftCount == 1, "the draft written on the web is gone from the server")
	}
}

/// Holds a task made inside a hook, so the test can wait for it.
private actor TaskBox {
	private(set) var task: Task<Void, Never>?
	func set(_ task: Task<Void, Never>) { self.task = task }
}

/// Council review round 2: the repros of Claude Fable (`r2…`) and Sol (`round2…`), by item of the findings.
extension SyncEngineTests {
	// Item 1 (Fable F1): closing an unchanged outbox message (ruling R16) only releases it; its upload goes on.
	@Test func r2ClosingAnUnchangedUploadingMessageLetsItsUploadGoOn() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [25])
		await rig.engine.sendWhenUploadsFinish()
		await rig.engine.syncNow()
		#expect(await rig.transfer.running() == [rig.ref(1), rig.ref(2)])

		// ComposeModel.load() of .outgoing, then Cancel without a change: hold, then release. Nothing else is called.
		#expect(await rig.engine.holdOutgoing(id: uploadId))
		await rig.engine.releaseOutgoing(id: uploadId)
		await rig.coordinator.eventsHandled()
		try await Task.sleep(for: .milliseconds(300))
		await rig.coordinator.eventsHandled()

		#expect(try rig.store.outgoing(id: uploadId)?.state == .queued)
		let running = await rig.transfer.running()
		#expect(!running.isEmpty, "the message is back in the outbox, queued, but no part of it is on its way: \(running)")
		// A background wake's own resume does not skip it either.
		await rig.coordinator.resume()
		#expect(!(await rig.transfer.running()).isEmpty, "resume() does not start it either")
	}

	// Item 1 (Sol F4): the same with one part; the outbox pass the release starts brings it back.
	@Test func round2ClosingUnchangedRestartsThePausedUpload() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendWhenUploadsFinish()
		await rig.engine.sendOutgoingNow()
		#expect(await rig.transfer.running() == [rig.ref(1)])

		_ = await rig.engine.holdOutgoing(id: uploadId)
		await rig.coordinator.eventsHandled()
		#expect(await rig.transfer.running().isEmpty)
		await rig.engine.releaseOutgoing(id: uploadId)

		try await eventually("an unchanged close lets the part go again") { await rig.transfer.running() == [rig.ref(1)] }
		#expect(try rig.store.outgoing(id: uploadId)?.state == .queued)
	}

	// Item 3 (Sol F5): a refusal of a file removed in the composer, reported late, leaves the edited message alone.
	@Test func round2LateRefusalOfRemovedFileLeavesTheEditedMessage() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10, 10])
		await rig.engine.sendWhenUploadsFinish()
		await rig.engine.sendOutgoingNow()
		_ = await rig.engine.holdOutgoing(id: uploadId)
		await rig.coordinator.eventsHandled()
		let previous = try #require(try rig.store.outgoing(id: uploadId))
		var edited = previous
		edited.attachments.removeFirst()
		edited = await rig.engine.reconcileUploads(previous: previous, current: edited)
		_ = try rig.store.updateOutgoing(id: uploadId) { $0 = edited }
		await rig.engine.releaseOutgoing(id: uploadId)

		// The transfer reports the refusal issued before the edit only now.
		await rig.coordinator.handle(.finished(rig.ref(1), status: 413, error: nil))
		let fresh = try #require(try rig.store.outgoing(id: uploadId))
		#expect(fresh.attachments.map(\.id) == ["a2"])
		#expect(fresh.state == .queued, "late refusal of a1 changed the state of the edited message: \(fresh.state)")
	}

	// Item 4 (Sol F3): a complete that fails once on screen, with no part left to end, is tried again by itself.
	@Test func round2ForegroundFinalCompleteFailureIsTriedAgain() async throws {
		let rig = try await UploadRig(isForeground: { true }, freeSpace: { _ in 1_000_000_000 }, retryDelay: .milliseconds(20))
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendWhenUploadsFinish()
		await rig.engine.sendOutgoingNow()
		await rig.server.failCalls("completeUpload", [.server(status: 503, message: nil)])
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.coordinator.eventsHandled()

		try await eventually("the complete is tried again and the message goes") { await !rig.server.sent.isEmpty }
		#expect(await rig.calls("complete-upload").count == 2)
		#expect(try rig.store.outgoing(id: uploadId) == nil)
	}

	// Item 4 (Sol F3): in a wake, a complete that keeps failing uses up its attempts and says so.
	@Test func round2WakeEndsWithTheFailureOfAPersistentlyFailingComplete() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendWhenUploadsFinish()
		await rig.engine.sendOutgoingNow()
		await rig.transfer.dropAnswer(rig.ref(1))
		// The part's success is already recorded.
		_ = try rig.store.updateOutgoing(id: uploadId) { $0.uploads["a1"]?.uploaded.insert(1) }
		await rig.server.failCalls("completeUpload", Array(repeating: .server(status: 503, message: nil), count: 10))

		await rig.engine.sendAfterUploadEvents()

		let row = try #require(try rig.store.outgoing(id: uploadId))
		let active = await rig.transfer.running()
		let completeCalls = await rig.calls("complete-upload")
		#expect(row.state != .queued || !active.isEmpty,
		        "wake left queued with \(row.attempts) attempts, \(completeCalls.count) complete calls, and no active parts")
	}

	// Item 8 (Fable F3): an empty file is no longer always inline, so it cannot be the eleventh inline file.
	@Test func r2AnEmptyFileDoesNotPushTheInlineFilesPastTheirCount() throws {
		let inline = (0..<LargeFilePolicy.maxInlineCount).map { index in
			OutgoingAttachment(id: "inline-\(index)", filename: "inline-\(index).txt", type: "text/plain", file: URL(fileURLWithPath: "/tmp/inline-\(index).txt"), size: 1)
		}
		let outcome = Result { try LargeFilePolicy.classify(size: 0, existing: inline) }
		let inlineAfter = inline.count + ((try? outcome.get()) == false ? 1 : 0)
		#expect(inlineAfter <= LargeFilePolicy.maxInlineCount, "classify took an 11th inline file: \(outcome)")
	}

	// Item 8 (Sol F6): an empty file already stored in an outbox message fails it with a reason; nothing is lost.
	@Test func r2AStoredEmptyFileFailsTheMessageAndKeepsIt() async throws {
		let rig = try await UploadRig()
		let empty = rig.directory.appending(path: "empty.bin")
		try Data().write(to: empty)
		try rig.store.saveOutgoing(outgoing(uploadId, subject: "Empty", attachments: [
			OutgoingAttachment(id: "a1", filename: "empty.bin", type: "application/octet-stream", file: empty, size: 0),
		]))

		await rig.engine.sendOutgoingNow()

		let row = try #require(try rig.store.outgoing(id: uploadId))
		#expect(row.state == .failed(reason: SyncEngine.emptyFileReason))
		#expect(row.attachments.map(\.filename) == ["empty.bin"])
		#expect(FileManager.default.fileExists(atPath: empty.path))
		#expect(await rig.server.sent.isEmpty)
		#expect(await rig.server.draftCount == 0, "nothing was asked of the server")
	}

	// Item 9 (Fable F2): a message made from a draft of the web's Drafts list put its large file on that
	// draft. Thrown away on the phone, the draft stays (ruling R17), but without the phone's file.
	@Test func r2DiscardingAMessageMadeFromAServerDraftTakesItsFilesOffThatDraft() async throws {
		let rig = try await UploadRig()
		let web = "msg_written_on_the_web"
		await rig.server.addDraft(id: web)
		let file = rig.directory.appending(path: "big.bin")
		try Data(repeating: 7, count: 10).write(to: file)
		try rig.store.saveOutgoing(outgoing(uploadId, subject: "Large", attachments: [
			OutgoingAttachment(id: "a1", filename: "big.bin", type: "application/octet-stream", file: file, size: 10, large: true),
		], serverDraftId: web))
		#expect(try rig.store.outgoing(id: uploadId)?.serverDraftOwned == false)
		// The send itself does not go through, so the message stays in the outbox with its file on the draft.
		await rig.server.refuseSend(subject: "Large", with: .server(status: 503, message: nil))
		await rig.engine.sendOutgoingNow()
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.coordinator.eventsHandled()
		#expect(await rig.server.draftFiles[web]?.map(\.filename) == ["big.bin"])

		// The user opens it from the outbox and taps Discard (ComposeModel.discard -> discardOutgoing).
		await rig.engine.discardOutgoing(id: uploadId)
		await rig.engine.syncNow()

		#expect(try rig.store.outgoing(id: uploadId) == nil)
		#expect(!FileManager.default.fileExists(atPath: file.path))
		#expect(await rig.server.draftCount == 1)
		let left = await rig.server.draftFiles[web]?.map(\.filename) ?? []
		#expect(left.isEmpty, "the discarded message's file is still on the web's draft and goes out when that draft is sent: \(left)")
	}

	// Item 9 (Fable F2b): the same with the upload still under way: it is abandoned.
	@Test func r2DiscardingAMessageMadeFromAServerDraftAbandonsItsUnfinishedUpload() async throws {
		let rig = try await UploadRig()
		let web = "msg_written_on_the_web"
		await rig.server.addDraft(id: web)
		let file = rig.directory.appending(path: "big.bin")
		try Data(repeating: 7, count: 25).write(to: file)
		try rig.store.saveOutgoing(outgoing(uploadId, subject: "Large", attachments: [
			OutgoingAttachment(id: "a1", filename: "big.bin", type: "application/octet-stream", file: file, size: 25, large: true),
		], serverDraftId: web))
		await rig.engine.sendOutgoingNow()
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.coordinator.eventsHandled()
		#expect(await rig.server.uploads.count == 1)

		await rig.engine.discardOutgoing(id: uploadId)
		await rig.engine.syncNow()

		#expect(await rig.server.uploads.isEmpty, "the unfinished upload of the discarded message is left on the web's draft")
	}

	// Item 9: thrown away offline, the files are taken off the web's draft once there is a network.
	@Test func r2FilesOfADiscardedMessageLeaveTheServerDraftOnceOnline() async throws {
		let rig = try await UploadRig()
		let web = "msg_written_on_the_web"
		await rig.server.addDraft(id: web)
		let file = rig.directory.appending(path: "big.bin")
		try Data(repeating: 7, count: 10).write(to: file)
		try rig.store.saveOutgoing(outgoing(uploadId, subject: "Large", attachments: [
			OutgoingAttachment(id: "a1", filename: "big.bin", type: "application/octet-stream", file: file, size: 10, large: true),
		], serverDraftId: web))
		await rig.server.refuseSend(subject: "Large", with: .server(status: 503, message: nil))
		await rig.engine.sendOutgoingNow()
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.coordinator.eventsHandled()

		await rig.server.setFailure(.offline)
		await rig.engine.discardOutgoing(id: uploadId)
		await rig.engine.syncNow()
		#expect(await rig.server.draftFiles[web]?.map(\.filename) == ["big.bin"])

		await rig.server.setFailure(nil)
		await rig.engine.syncNow()
		#expect(await rig.server.draftFiles[web]?.isEmpty == true)
		#expect(await rig.server.draftCount == 1, "the web's draft stays")
	}

	// Item 5: a message kept as a draft gives up its server draft, and its part files go with it.
	@Test func r2SavingAsDraftDeletesThePartFiles() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [25])
		await rig.engine.sendOutgoingNow()
		let parts = rig.directory.appending(path: "parts/\(uploadId)", directoryHint: .isDirectory)
		#expect(FileManager.default.fileExists(atPath: parts.path), "parts were cut for the upload")
		// The composer holds the message while it keeps it as a draft.
		#expect(await rig.engine.holdOutgoing(id: uploadId))

		let row = try #require(try rig.store.outgoing(id: uploadId))
		_ = await rig.engine.discardServerDraft(of: row)

		#expect(!FileManager.default.fileExists(atPath: parts.path))
	}
}

/// Council review round 3: Sol's repros (`round3…`), by item of the findings.
extension SyncEngineTests {
	// Item 2 (Sol F1): a web draft with a discarded file still to be taken off is not sent.
	@Test func round3DiscardedFileCannotRideAlongWhenItsCleanupFails() async throws {
		let rig = try await UploadRig()
		let web = "web-draft"
		await rig.server.addDraft(id: web)
		let old = try rig.queue(uploadId, sizes: [10])
		try rig.store.updateOutgoing(id: old.id) { $0.serverDraftId = web }
		await rig.engine.sendOutgoingNow()
		await rig.transfer.complete(rig.ref(1), status: 200)
		await rig.coordinator.eventsHandled()
		#expect(await rig.server.draftFiles[web]?.map(\.filename) == ["file1.bin"])

		// The removal fails, also in the pass the discard starts by itself (round 4, item 2).
		await rig.server.failCalls("removeDraftAttachment", [.server(status: 503, message: nil), .server(status: 503, message: nil)])
		await rig.engine.discardOutgoing(id: old.id)
		try await eventually("the pass after the discard tried the removal") { await rig.calls("remove-attachment").count == 1 }
		#expect(try rig.store.pendingDraftFileRemovals().count == 1)
		try rig.store.saveOutgoing(outgoing(plainId, subject: "Reopened web draft", serverDraftId: web))

		await rig.engine.sendOutgoingNow()

		let sent = await rig.server.sent
		let queued = try rig.store.outgoing(id: plainId)
		#expect(sent.allSatisfy { $0.linked.isEmpty }, "discarded file was sent: \(sent.map(\.linked))")
		#expect(sent.count == 1 || queued?.state == .queued)
	}

	// Item 1 (Sol F2): a start throttled inside an outbox pass goes again by itself.
	@Test func round3ForegroundOutboxStartRetriesWithoutAnotherTrigger() async throws {
		let rig = try await UploadRig(retryDelay: .milliseconds(10))
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendWhenUploadsFinish()
		await rig.server.failCalls("startUpload", [.rateLimited(retryAfter: 1)])

		await rig.engine.syncNow()
		try await Task.sleep(for: .milliseconds(250))

		let calls = await rig.calls("start-upload")
		let running = await rig.transfer.running()
		let row = try rig.store.outgoing(id: uploadId)
		#expect(calls.count == 2 && running.count == 1, "state = \(String(describing: row?.state)), attempts = \(row?.attempts ?? -1), start calls = \(calls.count), running parts = \(running.count)")
	}

	// Item 1 (Sol F2): a complete failed inside an outbox pass goes again by itself.
	@Test func round3ForegroundOutboxCompleteRetriesWithoutAnotherTrigger() async throws {
		let rig = try await UploadRig(retryDelay: .milliseconds(10))
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendOutgoingNow()
		await rig.transfer.dropAnswer(rig.ref(1))
		try rig.store.updateOutgoing(id: uploadId) { $0.uploads["a1"]?.uploaded.insert(1) }
		await rig.engine.sendWhenUploadsFinish()
		await rig.server.failCalls("completeUpload", [.server(status: 503, message: nil)])

		await rig.engine.syncNow()
		try await Task.sleep(for: .milliseconds(250))

		let calls = await rig.calls("complete-upload")
		let sent = await rig.server.sent
		let progress = await rig.coordinator.progress(messageId: uploadId)
		#expect(calls.count == 2 && sent.count == 1, "complete calls = \(calls.count), sent = \(sent.count), upload progress = \(progress)")
	}

	// Item 3 (Sol F3): a relaunch check whose settle failed stays due.
	@Test func round3RelaunchCheckRemainsDueWhenReplacingAnExpiredUploadFails() async throws {
		let rig = try await UploadRig(retryDelay: .seconds(30))
		try rig.queue(uploadId, sizes: [10])
		let web = "web-draft"
		await rig.server.addDraft(id: web)
		try rig.store.updateOutgoing(id: uploadId) {
			$0.serverDraftId = web
			$0.uploads["a1"] = UploadState(serverUploadId: "expired", partSize: 10, parts: 1)
		}
		await rig.server.failCalls("draft", [.offline])

		await rig.coordinator.resume() // Start returns a new id. The draft lookup to settle the old id fails.
		await rig.coordinator.resume() // Back online.

		let state = try rig.store.outgoing(id: uploadId)?.uploads["a1"]
		let calls = await rig.calls("start-upload")
		#expect(state?.serverUploadId != "expired", "expired upload still in the store after \(calls.count) start call(s)")
	}

	// Item 2: Save as draft gives up the server draft, and its deletion goes at once, not with the next sync.
	@Test func r3SavingAsDraftDeletesTheServerDraftAtOnce() async throws {
		let rig = try await UploadRig()
		try rig.queue(uploadId, sizes: [10])
		await rig.engine.sendOutgoingNow()
		#expect(await rig.server.draftCount == 1)
		// The composer holds the message while it keeps it as a draft.
		#expect(await rig.engine.holdOutgoing(id: uploadId))
		let row = try #require(try rig.store.outgoing(id: uploadId))
		_ = await rig.engine.discardServerDraft(of: row)
		try await eventually("the draft is deleted without another sync") { await rig.server.draftCount == 0 }
	}
}
