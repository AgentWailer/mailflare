import Foundation

/// Where the copy of the mail on this device stands.
public enum SyncStatus: Equatable, Sendable {
	case idle(last: Date?)
	case syncing(firstRun: Bool)
	/// No connection. The stored mail stays readable; `last` is when it was last brought up to date.
	case offline(last: Date?)
	/// Cloudflare Access refused the device's key.
	case accessDenied
	/// Mailflare no longer accepts the session. The app decides what happens to the stored mail.
	case signedOut
	case failed(message: String?)
}

public struct SyncSettings: Equatable, Sendable {
	/// How many days of mail are kept with their content.
	public var days: Int
	/// Attachments up to this size are fetched without being asked for.
	public var autoAttachmentBytes: Int
	public var attachmentsOnWiFiOnly: Bool
	public var pageSize: Int

	public init(days: Int = 30, autoAttachmentBytes: Int = 5_000_000, attachmentsOnWiFiOnly: Bool = true, pageSize: Int = 100) {
		self.days = days
		self.autoAttachmentBytes = autoAttachmentBytes
		self.attachmentsOnWiFiOnly = attachmentsOnWiFiOnly
		self.pageSize = pageSize
	}
}

/// An action the server refused for good. The messages are back as they were.
public struct ActionFailure: Equatable, Sendable {
	public let action: MailAction
	public let messageIds: [String]
	public let reason: String
}

/// The part of the server the sync needs, so a test can stand in for it.
public protocol MailAPI: Sendable {
	func sync(cursor: String?, days: Int, limit: Int) async throws -> SyncPage
	func message(id: String) async throws -> MessageDetail
	func mailboxes() async throws -> [MailboxInfo]
	func folders(mailboxId: String) async throws -> [FolderInfo]
	func counts(mailboxId: String?) async throws -> MailCounts
	/// Creates a draft on the server and returns its id. With a request id, repeating the call finds the same draft.
	func createDraft(_ draft: DraftPayload, requestId: String?) async throws -> String
	func updateDraft(id: String, _ draft: DraftPayload) async throws
	/// Sends the message from its draft. A draft that is gone means the message went out before.
	func send(_ draft: DraftPayload, draftId: String, attachments: [OutgoingAttachment], linkExpiryDays: Int?) async throws
	func draft(id: String) async throws -> ServerDraft
	/// Deletes the draft with its files and uploads. A draft that is gone counts as deleted.
	func deleteDraft(id: String) async throws
	func startUpload(draftId: String, name: String, size: Int, contentType: String, fingerprint: String) async throws -> UploadStart
	/// Finishes an upload and returns the id of the attachment it became.
	func completeUpload(draftId: String, uploadId: String) async throws -> String
	/// Discards an upload. A 404 counts as done.
	func abandonUpload(draftId: String, uploadId: String) async throws
	/// Removes a finished file from the draft. A 404 counts as done.
	func removeDraftAttachment(draftId: String, attachmentId: String) async throws
	func bulk(action: String, messageIds: [String], folderId: String?) async throws
	func star(messageId: String, starred: Bool) async throws
	func snooze(messageId: String, until: Date?) async throws
	/// Downloads an attachment to a temporary file and returns it.
	func attachment(messageId: String, attachmentId: String, filename: String) async throws -> URL
}

extension APIClient: MailAPI {}
