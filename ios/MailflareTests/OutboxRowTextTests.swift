import Foundation
import Testing
import MailflareKit
@testable import Mailflare

@MainActor struct OutboxRowTextTests {
	private let german = Presentation(language: "de")

	private func message(_ state: OutgoingMessage.State, uploaded: Bool = false) -> OutgoingMessage {
		let file = OutgoingAttachment(id: "a1", filename: "film.mov", type: "video/quicktime", file: URL(filePath: "/tmp/film.mov"), size: 9_000_000, large: true)
		return OutgoingMessage(
			id: "m1", mailboxId: "mb", from: "anna@example.test", to: ["ben@example.test"], cc: [], bcc: [], subject: "Film", html: "", text: "",
			inReplyTo: nil, references: nil, threadId: nil, forwardOfMessageId: nil, serverDraftId: "d1", attachments: [file], state: state, createdAt: Date(),
			uploads: uploaded ? ["a1": UploadState(serverUploadId: "a1", partSize: 64, parts: 1, uploaded: [1], completedAttachmentId: "a1")] : [:]
		)
	}

	@Test func `a message whose files go up says how far they are`() {
		#expect(OutboxRowText.text(for: message(.queued), progress: 0.426, waiting: false, words: german) == "Wird hochgeladen … 42 %")
		#expect(OutboxRowText.text(for: message(.queued), progress: 0, waiting: false, words: german) == "Wird hochgeladen … 0 %")
	}

	@Test func `a message whose part waits for a connection says so`() {
		#expect(OutboxRowText.text(for: message(.queued), progress: 0.5, waiting: true, words: german) == "Wartet auf Netz")
	}

	@Test func `a refused message gives the server's reason`() {
		#expect(OutboxRowText.text(for: message(.failed(reason: "500 Upload failed")), progress: 0.5, waiting: true, words: german) == "500 Upload failed")
	}

	@Test func `a message whose draft vanished says so in the app's language`() {
		let failed = message(.failed(reason: SyncEngine.draftGoneReason))
		#expect(OutboxRowText.text(for: failed, progress: 0, waiting: false, words: german) == "Der Entwurf wurde auf einem anderen Gerät gelöscht oder gesendet.")
		#expect(OutboxRowText.text(for: failed, progress: 0, waiting: false, words: Presentation(language: "en")) == "The draft was deleted or sent on another device.")
	}

	@Test func `a message whose files kept failing says so in the app's language`() {
		let failed = message(.failed(reason: SyncEngine.uploadFailedReason))
		#expect(OutboxRowText.text(for: failed, progress: 0, waiting: false, words: german) == "Die Dateien konnten nicht hochgeladen werden. Versuch es noch einmal.")
		#expect(OutboxRowText.text(for: failed, progress: 0, waiting: false, words: Presentation(language: "en")) == "The files could not be uploaded. Try again.")
	}

	@Test func `a message that may have gone out says to look under Sent`() {
		let maybe = message(.failed(reason: SyncEngine.maybeSentReason))
		#expect(OutboxRowText.text(for: maybe, progress: 0, waiting: false, words: german) == "Vielleicht schon gesendet – schau in Gesendet nach.")
		#expect(maybe.mustBeSentAsNew, "no plain retry")
		let unclear = message(.failed(reason: SyncEngine.deliveryUnclearReason))
		#expect(OutboxRowText.text(for: unclear, progress: 0, waiting: false, words: german) == "Zustellung unklar – schau in Gesendet nach, bevor du erneut sendest.")
		#expect(OutboxRowText.text(for: unclear, progress: 0, waiting: false, words: Presentation(language: "en")) == "Delivery is unclear – check Sent before sending again.")
		#expect(message(.failed(reason: SyncEngine.draftGoneReason)).mustBeSentAsNew)
		#expect(!message(.failed(reason: SyncEngine.uploadFailedReason)).mustBeSentAsNew)
	}

	@Test func `an outcome that may have gone out is uncertain, not refused`() {
		for reason in [SyncEngine.deliveryUnclearReason, SyncEngine.maybeSentReason] {
			#expect(OutboxRowText.isUncertain(message(.failed(reason: reason))), "\(reason)")
		}
		for reason in [SyncEngine.draftGoneReason, SyncEngine.uploadFailedReason, SyncEngine.notEnoughSpaceReason, "500 Send failed"] {
			#expect(!OutboxRowText.isUncertain(message(.failed(reason: reason))), "\(reason)")
		}
		#expect(!OutboxRowText.isUncertain(message(.queued)))
		#expect(String(localized: "Delivery unclear", bundle: german.bundle, locale: german.locale) == "Zustellung unklar")
	}

	@Test func `a message without room for its parts says so`() {
		let full = message(.failed(reason: SyncEngine.notEnoughSpaceReason))
		#expect(OutboxRowText.text(for: full, progress: 0, waiting: false, words: german) == "Auf dem iPhone ist nicht genug Speicher frei, um diese Datei zu senden.")
	}

	// Council round 2, item 8: an empty file kept from before stops the message with words of its own.
	@Test func `a message with an empty file says so`() {
		let empty = message(.failed(reason: SyncEngine.emptyFileReason))
		#expect(OutboxRowText.text(for: empty, progress: 0, waiting: false, words: german) == "Eine Datei ist leer. Entfern sie und versuch es noch einmal.")
	}

	@Test func `a message without uploads under way has no upload text`() {
		#expect(OutboxRowText.text(for: message(.queued, uploaded: true), progress: 1, waiting: false, words: german) == nil)
		#expect(OutboxRowText.text(for: message(.draft), progress: 0, waiting: false, words: german) == nil)
	}
}
