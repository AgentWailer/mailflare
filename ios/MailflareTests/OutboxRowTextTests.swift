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

	@Test func `a refused message gives its reason`() {
		let reason = "Der Entwurf wurde auf einem anderen Gerät gelöscht oder gesendet."
		#expect(OutboxRowText.text(for: message(.failed(reason: reason)), progress: 0.5, waiting: true, words: german) == reason)
	}

	@Test func `a message without uploads under way has no upload text`() {
		#expect(OutboxRowText.text(for: message(.queued, uploaded: true), progress: 1, waiting: false, words: german) == nil)
		#expect(OutboxRowText.text(for: message(.draft), progress: 0, waiting: false, words: german) == nil)
	}
}
