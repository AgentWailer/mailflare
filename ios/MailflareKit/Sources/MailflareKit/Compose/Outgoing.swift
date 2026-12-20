import Foundation

/// What a draft or a send carries, as the server's draft and send routes take it.
public struct DraftPayload: Codable, Equatable, Sendable {
	public var mailboxId: String
	public var from: String
	public var to: [String]
	public var cc: [String]
	public var bcc: [String]
	public var subject: String
	public var html: String
	public var text: String
	public var inReplyTo: String?
	public var references: String?
	public var threadId: String?
	/// Copies this message's attachments onto the new draft.
	public var forwardOfMessageId: String?
}

/// A file attached to a message that is being written or waits to be sent.
public struct OutgoingAttachment: Codable, Equatable, Hashable, Sendable {
	/// A UUID; keys the upload state of a large file.
	public var id: String
	public var filename: String
	public var type: String
	public var file: URL
	/// Bytes of the file; 0 for a message stored before sizes were kept.
	public var size: Int
	/// Whether the file is sent as a download link.
	public var large: Bool

	enum CodingKeys: String, CodingKey { case id, filename, type, file, size, large }

	public init(id: String = UUID().uuidString, filename: String, type: String, file: URL, size: Int = 0, large: Bool = false) {
		self.id = id
		self.filename = filename
		self.type = type
		self.file = file
		self.size = size
		self.large = large
	}

	public init(from decoder: any Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		id = try c.decodeIfPresent(String.self, forKey: .id) ?? UUID().uuidString
		filename = try c.decode(String.self, forKey: .filename)
		type = try c.decode(String.self, forKey: .type)
		file = try c.decode(URL.self, forKey: .file)
		size = try c.decodeIfPresent(Int.self, forKey: .size) ?? 0
		large = try c.decodeIfPresent(Bool.self, forKey: .large) ?? false
	}
}

/// A message the user wrote on this device: being written, waiting to be sent, or refused.
public struct OutgoingMessage: Codable, Equatable, Identifiable, Sendable {
	public enum State: Codable, Equatable, Sendable {
		case draft
		case queued
		case failed(reason: String)

		public enum Kind: String, Sendable { case draft, queued, failed }

		public var kind: Kind {
			switch self {
			case .draft: .draft
			case .queued: .queued
			case .failed: .failed
			}
		}
	}

	/// A UUID. It also makes creating the server's draft safe to repeat.
	public var id: String
	public var mailboxId: String
	public var from: String
	public var to: [String]
	public var cc: [String]
	public var bcc: [String]
	public var subject: String
	public var html: String
	public var text: String
	public var inReplyTo: String?
	public var references: String?
	public var threadId: String?
	public var forwardOfMessageId: String?
	/// The draft on the server this message is sent from, once there is one.
	public var serverDraftId: String?
	/// True when the outbox created the server draft for this message, false for a draft the user
	/// opened from the server's Drafts list. Only an owned draft is given up when the message is put aside.
	public var serverDraftOwned = false
	public var attachments: [OutgoingAttachment]
	public var state: State
	public var createdAt: Date
	/// How often sending ran into a server error. Not part of what is sent.
	public var attempts = 0
	/// How long download links stay valid; nil means the server's default.
	public var linkExpiryDays: Int?
	/// Upload progress of the large attachments, keyed by `OutgoingAttachment.id`.
	public var uploads: [String: UploadState] = [:]
	/// Server ids (upload id, which is also the attachment id) of removed large files the draft may
	/// still hold, because removing them failed. The message is not sent while any remain.
	public var pendingRemovals: [String] = []
	/// Set just before `/api/send` is called for the current server draft. That draft being gone
	/// afterwards means the message may have gone out; otherwise it was deleted or sent elsewhere.
	public var sendAttempted = false
	/// Set before the outbox asks the server for a draft and kept until it knows the draft's id: an
	/// answer lost on the way leaves a draft the message can only find by asking again (same request id).
	public var draftRequested = false

	enum CodingKeys: String, CodingKey {
		case id, mailboxId, from, to, cc, bcc, subject, html, text, inReplyTo, references, threadId, forwardOfMessageId, serverDraftId, serverDraftOwned, attachments, state, createdAt, attempts, linkExpiryDays, uploads, pendingRemovals, sendAttempted, draftRequested
	}

