import Foundation
import Testing
@testable import MailflareKit

@Suite struct PartTransferTests {
	let ref = PartRef(accountId: "acc", messageId: "m1", attachmentId: "att_1", part: 2)

	func partRequest(draft: String = "d1", upload: String = "att_1", part: Int = 2) -> URLRequest {
		var request = URLRequest(url: URL(string: "https://mail.example.test/api/drafts/\(draft)/uploads/\(upload)?part=\(part)")!)
		request.httpMethod = "PUT"
		return request
	}

	@Test func `a session identifier names its account and others do not belong`() {
		#expect(BackgroundPartTransfer.identifierBelongs("de.mailflare.uploads.acc1") == "acc1")
		#expect(BackgroundPartTransfer.identifierBelongs("de.mailflare.uploads.") == nil)
		#expect(BackgroundPartTransfer.identifierBelongs("com.example.other.acc1") == nil)
		#expect(BackgroundPartTransfer.identifierBelongs("") == nil)
	}

	@Test func `a finished task becomes an event for its part`() {
		guard case let .finished(found, status, error)? = BackgroundPartTransfer.finishedEvent(description: ref.taskDescription, status: 200, error: nil) else {
			Issue.record("no event"); return
		}
		#expect(found == ref && status == 200 && error == nil)

		guard case let .finished(_, noStatus, lost)? = BackgroundPartTransfer.finishedEvent(description: ref.taskDescription, status: nil, error: URLError(.networkConnectionLost)) else {
			Issue.record("no event"); return
		}
		#expect(noStatus == nil && lost?.code == .networkConnectionLost)

		guard case let .finished(_, _, other)? = BackgroundPartTransfer.finishedEvent(description: ref.taskDescription, status: nil, error: CocoaError(.fileReadNoSuchFile)) else {
			Issue.record("no event"); return
		}
		#expect(other?.code == .unknown)

		#expect(BackgroundPartTransfer.finishedEvent(description: "not a part", status: 200, error: nil) == nil)
		#expect(BackgroundPartTransfer.finishedEvent(description: nil, status: 200, error: nil) == nil)
	}

	@Test func `the fake emits finished after complete and hands the part to the server`() async throws {
		let server = FakeServer()
		await server.addDraft(id: "d1")
		await server.setPartSize(4)
		guard case let .upload(uploadId, _, _, _) = try await server.startUpload(draftId: "d1", name: "big.bin", size: 10, contentType: "application/octet-stream", fingerprint: "f") else {
			Issue.record("no upload"); return
		}
		let transfer = FakePartTransfer(server: server)
		let ref = PartRef(accountId: "acc", messageId: "m1", attachmentId: uploadId, part: 2)
		var events = transfer.events.makeAsyncIterator()

		await transfer.start(partRequest(upload: uploadId), file: URL(fileURLWithPath: "/tmp/part-2"), ref: ref)
		#expect(await transfer.running() == [ref])

		await transfer.complete(ref, status: 200)
		guard case let .finished(found, status, error)? = await events.next() else {
			Issue.record("no finished event"); return
		}
		#expect(found == ref && status == 200 && error == nil)
		#expect(await transfer.running().isEmpty)
		#expect(await server.uploads[uploadId]?.parts == [2])
	}

	@Test func `the fake fails a part without the server seeing it`() async throws {
		let server = FakeServer()
		await server.addDraft(id: "d1")
		guard case let .upload(uploadId, _, _, _) = try await server.startUpload(draftId: "d1", name: "big.bin", size: 10, contentType: "application/octet-stream", fingerprint: "f") else {
			Issue.record("no upload"); return
		}
		let transfer = FakePartTransfer(server: server)
		let ref = PartRef(accountId: "acc", messageId: "m1", attachmentId: uploadId, part: 2)
		var events = transfer.events.makeAsyncIterator()
		await transfer.start(partRequest(upload: uploadId), file: URL(fileURLWithPath: "/tmp/part-2"), ref: ref)

		await transfer.fail(ref, URLError(.timedOut))
		guard case let .finished(found, status, error)? = await events.next() else {
			Issue.record("no finished event"); return
		}
		#expect(found == ref && status == nil && error?.code == .timedOut)
		#expect(await server.uploads[uploadId]?.parts == [])
	}

	@Test func `a redirected part is detected from the task's addresses`() {
		let put = URL(string: "https://mail.example.test/api/drafts/d1/uploads/u1?part=2")!
		let signIn = URL(string: "https://team.cloudflareaccess.com/cdn-cgi/access/login")!
		#expect(!BackgroundPartTransfer.wasRedirected(original: put, current: put, response: put))
		#expect(!BackgroundPartTransfer.wasRedirected(original: put, current: nil, response: nil))
		#expect(BackgroundPartTransfer.wasRedirected(original: put, current: signIn, response: signIn))
		#expect(BackgroundPartTransfer.wasRedirected(original: put, current: put, response: signIn))
	}

