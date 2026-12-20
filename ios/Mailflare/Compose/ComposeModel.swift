import Foundation
import Observation
import Synchronization
import UIKit
import MailflareKit

/// What the composer is opened for.
enum ComposeIntent: Hashable, Identifiable {
	case new(to: [String] = [], subject: String = "", body: String = "")
	case reply(messageId: String, all: Bool)
	case forward(messageId: String)
	/// A draft kept on the server, as the Drafts list shows it.
	case serverDraft(id: String)
	/// A message written on this device that was put aside or refused.
	case outgoing(id: String)

	var id: Self { self }
}

/// An address a message can be sent from, and the mailbox it belongs to.
struct Sender: Hashable, Identifiable {
	let mailboxId: String
	let address: String
	var id: String { address }
}

/// What the composer asks of the outbox about the large files of a message it opens and keeps.
/// `SyncEngine` is the real one; tests pass a stand-in.
nonisolated protocol ComposeOutbox: Sendable {
	/// False when the message is no longer stored once a send under way has ended.
	func holdOutgoing(id: String, owner: UUID) async -> Bool
	func releaseOutgoing(id: String, owner: UUID) async
	func keepHeldAfterFailedSave(id: String, owner: UUID) async
	func reconcileUploads(previous: OutgoingMessage, current: OutgoingMessage, owner: UUID) async -> OutgoingMessage
	func discardServerDraft(of message: OutgoingMessage, owner: UUID) async -> OutgoingMessage
	func discardOutgoing(id: String) async
}

extension SyncEngine: ComposeOutbox {
	nonisolated func holdOutgoing(id: String, owner: UUID) async -> Bool {
		await holdOutgoing(id: id, owner: Optional(owner))
	}
	nonisolated func releaseOutgoing(id: String, owner: UUID) async {
		await releaseOutgoing(id: id, owner: Optional(owner))
	}
	nonisolated func keepHeldAfterFailedSave(id: String, owner: UUID) async {
		await keepHeldAfterFailedSave(id: id, owner: Optional(owner))
	}
	nonisolated func reconcileUploads(previous: OutgoingMessage, current: OutgoingMessage, owner: UUID) async -> OutgoingMessage {
		await reconcileUploads(previous: previous, current: current, owner: Optional(owner))
	}
	nonisolated func discardServerDraft(of message: OutgoingMessage, owner: UUID) async -> OutgoingMessage {
		await discardServerDraft(of: message, owner: Optional(owner))
	}
}

/// One message being written.
@Observable
final class ComposeModel {
	enum AttachmentError: Error, Equatable {
		case fileTooLarge, tooManyLarge, messageTooLarge, notEnoughSpace, unreadable, empty, busy

		init(_ limit: AttachLimit) {
			switch limit {
			case .fileTooLarge: self = .fileTooLarge
			case .tooManyLarge: self = .tooManyLarge
			case .messageTooLarge: self = .messageTooLarge
			}
		}

		/// What the user is told.
		var message: String {
			switch self {
			case .fileTooLarge: String(localized: "A file can be at most 5 GB.")
			case .tooManyLarge: String(localized: "At most 20 large files per message.")
			case .messageTooLarge: String(localized: "Large files can be at most 10 GB together.")
			case .notEnoughSpace: String(localized: "There is not enough free space on this iPhone to send this file.")
			case .unreadable: String(localized: "This file could not be read.")
			case .empty: String(localized: "Empty files cannot be attached.")
			case .busy: String(localized: "Wait until the message is saved, then attach the file.")
			}
		}
	}

	/// Inline files and download links together.
	static let maxAttachments = LargeFilePolicy.maxInlineCount + LargeFilePolicy.maxLargeCount
	/// Disk room a large file of `size` bytes needs besides its copy: its first part file and the room
	/// the outbox leaves free beside part files, so a file taken here is not then refused for space.
	/// The part size is an estimate (64 MiB); the server sets the real one.
	static func partReserve(for size: Int) -> Int64 {
		min(Int64(size), 64 * 1024 * 1024) + LargeUploadCoordinator.diskReserve
	}

