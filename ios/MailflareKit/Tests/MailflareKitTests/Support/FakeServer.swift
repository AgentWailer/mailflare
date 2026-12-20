import Foundation
@testable import MailflareKit

/// A small model of the server's side of the sync contract: mailboxes, messages and a change log.
actor FakeServer: MailAPI {
	struct Change { let seq: Int; let mailboxId: String; let messageId: String }

	var messages: [String: MessageRow] = [:]
	var readable: Set<String> = ["box"]
	var log: [Change] = []
	var nextSeq = 1
	/// Entries below this sequence number have been pruned.
	var prunedBelow = 0
	let now: Date

	// What a test can make go wrong.
	var failure: APIError?
	var failSyncAfterCalls: Int?
	var failingBodies: Set<String> = []
	var beforeSyncAnswer: (@Sendable (Int) async -> Void)?

	// What a test can check afterwards.
	private(set) var syncCursors: [String?] = []
	private(set) var bodyRequests: [String] = []
	private(set) var attachmentRequests: [String] = []
	var attachments: [String: [AttachmentInfo]] = [:]

	func attach(_ attachment: AttachmentInfo) { attachments[attachment.messageId, default: []].append(attachment) }
	private(set) var maxConcurrentBodies = 0
	private var concurrentBodies = 0

	init(now: Date = testNow) { self.now = now }

	func setFailure(_ failure: APIError?) { self.failure = failure }
	func failSync(afterCalls count: Int?) { failSyncAfterCalls = count }
	func failBodies(_ ids: Set<String>) { failingBodies = ids }
	func onSyncAnswer(_ hook: (@Sendable (Int) async -> Void)?) { beforeSyncAnswer = hook }
	func setReadable(_ ids: Set<String>) { readable = ids }
	func prune() { prunedBelow = nextSeq; log.removeAll() }
	func forgetCalls() { syncCursors = []; bodyRequests = []; attachmentRequests = []; actionCalls = []; composeCalls = [] }

	func put(_ row: MessageRow) {
		messages[row.id] = row
		record(row)
	}

	func put(_ rows: [MessageRow]) { rows.forEach(put) }

	func remove(_ id: String) {
		guard let row = messages.removeValue(forKey: id) else { return }
		record(row)
	}

	private func record(_ row: MessageRow) {
		log.append(Change(seq: nextSeq, mailboxId: row.mailboxId ?? "", messageId: row.id))
		nextSeq += 1
	}

	private func window(days: Int) -> [MessageRow] {
		let start = now.addingTimeInterval(-Double(days) * 86_400)
		return messages.values
			.filter { readable.contains($0.mailboxId ?? "") && $0.createdAt >= start }
			.sorted { ($0.createdAt, $0.id) > ($1.createdAt, $1.id) }
	}

	func sync(cursor: String?, days: Int, limit: Int) async throws -> SyncPage {
		syncCursors.append(cursor)
		if let failure { throw failure }
		if let failSyncAfterCalls, syncCursors.count > failSyncAfterCalls { throw APIError.server(status: 500, message: "interrupted") }
		await beforeSyncAnswer?(syncCursors.count)
		let mailboxIds = readable.sorted()
		let reset = SyncPage(cursor: "", more: false, reset: true, mailboxIds: mailboxIds)

		guard let cursor else { return backfill(seq: nextSeq - 1, days: days, offset: 0, limit: limit) }
		let parts = cursor.split(separator: "|").map(String.init)
		guard parts.count == 3, let seq = Int(parts[0]), let cursorDays = Int(parts[1]), let offset = Int(parts[2]) else { return reset }
		if cursorDays != days || seq < prunedBelow - 1 || seq > nextSeq - 1 { return reset }
		if offset >= 0 { return backfill(seq: seq, days: days, offset: offset, limit: limit) }

		var ids: [String] = []
		var last = seq
		var cut = false
		for change in log where change.seq > seq {
			if readable.contains(change.mailboxId), !ids.contains(change.messageId) {
				if ids.count >= limit { cut = true; break }
				ids.append(change.messageId)
			}
			last = change.seq
		}
		let rows = ids.compactMap { messages[$0] }.filter { readable.contains($0.mailboxId ?? "") }
		let found = Set(rows.map(\.id))
		return SyncPage(cursor: "\(last)|\(days)|-1", more: cut, mailboxIds: mailboxIds, messages: rows, removed: ids.filter { !found.contains($0) })
	}

	private func backfill(seq: Int, days: Int, offset: Int, limit: Int) -> SyncPage {
		let all = window(days: days)
		let rows = Array(all.dropFirst(offset).prefix(limit))
		let done = rows.count < limit
		return SyncPage(cursor: "\(seq)|\(days)|\(done ? -1 : offset + limit)", more: true, mailboxIds: readable.sorted(), messages: rows)
	}

	func message(id: String) async throws -> MessageDetail {
		bodyRequests.append(id)
		concurrentBodies += 1
		maxConcurrentBodies = max(maxConcurrentBodies, concurrentBodies)
		defer { concurrentBodies -= 1 }
		await Task.yield()
		if let failure { throw failure }
		if failingBodies.contains(id) { throw APIError.server(status: 500, message: nil) }
		guard let row = messages[id], readable.contains(row.mailboxId ?? "") else { throw APIError.notFound }
		return MessageDetail(message: row, body: MessageBody(textBody: "Body of \(id)", htmlBody: nil), attachments: attachments[id] ?? [])
	}

	func attachment(messageId: String, attachmentId: String, filename: String) async throws -> URL {
		attachmentRequests.append(attachmentId)
		if let failure { throw failure }
		let url = FileManager.default.temporaryDirectory.appending(path: "fake-\(UUID().uuidString)")
		try Data("bytes of \(attachmentId)".utf8).write(to: url)
		return url
	}

	// Actions: applied to the model and logged, as the server does.
	private(set) var actionCalls: [String] = []
	/// Errors to answer the next action calls with, in order; nil lets a call through.
	var actionFailures: [APIError?] = []
	func failActions(_ failures: [APIError?]) { actionFailures = failures }

	private func act(_ name: String, _ ids: [String], _ change: (inout MessageRow) -> Void) throws {
		actionCalls.append("\(name) \(ids.joined(separator: ","))")
		if let failure { throw failure }
		if !actionFailures.isEmpty, let failure = actionFailures.removeFirst() { throw failure }
		for id in ids {
			guard var row = messages[id] else { continue }
			change(&row)
			put(row)
		}
	}

	func bulk(action: String, messageIds: [String], folderId: String?) async throws {
		if action == "delete" {
			actionCalls.append("delete \(messageIds.joined(separator: ","))")
			if let failure { throw failure }
			if !actionFailures.isEmpty, let failure = actionFailures.removeFirst() { throw failure }
			messageIds.forEach(remove)
			return
		}
		try act(action + (folderId.map { ":\($0)" } ?? ""), messageIds) { row in
			switch action {
			case "archive": row.status = "archived"; row.folderId = nil
			case "trash": row.status = "trash"; row.folderId = nil
			case "spam": row.status = "spam"; row.folderId = nil
			case "inbox": row.status = "received"; row.folderId = nil; row.category = "primary"
			case "folder": row.status = "received"; row.folderId = folderId
			case "read": row.read = true
			case "unread": row.read = false
			default: break
			}
		}
	}

	func star(messageId: String, starred: Bool) async throws {
		guard messages[messageId] != nil || failure != nil || !actionFailures.isEmpty else {
			actionCalls.append("star \(messageId)")
			throw APIError.notFound
		}
		try act("star:\(starred)", [messageId]) { $0.starred = starred }
	}

	func snooze(messageId: String, until: Date?) async throws {
		try act(until == nil ? "unsnooze" : "snooze", [messageId]) { $0.snoozedUntil = until }
	}

	// Composing: drafts live on the server until they are sent from there.
	struct SentMail: Equatable {
		let subject: String
		let to: [String]
		/// The files that travelled inline, as `name:bytes`.
		let attachments: [String]
		/// The finished uploads that went as links, by file name.
		var linked: [String] = []
		var linkExpiryDays: Int?
		/// Whether an upload of the draft was still open when the message went: the server sends without it.
		var unfinishedUploads = false
	}

	/// An upload as the server holds it: its parts are kept until it is completed or abandoned.
	struct FakeUpload: Equatable {
		let id: String
		let draftId: String
		let name: String
		let size: Int
		let contentType: String
		let fingerprint: String
		let partSize: Int
		var parts: Set<Int> = []
		var partCount: Int { max(1, (size + partSize - 1) / partSize) }
	}
	private(set) var sent: [SentMail] = []
	private(set) var composeCalls: [String] = []
	private var drafts: Set<String> = []
	/// Files on the drafts, by draft id, in the order they joined.
	private(set) var draftFiles: [String: [AttachmentInfo]] = [:]
	/// Uploads that are not finished, by upload id.
	private(set) var uploads: [String: FakeUpload] = [:]
	/// What the server answers for a part size. A test can make it small.
	var partSize = 64 * 1024 * 1024
	/// False answers every start with 409 `LINKS_UNAVAILABLE`.
	var linksAvailable = true
	private var callFailures: [String: [APIError?]] = [:]
	/// Errors to answer the next calls of one kind with, in order; nil lets a call through.
	/// The kinds are `startUpload`, `completeUpload`, `abandonUpload`, `removeDraftAttachment`, `draft` and `deleteDraft`.
	func failCalls(_ kind: String, _ failures: [APIError?]) { callFailures[kind] = failures }
	private func gate(_ kind: String, _ entry: String) throws {
		composeCalls.append(entry)
		if let failure { throw failure }
		if var queue = callFailures[kind], !queue.isEmpty {
			let next = queue.removeFirst()
			callFailures[kind] = queue
			if let next { throw next }
		}
	}
	func setPartSize(_ size: Int) { partSize = size }
	func setLinksAvailable(_ available: Bool) { linksAvailable = available }
	private var loseSendAnswer = false
	private var loseDraftAnswer = false
	private var refusals: [String: APIError] = [:]
	var draftCount: Int { drafts.count }
	func loseNextSendAnswer() { loseSendAnswer = true }
	func loseNextDraftAnswer() { loseDraftAnswer = true }
	private var loseCompleteAnswer = false
	/// The next complete goes through on the server, but its answer never arrives.
	func loseNextCompleteAnswer() { loseCompleteAnswer = true }
	private var beforeComplete: (@Sendable () async -> Void)?
	/// Runs when a complete arrives, before the server acts on it.
	func onComplete(_ hook: (@Sendable () async -> Void)?) { beforeComplete = hook }
	private var beforeSend: (@Sendable () async -> Void)?
	/// Runs when a send arrives, before the server acts on it.
	func onSend(_ hook: (@Sendable () async -> Void)?) { beforeSend = hook }
	private var beforeRemoveAttachment: (@Sendable () async -> Void)?
	/// Runs when a removal of a draft's file arrives, before the server acts on it.
	func onRemoveAttachment(_ hook: (@Sendable () async -> Void)?) { beforeRemoveAttachment = hook }
	private var beforeCreateDraft: (@Sendable () async -> Void)?
	/// Runs when a draft creation arrives, before the server acts on it.
	func onCreateDraft(_ hook: (@Sendable () async -> Void)?) { beforeCreateDraft = hook }
	func refuseSend(subject: String, with error: APIError) { refusals[subject] = error }
	func allowSend(subject: String) { refusals[subject] = nil }
	func addDraft(id: String) { drafts.insert(id) }

	func createDraft(_ draft: DraftPayload, requestId: String?) async throws -> String {
		if let beforeCreateDraft { await beforeCreateDraft() }
		if let failure { throw failure }
		let id: String
		if let source = draft.forwardOfMessageId {
			composeCalls.append("forward-draft \(source)")
			id = "msg_forward_\(composeCalls.count)"
		} else {
			composeCalls.append("draft \(requestId ?? "-")")
			id = "msg_\(requestId ?? UUID().uuidString)"
		}
		drafts.insert(id)
		if loseDraftAnswer { loseDraftAnswer = false; throw APIError.offline }
		return id
	}

	func updateDraft(id: String, _ draft: DraftPayload) async throws {
		composeCalls.append("update \(id)")
		if let failure { throw failure }
		guard drafts.contains(id) else { throw APIError.notFound }
	}

	func send(_ draft: DraftPayload, draftId: String, attachments: [OutgoingAttachment], linkExpiryDays: Int?) async throws {
		composeCalls.append("send \(draftId)")
		if let failure { throw failure }
		if let beforeSend {
			self.beforeSend = nil
			await beforeSend()
		}
		guard drafts.contains(draftId) else { throw APIError.notFound }
		if let refusal = refusals[draft.subject] { throw refusal }
		let sizes = try attachments.filter { !$0.large }.map { "\($0.filename):\(try Data(contentsOf: $0.file).count)" }
		sent.append(SentMail(subject: draft.subject, to: draft.to, attachments: sizes, linked: (draftFiles[draftId] ?? []).map(\.filename),
			linkExpiryDays: linkExpiryDays, unfinishedUploads: uploads.values.contains { $0.draftId == draftId }))
		drafts.remove(draftId)
		draftFiles[draftId] = nil
		for upload in uploads.values where upload.draftId == draftId { uploads[upload.id] = nil }
		if loseSendAnswer { loseSendAnswer = false; throw APIError.offline }
	}

	// Large files: the calls the upload coordinator makes. Parts do not travel through `MailAPI`
	// (a background session sends them), so a test hands them to the model with `receivePart`.

	func draft(id: String) async throws -> ServerDraft {
		try gate("draft", "get-draft \(id)")
		guard drafts.contains(id) else { throw APIError.notFound }
		return ServerDraft(id: id, mailboxId: "box", fromAddr: "me@example.test", toAddr: "", attachments: draftFiles[id] ?? [])
	}

	func deleteDraft(id: String) async throws {
		try gate("deleteDraft", "delete-draft \(id)")
		drafts.remove(id)
		draftFiles[id] = nil
		for upload in uploads.values where upload.draftId == id { uploads[upload.id] = nil }
	}

	func startUpload(draftId: String, name: String, size: Int, contentType: String, fingerprint: String) async throws -> UploadStart {
		try gate("startUpload", "start-upload \(draftId) \(name)")
		guard drafts.contains(draftId) else { throw APIError.notFound }
		guard linksAvailable else { throw APIError.linksUnavailable }
		if size == 0 {
			let id = "att_\(UUID().uuidString)"
			draftFiles[draftId, default: []].append(AttachmentInfo(id: id, messageId: draftId, filename: name, type: contentType, size: 0))
			return .stored(attachmentId: id)
		}
		// The same file again continues the upload that was interrupted.
		if !fingerprint.isEmpty, let pending = uploads.values.first(where: { $0.draftId == draftId && $0.name == name && $0.size == size && $0.fingerprint == fingerprint }) {
			return .upload(id: pending.id, partSize: pending.partSize, parts: pending.partCount, uploaded: pending.parts.sorted())
		}
		let upload = FakeUpload(id: "att_\(UUID().uuidString)", draftId: draftId, name: name, size: size, contentType: contentType, fingerprint: fingerprint, partSize: partSize)
		uploads[upload.id] = upload
		return .upload(id: upload.id, partSize: upload.partSize, parts: upload.partCount, uploaded: [])
	}

	/// What the server does for `PUT .../uploads/{id}?part=n`: keeps the part.
	func receivePart(draftId: String, uploadId: String, part: Int) throws {
		composeCalls.append("part \(uploadId) \(part)")
		guard var upload = uploads[uploadId], upload.draftId == draftId else { throw APIError.notFound }
		guard (1...upload.partCount).contains(part) else { throw APIError.server(status: 400, message: "Invalid part number") }
		upload.parts.insert(part)
		uploads[uploadId] = upload
	}

	func completeUpload(draftId: String, uploadId: String) async throws -> String {
		try gate("completeUpload", "complete-upload \(uploadId)")
		await beforeComplete?()
		guard let upload = uploads[uploadId], upload.draftId == draftId else { throw APIError.notFound }
		guard upload.parts.count == upload.partCount else { throw APIError.server(status: 409, message: "Some parts are missing") }
		uploads[uploadId] = nil
		draftFiles[draftId, default: []].append(AttachmentInfo(id: upload.id, messageId: draftId, filename: upload.name, type: upload.contentType, size: upload.size))
		if loseCompleteAnswer { loseCompleteAnswer = false; throw APIError.offline }
		return upload.id
	}

	func abandonUpload(draftId: String, uploadId: String) async throws {
		try gate("abandonUpload", "abandon-upload \(uploadId)")
		guard uploads[uploadId]?.draftId == draftId else { return }
		uploads[uploadId] = nil
	}

	func removeDraftAttachment(draftId: String, attachmentId: String) async throws {
		try gate("removeDraftAttachment", "remove-attachment \(attachmentId)")
		await beforeRemoveAttachment?()
		draftFiles[draftId]?.removeAll { $0.id == attachmentId }
	}

	func mailboxes() async throws -> [MailboxInfo] {
		if let failure { throw failure }
		return readable.sorted().map { MailboxInfo(id: $0, userId: "owner", localPart: $0, hostname: "example.test") }
	}

	private(set) var maxConcurrentFolders = 0
	private var concurrentFolders = 0
	private var folderHook: (@Sendable (String) async throws -> Void)?

	func onFolders(_ hook: @escaping @Sendable (String) async throws -> Void) { folderHook = hook }

	func folders(mailboxId: String) async throws -> [FolderInfo] {
		concurrentFolders += 1
		defer { concurrentFolders -= 1 }
		maxConcurrentFolders = max(maxConcurrentFolders, concurrentFolders)
		try await folderHook?(mailboxId)
		return [FolderInfo(id: "folder-\(mailboxId)", mailboxId: mailboxId, name: "Work")]
	}

	private(set) var countsRequests = 0

	func counts(mailboxId: String?) async throws -> MailCounts {
		countsRequests += 1
		return MailCounts(folders: ["inbox": FolderCount(total: messages.count, unread: messages.values.filter { !$0.read }.count)])
	}
}