	public init(from decoder: any Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		id = try c.decode(String.self, forKey: .id)
		mailboxId = try c.decode(String.self, forKey: .mailboxId)
		from = try c.decode(String.self, forKey: .from)
		to = try c.decode([String].self, forKey: .to)
		cc = try c.decode([String].self, forKey: .cc)
		bcc = try c.decode([String].self, forKey: .bcc)
		subject = try c.decode(String.self, forKey: .subject)
		html = try c.decode(String.self, forKey: .html)
		text = try c.decode(String.self, forKey: .text)
		inReplyTo = try c.decodeIfPresent(String.self, forKey: .inReplyTo)
		references = try c.decodeIfPresent(String.self, forKey: .references)
		threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
		forwardOfMessageId = try c.decodeIfPresent(String.self, forKey: .forwardOfMessageId)
		serverDraftId = try c.decodeIfPresent(String.self, forKey: .serverDraftId)
		serverDraftOwned = try c.decodeIfPresent(Bool.self, forKey: .serverDraftOwned) ?? false
		attachments = try c.decode([OutgoingAttachment].self, forKey: .attachments)
		state = try c.decode(State.self, forKey: .state)
		createdAt = try c.decode(Date.self, forKey: .createdAt)
		attempts = try c.decodeIfPresent(Int.self, forKey: .attempts) ?? 0
		linkExpiryDays = try c.decodeIfPresent(Int.self, forKey: .linkExpiryDays)
		uploads = try c.decodeIfPresent([String: UploadState].self, forKey: .uploads) ?? [:]
		pendingRemovals = try c.decodeIfPresent([String].self, forKey: .pendingRemovals) ?? []
		sendAttempted = try c.decodeIfPresent(Bool.self, forKey: .sendAttempted) ?? false
		draftRequested = try c.decodeIfPresent(Bool.self, forKey: .draftRequested) ?? false
	}

	public init(id: String, mailboxId: String, from: String, to: [String], cc: [String], bcc: [String], subject: String, html: String, text: String,
	            inReplyTo: String?, references: String?, threadId: String?, forwardOfMessageId: String?, serverDraftId: String?,
	            attachments: [OutgoingAttachment], state: State, createdAt: Date, linkExpiryDays: Int? = nil, uploads: [String: UploadState] = [:]) {
		self.id = id; self.mailboxId = mailboxId; self.from = from; self.to = to; self.cc = cc; self.bcc = bcc
		self.subject = subject; self.html = html; self.text = text; self.inReplyTo = inReplyTo; self.references = references
		self.threadId = threadId; self.forwardOfMessageId = forwardOfMessageId; self.serverDraftId = serverDraftId
		self.attachments = attachments; self.state = state; self.createdAt = createdAt
		self.linkExpiryDays = linkExpiryDays; self.uploads = uploads
	}

	/// True for a message whose server draft went missing (ruling R13): it was deleted or sent
	/// elsewhere, or this device's own send went out with its answer lost. Trying it again as it is
	/// could send it twice, so the outbox offers no retry; the composer sends it as a new message.
	public var mustBeSentAsNew: Bool {
		guard case .failed(let reason) = state else { return false }
		return reason == SyncEngine.draftGoneReason || reason == SyncEngine.maybeSentReason
	}

	/// Whether a large attachment still has to finish uploading. Sending must wait for that.
	public var hasUnfinishedUploads: Bool {
		attachments.contains { $0.large && uploads[$0.id]?.isComplete != true }
	}

	public var payload: DraftPayload {
		DraftPayload(mailboxId: mailboxId, from: from, to: to, cc: cc, bcc: bcc, subject: subject, html: html, text: text,
		             inReplyTo: inReplyTo, references: references, threadId: threadId, forwardOfMessageId: forwardOfMessageId)
	}
}

/// Someone the composer suggests while an address is typed.
public struct RecipientCandidate: Codable, Equatable, Hashable, Sendable {
	public var email: String
	public var name: String?

	public init(email: String, name: String? = nil) {
		self.email = email
		self.name = name
	}
}

/// A draft kept on the server, with its content, as the composer opens it.
public struct ServerDraft: Decodable, Equatable, Sendable {
	public var id: String
	public var mailboxId: String?
	public var fromAddr: String
	public var toAddr: String
	public var ccAddr: String?
	public var bccAddr: String?
	public var subject: String?
	public var textBody: String?
	public var htmlBody: String?
	public var inReplyTo: String?
	public var references: String?
	public var threadId: String?
	public var attachments: [AttachmentInfo]?
}