	/// Bytes free for the user's own files on the volume of a folder; nil when it cannot be told.
	nonisolated static func availableCapacity(at folder: URL) -> Int64? {
		(try? folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?.volumeAvailableCapacityForImportantUsage
	}

	var to: [String] = []
	var cc: [String] = []
	var bcc: [String] = []
	var subject = ""
	var body = NSAttributedString(string: "")
	var from = ""
	var includesQuote = true
	private(set) var attachments: [OutgoingAttachment] = []
	/// How long the download links of the large files stay valid, in days.
	var linkExpiryDays = LargeFilePolicy.defaultLinkExpiryDays
	private(set) var senders: [Sender] = []
	private(set) var isLoading = true
	/// True while the message is being kept, sent or thrown away; a second tap must wait.
	private(set) var isSaving = false
	private(set) var loadError: String?
	/// Why the message could not be kept just now; it stays open with the user's edits.
	var saveProblem: String?
	/// True when the original's attachments travel with a forward; they are copied on the server.
	private(set) var forwardsAttachments = false

	let session: AccountSession
	private let intent: ComposeIntent
	private let filesDirectory: URL
	private let outbox: any ComposeOutbox
	private let freeSpace: (URL) -> Int64?
	private var id = UUID().uuidString.lowercased()
	private var quotedHTML: String?
	private var inReplyTo: String?
	private var references: String?
	private var threadId: String?
	private var forwardOfMessageId: String?
	private var serverDraftId: String?
	private var book: [RecipientCandidate] = []
	private var createdAt = Date()
	/// Upload progress of the large files, as the message was opened with it.
	private var uploads: [String: UploadState] = [:]
	/// Unique token for this composer's holds and reconciliations so overlapping composers on the
	/// same engine cannot drop each other's holds.
	private let holdOwner = UUID()
	/// The outbox message this composer holds open; the outbox leaves it alone until it is released.
	private var heldId: String?
	/// Set once the composer has gone: a message it was about to take stays with the outbox.
	private var isClosed = false
	/// True once the message has a row in the outbox: opened from it, or kept by this composer.
	private var isInOutbox = false
	/// The message as it was opened from the outbox, to tell whether it was changed.
	private var opened: Snapshot?
	/// Files of the stored message removed here: they go once the message is kept without them.
	private var removedFiles: [URL] = []
	/// Set once the user chose what becomes of the message: sent, kept as a draft or thrown away.
	private var isSettled = false
	/// Calls waiting for the save, send or discard under way to end.
	private var saveWaiters: [CheckedContinuation<Void, Never>] = []
	/// Keeps this composer counted on the account's mail (`OpenComposers`) until `close()` or deallocation.
	private var registration: OpenComposers.Registration?

	/// What is saved of a message: the body as the HTML that is sent, so a change of formatting counts too.
	private struct Snapshot: Equatable {
		var to: [String], cc: [String], bcc: [String], subject: String, body: String, from: String
		var attachments: [OutgoingAttachment], linkExpiryDays: Int, includesQuote: Bool
	}

	private var snapshot: Snapshot {
		Snapshot(to: to, cc: cc, bcc: bcc, subject: subject, body: RichTextHTML.html(from: body), from: from, attachments: attachments, linkExpiryDays: linkExpiryDays, includesQuote: includesQuote)
	}

	/// True when closing only gives the message back to the outbox (ruling R16): an outbox message
	/// still loading, or not changed since it was opened, is neither thrown away nor kept as a draft.
	var closesUnchanged: Bool {
		guard case .outgoing = intent else { return false }
		guard let opened else { return true }
		return opened == snapshot
	}

	init(intent: ComposeIntent, session: AccountSession, filesDirectory: URL? = nil, outbox: (any ComposeOutbox)? = nil, freeSpace: @escaping (URL) -> Int64? = ComposeModel.availableCapacity(at:)) {
		self.intent = intent
		self.session = session
		self.outbox = outbox ?? session.engine
		self.freeSpace = freeSpace
		self.filesDirectory = filesDirectory ?? (session.store.directory ?? FileManager.default.temporaryDirectory).appending(path: "outgoing", directoryHint: .isDirectory)
	}

	var hasQuote: Bool { quotedHTML != nil }

	/// True while some file goes as a download link; only then does the link lifetime matter.
	var hasLargeAttachment: Bool { attachments.contains(where: \.large) }

	private static let addressPattern = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

	static func isValid(_ entry: String) -> Bool {
		MailAddress(entry).address.wholeMatch(of: addressPattern) != nil
	}

	enum RecipientLine: String, CaseIterable { case to, cc, bcc }

	/// Moves a recipient to another line, as `moveRecipient` does on the web: matched by its bare
	/// address, put at the end, and never twice on one line. An address on no line is added
	/// when it is one, so an address dragged in from elsewhere works too.
	func move(_ entry: String, to line: RecipientLine) {
		let address = MailAddress(entry).address.lowercased()
		func same(_ other: String) -> Bool { MailAddress(other).address.lowercased() == address }
		let held = (to + cc + bcc).first(where: same)
		guard !address.isEmpty, held != nil || Self.isValid(entry) else { return }
		let moved = held ?? entry
		func without(_ list: [String]) -> [String] { list.filter { !same($0) } }
		to = line == .to ? (to.contains(where: same) ? to : to + [moved]) : without(to)
		cc = line == .cc ? (cc.contains(where: same) ? cc : cc + [moved]) : without(cc)
		bcc = line == .bcc ? (bcc.contains(where: same) ? bcc : bcc + [moved]) : without(bcc)
	}

	var invalidRecipients: [String] { (to + cc + bcc).filter { !Self.isValid($0) } }

	var canSend: Bool { !to.isEmpty && invalidRecipients.isEmpty && !from.isEmpty && !isLoading }

	/// What the composer filled in by itself when it opened: recipients and subject of a reply, the signature.
	private struct Baseline: Equatable { var to: [String] = []; var cc: [String] = []; var bcc: [String] = []; var subject = ""; var body = "" }
	private var baseline = Baseline()

	private var written: Baseline {
		Baseline(to: to, cc: cc, bcc: bcc, subject: subject.trimmingCharacters(in: .whitespaces), body: body.string.trimmingCharacters(in: .whitespacesAndNewlines))
	}

	/// True once the user has put something of their own into the message.
	var hasContent: Bool { !attachments.isEmpty || written != baseline }

	/// Whether throwing the message away is asked about first: when it holds something, or is a
	/// message the outbox keeps, however empty it looks now.
	var asksBeforeDiscarding: Bool { hasContent || isInOutbox }

	/// The kind of message, for the composer's title.
	var kind: ComposeIntent { intent }

	// MARK: Loading

	func load() async {
		defer { isLoading = false }
		if registration == nil {
			registration = OpenComposers.shared.opened(session.store)
		}
		let tree = (try? session.store.mailboxTree()) ?? MailboxTree()
		senders = tree.mailboxes.filter { $0.permission != "read_only" }.flatMap { mailbox in
			(mailbox.senderAddresses ?? [mailbox.address]).map { Sender(mailboxId: mailbox.id, address: $0) }
		}
		if let json = try? session.store.setting(SettingKey.recipientBook), let cached = try? JSONDecoder().decode([RecipientCandidate].self, from: Data(json.utf8)) { book = cached }
		refreshBook()
		from = senders.first?.address ?? ""

		do {
			switch intent {
			case .new(let to, let subject, let text):
				self.to = to
				self.subject = subject
				setBody(text + signatureText(for: from, tree: tree))
			case .reply(let messageId, let all):
				let original = try await session.engine.fetchBody(messageId: messageId)
				let row = original.row
				let own = senders.filter { $0.mailboxId == row.mailboxId }.map(\.address)
				chooseSender(for: row, tree: tree)
				let recipients = ReplyBuilder.recipients(for: row, ownAddresses: own.isEmpty ? [session.account.email] : own, all: all)
				to = recipients.to
				cc = recipients.cc
				subject = ReplyBuilder.replySubject(row.subject)
				(inReplyTo, references, threadId) = ReplyBuilder.threading(for: row)
				quotedHTML = ReplyBuilder.replyQuoteHTML(sender: row.fromAddr, sentAt: Presentation.current.fullDate(row.createdAt), text: original.body?.textBody, html: original.body?.htmlBody, phrases: phrases)
				setBody(signatureText(for: from, tree: tree))
			case .forward(let messageId):
				let original = try await session.engine.fetchBody(messageId: messageId)
				let row = original.row
				chooseSender(for: row, tree: tree)
				subject = ReplyBuilder.forwardSubject(row.subject)
				references = ReplyBuilder.threading(for: row).references
				threadId = row.threadId
				forwardOfMessageId = row.id
				forwardsAttachments = original.attachments.contains(where: \.isListed)
				quotedHTML = ReplyBuilder.forwardHTML(for: row, sentAt: Presentation.current.fullDate(row.createdAt), text: original.body?.textBody, html: original.body?.htmlBody, phrases: phrases)
				setBody(signatureText(for: from, tree: tree))
			case .serverDraft(let draftId):
				let draft = try await session.api.draft(id: draftId)
				serverDraftId = draft.id
				to = MailAddress.list(draft.toAddr).map(Self.entry)
				cc = MailAddress.list(draft.ccAddr ?? "").map(Self.entry)
				bcc = MailAddress.list(draft.bccAddr ?? "").map(Self.entry)
				subject = draft.subject ?? ""
				inReplyTo = draft.inReplyTo; references = draft.references; threadId = draft.threadId
				if let sender = senders.first(where: { $0.address.caseInsensitiveCompare(MailAddress(draft.fromAddr).address) == .orderedSame }) { from = sender.address }
				let split = QuoteSplitter.split(html: draft.htmlBody ?? "")
				quotedHTML = split.quoted.map { "\(QuoteSplitter.marker)\($0)</div>" }
				setBody(draft.htmlBody == nil ? (draft.textBody ?? "") : ReplyBuilder.plainText(fromHTML: split.visible))
				forwardsAttachments = !(draft.attachments ?? []).isEmpty
			case .outgoing(let outgoingId):
				// While it is edited the outbox neither uploads nor sends it; what is up stays on the server.
				// Noted before the call, so a composer closed meanwhile gives it back.
				guard !isClosed else { return }
				heldId = outgoingId
				let isStored = await outbox.holdOutgoing(id: outgoingId, owner: holdOwner)
				guard heldId == outgoingId else {
					// Closed while the hold was on its way: its release may have reached the outbox
					// first, so the hold is given back again. Otherwise the message would never go.
					await outbox.releaseOutgoing(id: outgoingId, owner: holdOwner)
					return
				}
				// It went while it was being taken, or was thrown away: there is nothing to edit.
				guard isStored, let stored = try session.store.outgoing(id: outgoingId) else {
					await release()
					loadError = String(localized: "This message is no longer waiting in the outbox.")
					return
				}
				restore(stored)
				isInOutbox = true
				opened = snapshot
			}
		} catch let error as APIError {
			loadError = error.userMessage
		} catch {
			loadError = String(localized: "That did not work. Try again.")
		}
		// A message that was put aside before is the user's work from the start.
		if case .outgoing = intent { baseline = Baseline() } else { baseline = written }
	}

	private var phrases: ReplyBuilder.Phrases {
		Locale.current.language.languageCode?.identifier == "de" ? .german : .english
	}

	private func setBody(_ text: String) {
		body = NSAttributedString(string: text, attributes: [.font: UIFont.preferredFont(forTextStyle: .body), .foregroundColor: UIColor.label])
	}

	/// The mailbox's signature as text, two lines below where the writing starts.
	private func signatureText(for address: String, tree: MailboxTree) -> String {
		signatureSuffix = ""
		guard let mailboxId = senders.first(where: { $0.address == address })?.mailboxId,
		      let signature = tree.mailboxes.first(where: { $0.id == mailboxId })?.signature else { return "" }
		let text = ReplyBuilder.plainText(fromHTML: signature)
		signatureSuffix = text.isEmpty ? "" : "\n\n\(text)"
		return signatureSuffix
	}

	// MARK: Writing help

	/// The signature as it was put under the message, so the writing help leaves it alone.
	private var signatureSuffix = ""
	private var beforeSuggestion: NSAttributedString?

	/// What the user wrote, without the signature below it.
	var writtenText: String {
		let text = body.string
		let own = !signatureSuffix.isEmpty && text.hasSuffix(signatureSuffix) ? String(text.dropLast(signatureSuffix.count)) : text
		return own.trimmingCharacters(in: .whitespacesAndNewlines)
	}

	/// True when there is an earlier message a reply can be suggested to.
	var answersMessage: Bool { inReplyTo != nil && quotedHTML != nil }

	var canUndoSuggestion: Bool { beforeSuggestion != nil }

	/// What the writing help is asked: a reply when nothing is written under an earlier message,
	/// a text from the instruction when nothing is written at all, and otherwise a better version
	/// of what is written. Nil without a mailbox to write from.
	func refineRequest(mode: RefineRequest.Mode, language: RefineRequest.Language, instruction: String) -> RefineRequest? {
		guard let mailboxId = senders.first(where: { $0.address == from })?.mailboxId else { return nil }
		let text = writtenText
		let action: RefineRequest.Action = !text.isEmpty ? .refine : answersMessage ? .reply : .compose
		return RefineRequest(
			mailboxId: mailboxId, action: action, text: text, instruction: instruction.trimmingCharacters(in: .whitespacesAndNewlines), mode: mode, language: language,
			subject: subject, from: from, to: to.joined(separator: ", "), cc: cc.joined(separator: ", "),
			threadId: action == .reply ? threadId : nil, inReplyTo: action == .reply ? inReplyTo : nil,
			quotedText: action == .reply ? quotedHTML.map(ReplyBuilder.plainText(fromHTML:)) : nil
		)
	}

	/// Puts a suggestion in place of what was written. The signature stays, and so does the way back.
	func applySuggestion(_ text: String) {
		beforeSuggestion = body
		let keepsSignature = !signatureSuffix.isEmpty && body.string.hasSuffix(signatureSuffix)
		setBody(text.trimmingCharacters(in: .whitespacesAndNewlines) + (keepsSignature ? signatureSuffix : ""))
	}

	func undoSuggestion() {
		guard let beforeSuggestion else { return }
		body = beforeSuggestion
		self.beforeSuggestion = nil
	}

	/// A reply comes from the address the original was written to, when that is one of the user's.
	private func chooseSender(for row: MessageRow, tree: MailboxTree) {
		let written = Set((MailAddress.list(row.toAddr) + MailAddress.list(row.ccAddr ?? "")).map { $0.address.lowercased() })
		let own = senders.filter { $0.mailboxId == row.mailboxId }
		if let match = own.first(where: { written.contains($0.address.lowercased()) }) ?? own.first { from = match.address }
	}

	// MARK: Recipients

	private func refreshBook() {
		let session = session
		Task { [weak self] in
			guard let fresh = try? await session.api.recipients() else { return }
			self?.book = fresh
			if let json = try? JSONEncoder().encode(fresh) { try? session.store.setSetting(SettingKey.recipientBook, String(decoding: json, as: UTF8.self)) }
		}
	}

	private static func folded(_ text: String) -> String {
		text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
	}

	/// People to offer while an address is typed, in the order the server ranked them.
	func suggestions(for typed: String) -> [RecipientCandidate] {
		let query = Self.folded(typed.trimmingCharacters(in: .whitespaces))
		guard !query.isEmpty else { return [] }
		let chosen = Set((to + cc + bcc).map { MailAddress($0).address.lowercased() })
		return Array(book.lazy.filter { candidate in
			guard !chosen.contains(candidate.email.lowercased()) else { return false }
			if Self.folded(candidate.email).hasPrefix(query) { return true }
			return Self.folded(candidate.name ?? "").split(whereSeparator: { !$0.isLetter && !$0.isNumber }).contains { $0.hasPrefix(query) }
		}.prefix(6))
	}

	/// How a suggested person is written into a recipient line.
	func entry(for candidate: RecipientCandidate) -> String {
		Self.entry(MailAddress(candidate.name.map { "\($0) <\(candidate.email)>" } ?? candidate.email))
	}

	private static func entry(_ address: MailAddress) -> String {
		address.name.map { "\($0) <\(address.address)>" } ?? address.address
	}

	// MARK: Attachments

	/// Attaches a copy of a file. A file over 8 MB, or one the inline files have no more room for,
	/// goes as a download link. The copy is made by the file system, never read into memory.
	func attach(fileAt source: URL, type: String) throws(AttachmentError) {
		// What is kept is decided while the message is being kept: a file taken now would be left out.
		guard !isSaving else { throw .busy }
		guard let size = try? source.resourceValues(forKeys: [.fileSizeKey]).fileSize else { throw .unreadable }
		// The server takes no empty file.
		guard size > 0 else { throw .empty }
		let large: Bool
		do { large = try LargeFilePolicy.classify(size: size, existing: attachments) } catch { throw AttachmentError(error) }
		// The copy, and for a large file the parts cut from it while it uploads.
		try? FileManager.default.createDirectory(at: filesDirectory, withIntermediateDirectories: true)
		if let free = freeSpace(filesDirectory), free < Int64(size) + (large ? Self.partReserve(for: size) : 0) { throw .notEnoughSpace }
		// The picked file may disappear; the message keeps a copy of its own.
		let folder = filesDirectory.appending(path: "\(id)/\(UUID().uuidString)", directoryHint: .isDirectory)
		let copy = folder.appending(path: source.lastPathComponent, directoryHint: .notDirectory)
		do {
			try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
			try FileManager.default.copyItem(at: source, to: copy)
		} catch {
			try? FileManager.default.removeItem(at: folder)
			throw .unreadable
		}
		attachments.append(OutgoingAttachment(filename: source.lastPathComponent, type: type, file: copy, size: size, large: large))
	}

	func removeAttachment(_ attachment: OutgoingAttachment) {
		// While the message is being kept, what is kept is already decided.
		guard !isSaving else { return }
		attachments.removeAll { $0 == attachment }
		// A file the stored message still lists goes only once the message is kept without it: closed
		// without keeping, or kept in vain, the stored message still has it.
		if (try? session.store.outgoing(id: id))?.attachments.contains(where: { $0.file == attachment.file }) == true {
			removedFiles.append(attachment.file)
		} else {
			try? FileManager.default.removeItem(at: attachment.file.deletingLastPathComponent())
		}
	}

	// MARK: Keeping and sending

	private var sidecarKey: String { "compose.\(id)" }

	private struct Sidecar: Codable {
		var body: Data
		var quotedHTML: String?
		var includesQuote: Bool
	}

	private func message(state: OutgoingMessage.State) -> OutgoingMessage {
		let written = RichTextHTML.html(from: body)
		let html = written + (includesQuote ? quotedHTML ?? "" : "")
		let trimmedSubject = subject.trimmingCharacters(in: .whitespacesAndNewlines)
		return OutgoingMessage(
			id: id, mailboxId: senders.first { $0.address == from }?.mailboxId ?? "", from: from, to: to, cc: cc, bcc: bcc,
			// The server requires a subject.
			subject: trimmedSubject.isEmpty && state == .queued ? phrases.noSubject : trimmedSubject,
			html: html, text: ReplyBuilder.plainText(fromHTML: html), inReplyTo: inReplyTo, references: references, threadId: threadId,
			// Kept with a server draft too: only a new draft is made from it, and a draft given up by
			// "Save as draft" must carry the original's files again when the message is sent.
			forwardOfMessageId: forwardOfMessageId, serverDraftId: serverDraftId, attachments: attachments, state: state, createdAt: createdAt,
			linkExpiryDays: linkExpiryDays, uploads: uploads
		)
	}

	/// Keeps the message. A message the outbox already holds carries over what the outbox knows of
	/// it (upload progress, its server draft, removals still owed), and the large files removed here
	/// are taken off the server draft. Saved as a draft, a message gives up a server draft the outbox
	/// made for it, so no files wait on the server for a message that is not being sent; a draft the
	/// user opened from the server's Drafts list stays.
	private func store(_ state: OutgoingMessage.State) async -> Bool {
		guard !isSaving else { return false }
		isSaving = true
		let keepingId = id
		var isKeeping = true
		session.store.holds.beginKeeping(keepingId, owner: holdOwner)
		func finishKeeping() {
			guard isKeeping else { return }
			isKeeping = false
			session.store.holds.endKeeping(keepingId, owner: holdOwner)
		}
		defer {
			finishKeeping()
			endSaving()
		}
		var current = message(state: state)
		let previous: OutgoingMessage?
		do {
			previous = try session.store.outgoing(id: id)
		} catch {
			// Not known whether the outbox still has it: nothing is kept or given back, the edits stay.
			saveProblem = String(localized: "The message could not be saved. Try again.")
			return false
		}
		if previous == nil, isInOutbox {
			// The row went while the message was open: it went out, or was thrown away elsewhere.
			// Keeping it again would send it a second time.
			try? session.store.setSetting(sidecarKey, nil)
			finishKeeping()
			await release(clearingFailedSave: true)
			return true
		}
		if let previous, previous.mustBeSentAsNew {
			// Its draft went, maybe with the message (ruling R13). It is kept again only as a new
			// message with a draft of its own: sending it once more is the user's choice here.
			current.id = UUID().uuidString.lowercased()
			current.serverDraftId = nil
			current.uploads = [:]
		} else if let previous {
			current.serverDraftId = previous.serverDraftId
			current.serverDraftOwned = previous.serverDraftOwned
			current.uploads = previous.uploads
			current.pendingRemovals = previous.pendingRemovals
			current.sendAttempted = previous.sendAttempted
			current.draftRequested = previous.draftRequested
			current = await outbox.reconcileUploads(previous: previous, current: current, owner: holdOwner)
			if state == .draft, current.serverDraftId != nil, previous.serverDraftOwned {
				current = await outbox.discardServerDraft(of: current, owner: holdOwner)
			}
		}
		do {
			// A stored message is written only while its row is still there: one that went
			// meanwhile, sent or thrown away, must not come back.
			let kept: Bool
			if let previous, current.id != previous.id {
				kept = try session.store.replaceOutgoing(id: previous.id, with: current)
			} else if previous != nil {
				kept = try session.store.updateOutgoing(id: id) { $0 = current } != nil
			} else {
				try session.store.saveOutgoing(current)
				kept = true
			}
			guard kept else {
				try? session.store.setSetting(sidecarKey, nil)
				finishKeeping()
				await release(clearingFailedSave: true)
				return true
			}
			if current.id != id {
				try? session.store.setSetting(sidecarKey, nil)
				id = current.id
			}
			serverDraftId = current.serverDraftId
			uploads = current.uploads
			for file in removedFiles where !current.attachments.contains(where: { $0.file == file }) {
				try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
			}
			removedFiles = []
			// The editor's own state, so the message can be opened again as it was written.
			let rtf = (try? body.data(from: NSRange(location: 0, length: body.length), documentAttributes: [.documentType: NSAttributedString.DocumentType.rtf])) ?? Data()
			if let json = try? JSONEncoder().encode(Sidecar(body: rtf, quotedHTML: quotedHTML, includesQuote: includesQuote)) {
				try? session.store.setSetting(sidecarKey, String(decoding: json, as: UTF8.self))
			}
			isInOutbox = true
			finishKeeping()
			await release(clearingFailedSave: true)
			return true
		} catch {
			saveProblem = String(localized: "The message could not be saved. Try again.")
			return false
		}
	}

	private func restore(_ stored: OutgoingMessage) {
		id = stored.id
		createdAt = stored.createdAt
		to = stored.to; cc = stored.cc; bcc = stored.bcc
		subject = stored.subject
		if senders.contains(where: { $0.address == stored.from }) { from = stored.from }
		inReplyTo = stored.inReplyTo; references = stored.references; threadId = stored.threadId
		forwardOfMessageId = stored.forwardOfMessageId
		serverDraftId = stored.serverDraftId
		attachments = stored.attachments.filter { FileManager.default.fileExists(atPath: $0.file.path) }
		uploads = stored.uploads
		linkExpiryDays = stored.linkExpiryDays ?? LargeFilePolicy.defaultLinkExpiryDays
		if let json = try? session.store.setting(sidecarKey), let sidecar = try? JSONDecoder().decode(Sidecar.self, from: Data(json.utf8)),
		   let text = try? NSAttributedString(data: sidecar.body, options: [.documentType: NSAttributedString.DocumentType.rtf], documentAttributes: nil) {
			body = text
			quotedHTML = sidecar.quotedHTML
			includesQuote = sidecar.includesQuote
		} else {
			let split = QuoteSplitter.split(html: stored.html)
			quotedHTML = split.quoted.map { "\(QuoteSplitter.marker)\($0)</div>" }
			setBody(ReplyBuilder.plainText(fromHTML: split.visible))
		}
	}

	/// The composer went, however: once a save under way has ended, the outbox gets its message back,
	/// also one still being taken. A changed message that was not kept is never given back: the stored
	/// row is still the original, which would go out as it was. It is held and turned into a draft
	/// instead, so it waits for the user after a restart too; if even that cannot be written, it stays held.
	func close() async {
		await untilSaved()
		isClosed = true
		defer { unregister() }
		if let heldId, !closesUnchanged {
			_ = try? session.store.updateOutgoing(id: heldId) { if $0.state == .queued { $0.state = .draft } }
			self.heldId = nil
			await outbox.keepHeldAfterFailedSave(id: heldId, owner: holdOwner)
			return
		}
		await release()
	}

	private func endSaving() {
		isSaving = false
		for waiter in saveWaiters { waiter.resume() }
		saveWaiters = []
	}

	private func untilSaved() async {
		while isSaving { await withCheckedContinuation { saveWaiters.append($0) } }
	}

	private func unregister() {
		registration?.leave()
		registration = nil
	}

	/// The composer went without a choice (replaced by another message, say): changed work is kept
	/// as a draft, so it is neither lost nor sent as it was stored before. Then the outbox gets the message back.
	func leave() async {
		// What a save, send or discard under way decides comes first.
		await untilSaved()
		if !isSettled, asksBeforeDiscarding, !closesUnchanged { await saveDraft() }
		await close()
	}

	/// Gives the message back to the outbox. Kept, sent or thrown away, or the composer closed.
	func release(clearingFailedSave: Bool = false) async {
		guard let heldId else { return }
		self.heldId = nil
		if clearingFailedSave { session.store.holds.clearFailedSave(heldId) }
		await outbox.releaseOutgoing(id: heldId, owner: holdOwner)
	}

	/// Queues the message. It goes out with the sync that follows, or when there is a network again.
	func send() async -> Bool {
		guard canSend, await store(.queued) else { return false }
		isSettled = true
		await session.engine.noteLocalChange()
		let engine = session.engine
		Task { await engine.syncNow() }
		return true
	}

	/// Puts the message aside on this device. False when it could not be kept; `saveProblem` says so.
	@discardableResult
	func saveDraft() async -> Bool {
		guard await store(.draft) else { return false }
		isSettled = true
		return true
	}

	/// Throws the message away, with its files. A message the outbox holds goes through the outbox,
	/// which stops its uploads and deletes its server draft.
	func discard() async {
		guard !isSaving else { return }
		isSaving = true
		let keepingId = id
		var isKeeping = true
		session.store.holds.beginKeeping(keepingId, owner: holdOwner)
		func finishKeeping() {
			guard isKeeping else { return }
			isKeeping = false
			session.store.holds.endKeeping(keepingId, owner: holdOwner)
		}
		defer {
			finishKeeping()
			endSaving()
		}
		isSettled = true
		if (try? session.store.outgoing(id: id)) != nil { await outbox.discardOutgoing(id: id) }
		try? session.store.deleteOutgoing(id: id)
		let rowGone: Bool
		do {
			rowGone = try session.store.outgoing(id: id) == nil
		} catch {
			rowGone = false
		}
		if rowGone {
			try? session.store.setSetting(sidecarKey, nil)
			try? FileManager.default.removeItem(at: filesDirectory.appending(path: id, directoryHint: .isDirectory))
			attachments = []
			finishKeeping()
			await release(clearingFailedSave: true)
		} else if let heldId {
			_ = try? session.store.updateOutgoing(id: heldId) { if $0.state == .queued { $0.state = .draft } }
			self.heldId = nil
			finishKeeping()
			await outbox.keepHeldAfterFailedSave(id: heldId, owner: holdOwner)
		}
	}
}

/// The composers open on each account's mail. Before an account's mail is closed (another account
/// becomes active), the app waits for them to keep what they hold — without a time cap that could
/// close the store out from under a slow save.
nonisolated final class OpenComposers: Sendable {
	static let shared = OpenComposers()

	/// Keeps one composer counted until `leave()` is called or the composer is deallocated.
	nonisolated final class Registration: Sendable {
		private let owner: OpenComposers
		private let key: ObjectIdentifier
		private let active = Mutex(true)

		fileprivate init(owner: OpenComposers, key: ObjectIdentifier) {
			self.owner = owner
			self.key = key
		}

		func leave() {
			let wasActive = active.withLock { flag -> Bool in
				guard flag else { return false }
				flag = false
				return true
			}
			if wasActive { owner.decrement(key) }
		}

		deinit { leave() }
	}

	private struct Entry {
		var count: Int = 0
		var waiters: [CheckedContinuation<Void, Never>] = []
	}

	private let entries = Mutex<[ObjectIdentifier: Entry]>([:])

	func opened(_ store: MailStore) -> Registration {
		let key = ObjectIdentifier(store)
		entries.withLock { $0[key, default: Entry()].count += 1 }
		return Registration(owner: self, key: key)
	}

	private func decrement(_ key: ObjectIdentifier) {
		let waiters = entries.withLock { map -> [CheckedContinuation<Void, Never>] in
			guard var entry = map[key] else { return [] }
			entry.count -= 1
			if entry.count > 0 {
				map[key] = entry
				return []
			}
			map[key] = nil
			return entry.waiters
		}
		for waiter in waiters { waiter.resume() }
	}

	/// Returns once no composer is open on the store's mail.
	func allLeft(_ store: MailStore) async {
		let key = ObjectIdentifier(store)
		await withCheckedContinuation { continuation in
			let immediate = entries.withLock { map -> Bool in
				guard var entry = map[key], entry.count > 0 else { return true }
				entry.waiters.append(continuation)
				map[key] = entry
				return false
			}
			if immediate { continuation.resume() }
		}
	}
}
