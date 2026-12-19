import Foundation
import Testing
@testable import MailflareKit

/// The upload model of `FakeServer`, which later tests rely on, behaves as the server's routes do.
@Suite struct FakeServerUploadTests {
	@Test func `an upload resumes, completes and joins the draft`() async throws {
		let server = FakeServer()
		await server.setPartSize(10)
		await server.addDraft(id: "d1")
		guard case .upload(let id, let partSize, let parts, let uploaded) = try await server.startUpload(draftId: "d1", name: "a.bin", size: 25, contentType: "x/y", fingerprint: "fp") else { Issue.record("expected an upload"); return }
		#expect((partSize, parts, uploaded) == (10, 3, []))
		try await server.receivePart(draftId: "d1", uploadId: id, part: 2)
		guard case .upload(let again, _, _, let held) = try await server.startUpload(draftId: "d1", name: "a.bin", size: 25, contentType: "x/y", fingerprint: "fp") else { Issue.record("expected the same upload"); return }
		#expect(again == id && held == [2])
		await #expect(throws: APIError.server(status: 409, message: "Some parts are missing")) { try await server.completeUpload(draftId: "d1", uploadId: id) }
		try await server.receivePart(draftId: "d1", uploadId: id, part: 1)
		try await server.receivePart(draftId: "d1", uploadId: id, part: 3)
		#expect(try await server.completeUpload(draftId: "d1", uploadId: id) == id)
		#expect(try await server.draft(id: "d1").attachments?.map(\.filename) == ["a.bin"])
		#expect(await server.uploads.isEmpty)
	}

	@Test func `abandoning, removing and deleting what is gone is not an error, and a failure can be scripted`() async throws {
		let server = FakeServer()
		await server.addDraft(id: "d1")
		try await server.abandonUpload(draftId: "d1", uploadId: "nope")
		try await server.removeDraftAttachment(draftId: "d1", attachmentId: "nope")
		try await server.deleteDraft(id: "d1")
		try await server.deleteDraft(id: "d1")
		await server.addDraft(id: "d2")
		await server.failCalls("startUpload", [.offline, nil])
		await #expect(throws: APIError.offline) { try await server.startUpload(draftId: "d2", name: "a", size: 1, contentType: "x/y", fingerprint: "") }
		_ = try await server.startUpload(draftId: "d2", name: "a", size: 1, contentType: "x/y", fingerprint: "")
		await server.setLinksAvailable(false)
		await #expect(throws: APIError.linksUnavailable) { try await server.startUpload(draftId: "d2", name: "b", size: 1, contentType: "x/y", fingerprint: "") }
	}
}