	@Test func `a redirected part finishes as sign-in needed, not as stored`() {
		guard case let .finished(_, status, error)? = BackgroundPartTransfer.finishedEvent(description: ref.taskDescription, status: 200, error: nil, redirected: true) else {
			Issue.record("no event"); return
		}
		#expect(status == nil && error?.code == .userAuthenticationRequired)
	}

	@Test func `the end of background events is kept until a handler is set`() {
		final class Counter: @unchecked Sendable { var calls = 0 }

		// Handler first: the end of the events runs it once.
		let early = Counter()
		var signal = BackgroundEventsSignal()
		#expect(signal.set { early.calls += 1 } == nil)
		signal.finished()?()
		#expect(early.calls == 1)
		#expect(signal.finished() == nil && signal.current == nil)

		// Events first: setting the handler afterwards runs it at once, and only once.
		let late = Counter()
		var waiting = BackgroundEventsSignal()
		#expect(waiting.finished() == nil)
		waiting.set { late.calls += 1 }?()
		#expect(late.calls == 1)
		#expect(waiting.current == nil)
		#expect(waiting.finished() == nil)
		#expect(late.calls == 1)
	}

	@Test func `an end of events left from an earlier wake does not run the next wake's handler`() {
		final class Counter: @unchecked Sendable { var calls = 0 }
		let start = Date(timeIntervalSince1970: 1_000_000)

		// The events of a wake ended without a handler, and none came for that wake.
		let next = Counter()
		var signal = BackgroundEventsSignal()
		#expect(signal.finished(at: start) == nil)
		// The next wake's handler, minutes later, waits for that wake's own end.
		#expect(signal.set({ next.calls += 1 }, at: start.addingTimeInterval(5 * 60)) == nil)
		#expect(next.calls == 0)
		signal.finished(at: start.addingTimeInterval(5 * 60 + 1))?()
		#expect(next.calls == 1)

		// A handler that follows its own wake's end within moments still runs at once.
		let prompt = Counter()
		var quick = BackgroundEventsSignal()
		#expect(quick.finished(at: start) == nil)
		quick.set({ prompt.calls += 1 }, at: start.addingTimeInterval(2))?()
		#expect(prompt.calls == 1)
	}

	@Test func `a dropped answer reaches the server but sends no event`() async throws {
		let server = FakeServer()
		await server.addDraft(id: "d1")
		guard case let .upload(uploadId, _, _, _) = try await server.startUpload(draftId: "d1", name: "big.bin", size: 10, contentType: "application/octet-stream", fingerprint: "f") else {
			Issue.record("no upload"); return
		}
		let transfer = FakePartTransfer(server: server)
		let dropped = PartRef(accountId: "acc", messageId: "m1", attachmentId: uploadId, part: 1)
		let other = PartRef(accountId: "acc", messageId: "m1", attachmentId: uploadId, part: 2)
		var events = transfer.events.makeAsyncIterator()
		await transfer.start(partRequest(upload: uploadId, part: 1), file: URL(fileURLWithPath: "/tmp/part-1"), ref: dropped)
		await transfer.start(partRequest(upload: uploadId, part: 2), file: URL(fileURLWithPath: "/tmp/part-2"), ref: other)

		await transfer.dropAnswer(dropped)
		#expect(await server.uploads[uploadId]?.parts == [1])
		#expect(await transfer.running() == [other])

		// The next event is the other part's: nothing came for the dropped one.
		await transfer.fail(other, URLError(.timedOut))
		guard case let .finished(found, _, _)? = await events.next() else {
			Issue.record("no finished event"); return
		}
		#expect(found == other)
	}

	@Test func `cancel ends only the matching parts, as a cancelled transfer`() async {
		let transfer = FakePartTransfer()
		let mine = PartRef(accountId: "a", messageId: "m1", attachmentId: "f", part: 1)
		let theirs = PartRef(accountId: "b", messageId: "m2", attachmentId: "g", part: 1)
		var events = transfer.events.makeAsyncIterator()
		await transfer.start(partRequest(), file: URL(fileURLWithPath: "/tmp/p1"), ref: mine)
		await transfer.start(partRequest(), file: URL(fileURLWithPath: "/tmp/p2"), ref: theirs)

		await transfer.cancel { $0.accountId == "a" }
		#expect(await transfer.running() == [theirs])
		guard case let .finished(found, status, error)? = await events.next() else {
			Issue.record("no finished event"); return
		}
		#expect(found == mine && status == nil && error?.code == .cancelled)
	}
}

