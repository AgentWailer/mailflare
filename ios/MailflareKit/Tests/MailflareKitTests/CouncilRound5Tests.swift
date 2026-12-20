import Foundation
import Testing
@testable import MailflareKit

/// Council review round 5 (GPT Sol & Claude Fable): holds apply to the whole account across
/// sessions, reloads and notification passes, not only to the engine instance that took the hold.
@Suite struct CouncilRound5Tests {
	private static let msgId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"

	private func makeDirectory() throws -> URL {
		let dir = FileManager.default.temporaryDirectory.appending(path: "r5-\(UUID().uuidString)")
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

	private func seedQueuedWithCompletedLargeFile(in store: MailStore, server: FakeServer, directory: URL) async throws -> OutgoingMessage {
		let file = directory.appending(path: "video.mov")
		try Data(repeating: 0x2A, count: 20).write(to: file)
		let attachment = OutgoingAttachment(id: "a1", filename: "video.mov", type: "video/quicktime", file: file, size: 20, large: true)
		var message = outgoing(Self.msgId, subject: "Original", attachments: [attachment])
		let draftId = try await server.createDraft(message.payload, requestId: Self.msgId)
		let started = try await server.startUpload(draftId: draftId, name: attachment.filename, size: attachment.size, contentType: attachment.type, fingerprint: "ios:\(Self.msgId):a1")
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

	/// GPT round 5: switching A -> B -> A while A's composer still holds/saves `m1` opens a second
	/// SyncEngine and LargeUploadCoordinator for A. That second session must respect the hold and
	/// never send or upload `m1` until A's composer has finished.
	@Test func a_secondSessionForSameAccountRespectsHoldAndDoesNotSend() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let first = try makeSession(userId: "acc-a", directory: directory, server: server)
		defer { first.runner.cancel(); try? first.store.close() }
		let stored = try await seedQueuedWithCompletedLargeFile(in: first.store, server: server, directory: directory)

		// Composer 1 on session 1 holds the message while editing / leaving.
		#expect(await first.engine.holdOutgoing(id: stored.id))

		// Account switches away and right back: a second store, coordinator and engine open for acc-a.
		let second = try makeSession(userId: "acc-a", directory: directory, server: server)
		defer { second.runner.cancel(); try? second.store.close() }

		await second.coordinator.resume()
		await second.engine.sendOutgoingNow()

		#expect(await server.sent.isEmpty, "second session for the same account sent a message held by the first session's composer")
		#expect(try second.store.outgoing(id: stored.id)?.state == .queued)

		// Composer 1 finishes saving as draft without the removed file, then releases its hold.
		try first.store.updateOutgoing(id: stored.id) {
			$0.state = .draft
			$0.attachments = []
			$0.uploads = [:]
		}
		await first.engine.releaseOutgoing(id: stored.id)

		await second.engine.sendOutgoingNow()
		#expect(await server.sent.isEmpty)
		let finalRow = try #require(try second.store.outgoing(id: stored.id))
		#expect(finalRow.state == .draft)
		#expect(finalRow.attachments.isEmpty)
	}

	/// Reloading a session (`reloadSession` / `replaceAccessKey`) makes a new SyncEngine on the same
	/// MailStore. The new engine must still see holds taken through the previous engine.
	@Test func b_secondEngineOnSameStoreRespectsHold() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let store = try MailStore.inMemory()
		let stored = try await seedQueuedWithCompletedLargeFile(in: store, server: server, directory: directory)
		let firstEngine = SyncEngine(api: server, store: store, now: { testNow })
		#expect(await firstEngine.holdOutgoing(id: stored.id))

		let secondEngine = SyncEngine(api: server, store: store, now: { testNow })
		await secondEngine.sendOutgoingNow()

		#expect(await server.sent.isEmpty, "a rebuilt engine on the same store sent a message held by the previous engine")
		#expect(try store.outgoing(id: stored.id) != nil)
	}

	/// A second upload coordinator for the same account must not start parts for a held message.
	@Test func c_secondCoordinatorForSameAccountDoesNotUploadHeldMessage() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let first = try makeSession(userId: "acc-u", directory: directory, server: server)
		defer { first.runner.cancel(); try? first.store.close() }
		let file = directory.appending(path: "big.bin")
		try Data(repeating: 0x33, count: 20).write(to: file)
		let att = OutgoingAttachment(id: "a1", filename: "big.bin", type: "application/octet-stream", file: file, size: 20, large: true)
		var message = outgoing(Self.msgId, subject: "Uploading", attachments: [att])
		message.serverDraftId = try await server.createDraft(message.payload, requestId: Self.msgId)
		message.serverDraftOwned = true
		try first.store.saveOutgoing(message)

		#expect(await first.engine.holdOutgoing(id: message.id))

		let second = try makeSession(userId: "acc-u", directory: directory, server: server)
		defer { second.runner.cancel(); try? second.store.close() }

		await second.coordinator.resume()
		#expect(await second.transfer.started.isEmpty, "second coordinator started parts for a message held by the first session")
		#expect(await server.composeCalls.filter { $0.hasPrefix("start-upload") }.isEmpty)
	}

	/// A hold kept after a failed save protects the message even after the first store closes and
	/// a new session opens for the same account, until a later composer saves or discards it.
	@Test func d_failedSaveHoldSurvivesStoreCloseAndNewSessionUntilLaterComposerSaves() async throws {
		let directory = try makeDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let server = FakeServer()
		await server.setPartSize(10)

		let first = try makeSession(userId: "acc-f", directory: directory, server: server)
		let stored = try await seedQueuedWithCompletedLargeFile(in: first.store, server: server, directory: directory)
		#expect(await first.engine.holdOutgoing(id: stored.id))
		// Composer closed after its draft write failed: moves hold to failedSaves and closes first store.
		await first.engine.keepHeldAfterFailedSave(id: stored.id)
		first.runner.cancel()
		try first.store.close()

		// User switches back to acc-f: a brand-new store & engine open for the same folder.
		let second = try makeSession(userId: "acc-f", directory: directory, server: server)
		defer { second.runner.cancel(); try? second.store.close() }

		await second.engine.sendOutgoingNow()
		#expect(await server.sent.isEmpty, "new session sent a message whose previous composer failed to save edits")
		#expect(try second.store.outgoing(id: stored.id) != nil)

		// Opening and closing unchanged must NOT clear the failed-save hold.
		#expect(await second.engine.holdOutgoing(id: stored.id))
		await second.engine.releaseOutgoing(id: stored.id)
		await second.engine.sendOutgoingNow()
		#expect(await server.sent.isEmpty, "closing unchanged must not clear a failed-save hold")

		// Explicitly saving/sending in a later composer clears the failed-save hold and lets the message go.
		#expect(await second.engine.holdOutgoing(id: stored.id))
		try second.store.updateOutgoing(id: stored.id) {
			$0.subject = "Fixed"
			$0.attachments = []
			$0.uploads = [:]
		}
		second.store.holds.clearFailedSave(stored.id)
		await second.engine.releaseOutgoing(id: stored.id)
		await second.engine.sendOutgoingNow()
		#expect(await server.sent.count == 1)
	}
}
