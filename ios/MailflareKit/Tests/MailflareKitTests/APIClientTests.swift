import Foundation
import Testing
@testable import MailflareKit

@Suite struct APIClientTests {
	private func client(_ transport: StubTransport, token: String? = "dev_token") -> APIClient {
		APIClient(access: testAccess, sessionToken: token, transport: transport)
	}

	@Test func `every request carries the Access headers and the bearer token`() async throws {
		let transport = try Fixture.transport("mailboxes")
		_ = try await client(transport).mailboxes()
		let request = try #require(transport.requests.first)
		#expect(request.url?.absoluteString == "https://mail.example.test/api/mailboxes")
		#expect(request.value(forHTTPHeaderField: "CF-Access-Client-Id") == "id.access")
		#expect(request.value(forHTTPHeaderField: "CF-Access-Client-Secret") == "secret")
		#expect(request.value(forHTTPHeaderField: "X-Mailflare-Session") == "dev_token")
		// Cloudflare Access with Managed OAuth claims this header and refuses a token it did not issue.
		#expect(request.value(forHTTPHeaderField: "Authorization") == nil)
		#expect(request.value(forHTTPHeaderField: "Accept") == "application/json")
		#expect(request.value(forHTTPHeaderField: "Cookie") == nil)
	}

	@Test func `a request before sign-in sends no bearer token`() async throws {
		let transport = StubTransport.json(#"{"error":"Unauthorized"}"#, status: 401)
		try await client(transport, token: nil).checkAccess()
		#expect(transport.requests.first?.value(forHTTPHeaderField: "X-Mailflare-Session") == nil)
		#expect(transport.requests.first?.value(forHTTPHeaderField: "Authorization") == nil)
	}

	@Test(arguments: [301, 302, 303, 307])
	func `a redirect from Cloudflare Access is accessDenied`(status: Int) async {
		let transport = StubTransport { _ in (status, ["Location": "https://team.cloudflareaccess.com/cdn-cgi/access/login"], Data()) }
		await #expect(throws: APIError.accessDenied) { try await client(transport).mailboxes() }
	}

	@Test func `a sign-in page answered with 200 is accessDenied, not a decoding failure`() async {
		let transport = StubTransport { _ in (200, ["Content-Type": "text/html; charset=UTF-8"], Data("<!DOCTYPE html><title>Sign in</title>".utf8)) }
		await #expect(throws: APIError.accessDenied) { try await client(transport).mailboxes() }
		await #expect(throws: APIError.accessDenied) { try await client(transport).checkAccess() }
	}

	@Test func `a 403 page from Access is accessDenied but a 403 from Mailflare is not`() async {
		let page = StubTransport { _ in (403, ["Content-Type": "text/html"], Data("<html>Forbidden</html>".utf8)) }
		await #expect(throws: APIError.accessDenied) { try await client(page).mailboxes() }
		let app = StubTransport.json(#"{"error":"Account disabled"}"#, status: 403)
		await #expect(throws: APIError.server(status: 403, message: "Account disabled")) { try await client(app).mailboxes() }
	}

	@Test func `the 401 Cloudflare Access gives with Managed OAuth is a refused key, not a lost session and not a pass`() async {
		// What Access answers when it does not let a request through on an application with Managed OAuth.
		let access = StubTransport { _ in
			(401, ["Content-Type": "application/json", "WWW-Authenticate": #"Bearer realm="OAuth", error="invalid_token", error_description="Missing or invalid access token""#],
			 Data(#"{"error":"invalid_token","error_description":"Missing or invalid access token","resource_metadata":"https://mail.example.test/.well-known/cloudflare-access-protected-resource/api/auth/me"}"#.utf8))
		}
		await #expect(throws: APIError.accessDenied) { try await client(access).mailboxes() }
		await #expect(throws: APIError.accessDenied) { try await client(access, token: nil).checkAccess() }
		await #expect(throws: APIError.accessDenied) { try await client(access, token: nil).signIn(email: "a@example.test", password: "pw", deviceName: "iPhone") }
		// The same without the header: the body alone gives it away.
		let bodyOnly = StubTransport.json(#"{"error":"invalid_token","error_description":"Missing or invalid access token","resource_metadata":"https://mail.example.test/x"}"#, status: 401)
		await #expect(throws: APIError.accessDenied) { try await client(bodyOnly).mailboxes() }
	}

	@Test func `Mailflare's own answers map to their cases`() async {
		await #expect(throws: APIError.signedOut) { try await client(.json(#"{"error":"Unauthorized"}"#, status: 401)).mailboxes() }
		await #expect(throws: APIError.notFound) { try await client(.json(#"{"error":"Not found"}"#, status: 404)).message(id: "m1") }
		await #expect(throws: APIError.server(status: 500, message: nil)) { try await client(.json("{}", status: 500)).mailboxes() }
		await #expect(throws: APIError.decoding) { try await client(.json(#"{"mailboxes": 7}"#)).mailboxes() }
		let limited = StubTransport { _ in (429, ["Content-Type": "application/json", "Retry-After": "60"], Data(#"{"error":"Too many"}"#.utf8)) }
		await #expect(throws: APIError.rateLimited(retryAfter: 60)) { try await client(limited).mailboxes() }
	}

	@Test func `no connection is offline`() async {
		for code in [URLError.notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotFindHost, .cannotConnectToHost, .dataNotAllowed] {
			let transport = StubTransport { _ in throw URLError(code) }
			await #expect(throws: APIError.offline) { try await client(transport).mailboxes() }
		}
	}

	@Test func `checkAccess accepts any JSON answer from Mailflare`() async throws {
		try await client(.json(#"{"error":"Unauthorized"}"#, status: 401), token: nil).checkAccess()
		try await client(try Fixture.transport("me")).checkAccess()
	}

	@Test func `sign-in returns credentials or asks for the second factor`() async throws {
		let ok = StubTransport.json(#"{"ok":true,"token":"dev_abc","user":{"id":"u1","email":"a@example.test","name":"Anna","role":"user"}}"#)
		let result = try await client(ok, token: nil).signIn(email: "a@example.test", password: "pw", deviceName: "iPhone")
		#expect(result == .signedIn(AccountCredentials(userId: "u1", email: "a@example.test", name: "Anna", role: "user", sessionToken: "dev_abc")))
		let request = try #require(ok.requests.first)
		#expect(request.httpMethod == "POST")
		#expect(request.url?.path == "/api/app/login")
		let body = try JSONSerialization.jsonObject(with: try #require(request.httpBody)) as? [String: String]
		#expect(body == ["email": "a@example.test", "password": "pw", "deviceName": "iPhone"])

		let mfa = StubTransport.json(#"{"ok":true,"mfaRequired":true,"challengeToken":"challenge-1"}"#)
		#expect(try await client(mfa, token: nil).signIn(email: "a@example.test", password: "pw", deviceName: "iPhone") == .secondFactor(challengeToken: "challenge-1"))

		let verified = StubTransport.json(#"{"ok":true,"token":"dev_xyz","method":"totp","user":{"id":"u1","email":"a@example.test","name":"Anna","role":"admin"}}"#)
		let credentials = try await client(verified, token: nil).verifySecondFactor(challengeToken: "challenge-1", code: "123456", deviceName: "iPhone")
		#expect(credentials.sessionToken == "dev_xyz")
		#expect(verified.requests.first?.url?.path == "/api/app/login/mfa")
	}

	@Test func `wrong credentials are reported with the server's words, not as a lost session`() async {
		let wrong = StubTransport.json(#"{"error":"Invalid credentials"}"#, status: 401)
		await #expect(throws: APIError.server(status: 401, message: "Invalid credentials")) {
			try await client(wrong, token: nil).signIn(email: "a@example.test", password: "x", deviceName: "iPhone")
		}
		let code = StubTransport.json(#"{"error":"That code did not match"}"#, status: 401)
		await #expect(throws: APIError.server(status: 401, message: "That code did not match")) {
			try await client(code, token: nil).verifySecondFactor(challengeToken: "c", code: "000000", deviceName: "iPhone")
		}
	}

	@Test func `sync sends cursor, days and limit and decodes a recorded page`() async throws {
		let transport = try Fixture.transport("sync-first")
		let page = try await client(transport).sync(cursor: "abc_-", days: 30, limit: 100)
		let url = try #require(transport.requests.first?.url)
		let query = Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name, $0.value) })
		#expect(url.path == "/api/app/sync")
		#expect(query == ["cursor": "abc_-", "days": "30", "limit": "100"])
		#expect(page.more == true)
		#expect(page.reset == false)
		#expect(page.mailboxIds == ["box", "shared"])
		#expect(!page.cursor.isEmpty)
		#expect(page.messages.count == 2)
		let first = try #require(page.messages.first { $0.id == "m1" })
		#expect(first.subject == "Termin am Donnerstag")
		#expect(first.fromAddr == "Anna Krüger <anna@example.org>")
		#expect(first.fromContactName == "Anna Krüger")
		#expect(first.read == false)
		#expect(first.starred == true)
		#expect(first.attachmentCount == 1)
		#expect(first.labels.map(\.id) == ["label"])
		#expect(first.threadId == "t1")
		#expect(first.createdAt.timeIntervalSinceNow > -86_400 * 3650)
	}

	@Test func `a first sync omits the cursor`() async throws {
		let transport = try Fixture.transport("sync-first")
		_ = try await client(transport).sync(cursor: nil, days: 30, limit: 100)
		#expect(transport.requests.first?.url?.query?.contains("cursor") == false)
	}

	@Test func `a row with unknown fields and missing optional ones still decodes`() async throws {
		let transport = StubTransport.json(#"""
		{"cursor":"c","more":false,"reset":false,"mailboxIds":["box"],"removed":["gone"],"futureField":{"a":1},
		 "messages":[{"id":"m9","userId":"u","mailboxId":"box","direction":"inbound","category":"primary","fromAddr":"a@b.test","toAddr":"c@d.test",
		  "status":"received","read":true,"starred":false,"createdAt":"2026-11-27T10:00:00.000Z","somethingNew":true}]}
		"""#)
		let page = try await client(transport).sync(cursor: nil, days: 30, limit: 10)
		let row = try #require(page.messages.first)
		#expect(row.subject == nil)
		#expect(row.labels.isEmpty)
		#expect(row.attachmentCount == 0)
		#expect(row.snoozedUntil == nil)
		#expect(page.removed == ["gone"])
	}

	@Test func `the detail, mailboxes, folders and counts of the real routes decode`() async throws {
		let detail = try await client(try Fixture.transport("message")).message(id: "m1")
		#expect(detail.message.id == "m1")
		#expect(detail.body.htmlBody?.contains("Unterlagen") == true)
		#expect(detail.body.textBody?.hasPrefix("Passt dir") == true)
		#expect(detail.attachments.map(\.filename) == ["Unterlagen.pdf"])
		#expect(detail.attachments.first?.size == 48213)
		#expect(detail.attachments.first?.type == "application/pdf")

		let mailboxes = try await client(try Fixture.transport("mailboxes")).mailboxes()
		#expect(mailboxes.map(\.id) == ["box", "shared"])
		#expect(mailboxes[0].address == "owner@example.test")
		#expect(mailboxes[0].isPrimary == true)
		#expect(mailboxes[1].type == "shared")

		let folders = try await client(try Fixture.transport("folders")).folders(mailboxId: "box")
		#expect(folders.map(\.name) == ["Work"])
		#expect(folders[0].color == "#2563eb")

		let counts = try await client(try Fixture.transport("counts")).counts(mailboxId: nil)
		#expect(counts.folders["inbox"] == FolderCount(total: 2, unread: 1))
		#expect(counts.customFolders["label"]?.unread == 1)
		#expect(counts.mailboxes.first { $0.mailboxId == "shared" }?.inbox == 1)

		let user = try await client(try Fixture.transport("me")).currentUser()
		#expect(user.email == "owner@example.test")
		#expect(user.role == "admin")
	}

	@Test func `the message list passes its filters through and decodes rows`() async throws {
		let transport = try Fixture.transport("list")
		let rows = try await client(transport).messages(filters: ["status": "received", "mailboxId": "box"], offset: 50, limit: 25)
		#expect(!rows.isEmpty)
		let url = try #require(transport.requests.first?.url)
		let query = Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name, $0.value) })
		#expect(query == ["status": "received", "mailboxId": "box", "offset": "50", "limit": "25"])
	}

	@Test func `an attachment is saved to a file that keeps its name`() async throws {
		let transport = StubTransport { _ in (200, ["Content-Type": "application/pdf"], Data("%PDF-1.7".utf8)) }
		let file = try await client(transport).attachment(messageId: "m 1", attachmentId: "a/1", filename: "Unter/lagen.pdf")
		defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
		#expect(try Data(contentsOf: file) == Data("%PDF-1.7".utf8))
		#expect(file.lastPathComponent == "Unter_lagen.pdf")
		#expect(transport.requests.first?.url?.absoluteString == "https://mail.example.test/api/messages/m%201/attachments/a%2F1?download=1")
	}

	@Test func `a server address with a path or trailing slash still reaches the API`() async throws {
		let access = ServerAccess(baseURL: URL(string: "https://mail.example.test/")!, accessClientId: "i", accessClientSecret: "s")
		let transport = try Fixture.transport("mailboxes")
		_ = try await APIClient(access: access, sessionToken: "t", transport: transport).mailboxes()
		#expect(transport.requests.first?.url?.absoluteString == "https://mail.example.test/api/mailboxes")
	}

	@Test func `signed-in devices are listed and one can be signed out`() async throws {
		let list = StubTransport.json(#"{"devices":[{"id":"s1","name":"Annas iPhone","signedInAt":"2026-11-20T08:00:00.000Z","lastUsedAt":null,"current":true},{"id":"s 2","name":"Annas iPad","signedInAt":"2026-11-01T08:00:00.000Z","lastUsedAt":"2026-11-27T09:30:00.000Z","current":false}]}"#)
		let devices = try await client(list).devices()
		#expect(devices.map(\.name) == ["Annas iPhone", "Annas iPad"])
		#expect(devices[0].current && !devices[1].current)
		#expect(devices[0].lastUsedAt == nil)
		#expect(devices[1].lastUsedAt != nil)
		#expect(list.requests.first?.url?.path == "/api/app/devices")

		let end = StubTransport.json(#"{"ok":true}"#)
		try await client(end).endDevice(id: "s 2")
		#expect(end.requests.first?.httpMethod == "DELETE")
		#expect(end.requests.first?.url?.absoluteString == "https://mail.example.test/api/app/devices/s%202")
		await #expect(throws: APIError.notFound) { try await client(.json(#"{"error":"Device not found"}"#, status: 404)).endDevice(id: "gone") }
	}

	@Test func `actions are sent to the routes the web uses`() async throws {
		func body(_ request: URLRequest?) throws -> [String: Any] {
			let data = try #require(request?.httpBody)
			return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
		}
		let ok = StubTransport.json(#"{"ok":true}"#)
		try await client(ok).bulk(action: "archive", messageIds: ["a", "b"], folderId: nil)
		try await client(ok).bulk(action: "folder", messageIds: ["a"], folderId: "f1")
		try await client(ok).star(messageId: "m 1", starred: true)
		let until = Date(timeIntervalSince1970: 1_800_000_000)
		try await client(ok).snooze(messageId: "m1", until: until)
		try await client(ok).snooze(messageId: "m1", until: nil)
		let requests = ok.requests
		#expect(requests.map(\.httpMethod) == ["POST", "POST", "POST", "POST", "DELETE"])
		#expect(requests.map { $0.url?.path(percentEncoded: true) } == ["/api/messages/bulk", "/api/messages/bulk", "/api/messages/m%201/star", "/api/messages/m1/snooze", "/api/messages/m1/snooze"])
		#expect(try body(requests[0])["action"] as? String == "archive")
		#expect(try body(requests[0])["messageIds"] as? [String] == ["a", "b"])
		#expect(try body(requests[0])["folderId"] == nil)
		#expect(try body(requests[1])["folderId"] as? String == "f1")
		#expect(try body(requests[2])["starred"] as? Bool == true)
		#expect(try body(requests[3])["snoozedUntil"] as? String == "2027-01-15T08:00:00.000Z")
		await #expect(throws: APIError.server(status: 400, message: "Choose a future snooze time")) {
			try await client(.json(#"{"error":"Choose a future snooze time"}"#, status: 400)).snooze(messageId: "m1", until: until)
		}
	}

	@Test func `drafts and sends use the server's own routes and shapes`() async throws {
		func body(_ request: URLRequest?) throws -> [String: Any] {
			let data = try #require(request?.httpBody)
			return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
		}
		let payload = DraftPayload(mailboxId: "box", from: "me@example.test", to: ["Anna <anna@example.org>", "ben@example.org"], cc: [], bcc: ["boss@example.org"],
		                           subject: "Hallo", html: "<p>Text</p>", text: "Text", inReplyTo: "abc@example.org", references: "abc@example.org", threadId: "t1", forwardOfMessageId: nil)
		let created = StubTransport.json(#"{"draft":{"id":"msg_1"}}"#)
		#expect(try await client(created).createDraft(payload, requestId: "AAAAAAAA-1111-4111-8111-111111111111") == "msg_1")
		let draftBody = try body(created.requests.first)
		#expect(created.requests.first?.url?.path == "/api/drafts")
		#expect(draftBody["requestId"] as? String == "aaaaaaaa-1111-4111-8111-111111111111", "the server takes lower-case ids")
		#expect(draftBody["to"] as? String == "Anna <anna@example.org>, ben@example.org")
		#expect(draftBody["inReplyTo"] as? String == "abc@example.org")

		var forward = payload
		forward.forwardOfMessageId = "m1"
		let forwarded = StubTransport.json(#"{"draft":{"id":"msg_2","attachments":[]}}"#)
		_ = try await client(forwarded).createDraft(forward, requestId: "aaaaaaaa-1111-4111-8111-111111111111")
		#expect(try body(forwarded.requests.first)["forwardOfMessageId"] as? String == "m1")
		#expect(try body(forwarded.requests.first)["requestId"] == nil, "the server refuses a request id together with a forward")

		await #expect(throws: APIError.notFound) { try await client(.json(#"{"error":"Draft already completed"}"#, status: 409)).createDraft(payload, requestId: "x") }

		let file = FileManager.default.temporaryDirectory.appending(path: "mailflare-send-\(UUID().uuidString).txt")
		try Data("hello".utf8).write(to: file)
		defer { try? FileManager.default.removeItem(at: file) }
		let sent = StubTransport.json(#"{"ok":true}"#)
		try await client(sent).send(payload, draftId: "msg_1", attachments: [OutgoingAttachment(filename: "note.txt", type: "text/plain", file: file)], linkExpiryDays: nil)
		let sendBody = try body(sent.requests.first)
		#expect(sent.requests.first?.url?.path == "/api/send")
		#expect(sendBody["draftId"] as? String == "msg_1")
		#expect(sendBody["to"] as? [String] == ["Anna <anna@example.org>", "ben@example.org"])
		#expect(sendBody["bcc"] as? [String] == ["boss@example.org"])
		#expect(sendBody["cc"] == nil)
		#expect(sendBody["mailboxId"] as? String == "box")
		let attachments = try #require(sendBody["attachments"] as? [[String: String]])
		#expect(attachments == [["filename": "note.txt", "type": "text/plain", "contentBase64": "aGVsbG8="]])
		#expect(sendBody["linkExpiryDays"] == nil)
		await #expect(throws: APIError.notFound) { try await client(.json(#"{"error":"Draft not found"}"#, status: 404)).send(payload, draftId: "gone", attachments: [], linkExpiryDays: nil) }

		let patch = StubTransport.json(#"{"draft":{"id":"msg_1"}}"#)
		try await client(patch).updateDraft(id: "msg_1", payload)
		#expect(patch.requests.first?.httpMethod == "PATCH")
		let book = StubTransport.json(#"{"recipients":[{"email":"anna@example.org","name":"Anna","sends":4,"lastSentAt":1,"lastSeenAt":null,"source":"manual"},{"email":"ben@example.org","name":null,"sends":1,"lastSentAt":null,"lastSeenAt":null,"source":null}]}"#)
		#expect(try await client(book).recipients() == [RecipientCandidate(email: "anna@example.org", name: "Anna"), RecipientCandidate(email: "ben@example.org")])
	}

	// MARK: Uploads of large files

	private func sentBody(_ transport: StubTransport) throws -> [String: Any] {
		let data = try #require(transport.requests.first?.httpBody)
		return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
	}

	@Test func `startUpload posts the four fields and decodes the upload`() async throws {
		let transport = StubTransport.json(#"{"id":"att_1","partSize":67108864,"parts":3,"uploaded":[1]}"#)
		let start = try await client(transport).startUpload(draftId: "d1", name: "movie.mov", size: 150_000_000, contentType: "video/quicktime", fingerprint: "fp")
		#expect(start == .upload(id: "att_1", partSize: 67_108_864, parts: 3, uploaded: [1]))
		let request = try #require(transport.requests.first)
		#expect(request.httpMethod == "POST")
		#expect(request.url?.path == "/api/drafts/d1/uploads")
		let sent = try sentBody(transport)
		#expect(sent["name"] as? String == "movie.mov")
		#expect(sent["size"] as? Int == 150_000_000)
		#expect(sent["contentType"] as? String == "video/quicktime")
		#expect(sent["fingerprint"] as? String == "fp")
		#expect(sent.count == 4)
	}

	@Test func `an empty file is stored at once`() async throws {
		let transport = StubTransport.json(#"{"attachment":{"id":"att_0","filename":"empty.txt"}}"#)
		let start = try await client(transport).startUpload(draftId: "d1", name: "empty.txt", size: 0, contentType: "text/plain", fingerprint: "fp")
		#expect(start == .stored(attachmentId: "att_0"))
	}

	@Test func `a missing link service and a file that is too large have their own errors`() async {
		let off = StubTransport.json(#"{"error":"Download links are not set up","code":"LINKS_UNAVAILABLE"}"#, status: 409)
		await #expect(throws: APIError.linksUnavailable) { try await client(off).startUpload(draftId: "d1", name: "a", size: 1, contentType: "x/y", fingerprint: "") }
		let big = StubTransport.json(#"{"error":"File is too large"}"#, status: 413)
		await #expect(throws: APIError.tooLarge("File is too large")) { try await client(big).startUpload(draftId: "d1", name: "a", size: 1, contentType: "x/y", fingerprint: "") }
		// Any other 409 stays what it was.
		let other = StubTransport.json(#"{"error":"Draft changed","code":"draft_changed"}"#, status: 409)
		await #expect(throws: APIError.server(status: 409, message: "Draft changed")) { try await client(other).startUpload(draftId: "d1", name: "a", size: 1, contentType: "x/y", fingerprint: "") }
	}

	@Test func `a send whose delivery the server cannot confirm says so`() async {
		let payload = DraftPayload(mailboxId: "box", from: "me@example.test", to: ["a@example.org"], cc: [], bcc: [], subject: "s", html: "<p>x</p>", text: "x")
		for code in ["delivery_unknown", "delivery_status_pending"] {
			let unclear = StubTransport.json(#"{"error":"Check Sent before sending again.","code":"\#(code)"}"#, status: 500)
			await #expect(throws: APIError.deliveryUnclear) { try await client(unclear).send(payload, draftId: "d1", attachments: [], linkExpiryDays: nil) }
		}
		// Any other 500 stays a server error, which the outbox tries again.
		let down = StubTransport.json(#"{"error":"Send failed"}"#, status: 500)
		await #expect(throws: APIError.server(status: 500, message: "Send failed")) { try await client(down).send(payload, draftId: "d1", attachments: [], linkExpiryDays: nil) }
	}

	@Test func `a part request carries the auth headers and no body`() throws {
		let request = try client(StubTransport.json("{}")).partRequest(draftId: "d1", uploadId: "att_1", part: 2)
		#expect(request.httpMethod == "PUT")
		#expect(request.url?.path == "/api/drafts/d1/uploads/att_1")
		#expect(request.url?.query == "part=2")
		#expect(request.value(forHTTPHeaderField: "CF-Access-Client-Id") == "id.access")
		#expect(request.value(forHTTPHeaderField: "CF-Access-Client-Secret") == "secret")
		#expect(request.value(forHTTPHeaderField: "X-Mailflare-Session") == "dev_token")
		#expect(request.value(forHTTPHeaderField: "Content-Type") == "application/octet-stream")
		#expect(request.value(forHTTPHeaderField: "Authorization") == nil)
		#expect(request.httpBody == nil)
	}

	@Test func `completing an upload answers the attachment id`() async throws {
		let transport = StubTransport.json(#"{"attachment":{"id":"att_1","filename":"movie.mov"}}"#)
		#expect(try await client(transport).completeUpload(draftId: "d1", uploadId: "att_1") == "att_1")
		#expect(transport.requests.first?.httpMethod == "POST")
		#expect(transport.requests.first?.url?.path == "/api/drafts/d1/uploads/att_1")
	}

	@Test func `abandoning an upload, removing a file and deleting a draft treat 404 as done`() async throws {
		let gone = StubTransport.json(#"{"error":"Upload not found"}"#, status: 404)
		try await client(gone).abandonUpload(draftId: "d1", uploadId: "att_1")
		try await client(gone).removeDraftAttachment(draftId: "d1", attachmentId: "att_1")
		try await client(gone).deleteDraft(id: "d1")
		#expect(gone.requests.map(\.httpMethod) == ["DELETE", "DELETE", "DELETE"])
		#expect(gone.requests.map { $0.url?.path } == ["/api/drafts/d1/uploads/att_1", "/api/drafts/d1/attachments/att_1", "/api/drafts/d1"])
		// Other failures still count.
		let down = StubTransport.json(#"{"error":"boom"}"#, status: 500)
		await #expect(throws: APIError.server(status: 500, message: "boom")) { try await client(down).abandonUpload(draftId: "d1", uploadId: "att_1") }
	}

	@Test func `a send holds back the large files and carries the link lifetime`() async throws {
		let dir = FileManager.default.temporaryDirectory
		let small = dir.appending(path: "mailflare-small-\(UUID().uuidString).txt")
		try Data("hello".utf8).write(to: small)
		defer { try? FileManager.default.removeItem(at: small) }
		// The large file is not on disk at all: sending must not read it.
		let large = dir.appending(path: "mailflare-large-\(UUID().uuidString).mov")
		let payload = DraftPayload(mailboxId: "box", from: "me@example.test", to: ["a@example.org"], cc: [], bcc: [], subject: "s", html: "<p>x</p>", text: "x")
		let transport = StubTransport.json(#"{"ok":true}"#)
		try await client(transport).send(payload, draftId: "d1", attachments: [
			OutgoingAttachment(filename: "note.txt", type: "text/plain", file: small, size: 5),
			OutgoingAttachment(filename: "movie.mov", type: "video/quicktime", file: large, size: 150_000_000, large: true),
		], linkExpiryDays: 7)
		let sent = try sentBody(transport)
		let attachments = try #require(sent["attachments"] as? [[String: String]])
		#expect(attachments.map { $0["filename"] } == ["note.txt"])
		#expect(sent["linkExpiryDays"] as? Int == 7)
	}

	@Test func `a send of only large files has no attachments entry`() async throws {
		let payload = DraftPayload(mailboxId: "box", from: "me@example.test", to: ["a@example.org"], cc: [], bcc: [], subject: "s", html: "<p>x</p>", text: "x")
		let transport = StubTransport.json(#"{"ok":true}"#)
		try await client(transport).send(payload, draftId: "d1", attachments: [OutgoingAttachment(filename: "m.mov", type: "video/quicktime", file: URL(filePath: "/nonexistent"), size: 9_000_000, large: true)], linkExpiryDays: 30)
		let sent = try sentBody(transport)
		#expect(sent["attachments"] == nil)
		#expect(sent["linkExpiryDays"] as? Int == 30)
	}
}
