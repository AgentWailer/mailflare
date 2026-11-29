import Foundation
import Testing
@testable import MailflareKit

@Suite struct AssistantTests {
	private func client(_ transport: StubTransport) -> APIClient {
		APIClient(access: testAccess, sessionToken: "dev_token", transport: transport)
	}

	private func body(_ request: URLRequest?) throws -> [String: Any] {
		let data = try #require(request?.httpBody)
		let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
		return try #require(object)
	}

	@Test func `an answer is read line by line into the conversation`() async throws {
		let stream = [
			#"{"type":"conversation","conversationId":"conv_1"}"#,
			#"{"type":"text","text":"Ich schaue nach."}"#,
			#"{"type":"reclassify","text":"Ich schaue nach."}"#,
			#"{"type":"tool","id":"call_1","name":"search_emails","state":"running"}"#,
			#"{"type":"tool","id":"call_1","name":"search_emails","state":"complete","result":{"emails":[{"id":"m1","subject":"Angebot","from":"anna@example.org"}]},"recordId":"chat_9"}"#,
			#"{"type":"something new"}"#,
			#"{"type":"text","text":"Eine Mail von "}"#,
			#"{"type":"text","text":"Anna."}"#,
			#"{"type":"done"}"#,
		].joined(separator: "\n")
		let transport = StubTransport { _ in (200, ["Content-Type": "application/x-ndjson; charset=utf-8"], Data(stream.utf8)) }
		var messages = [AgentMessage(id: "u", role: .user, content: "Was gibt es Neues?"), AgentMessage(id: "a", role: .assistant, content: "", pending: true)]
		var conversation: String?
		for try await event in try await client(transport).agentChat(mailboxId: "box", conversationId: nil, text: "Was gibt es Neues?") {
			if case .conversation(let id) = event { conversation = id }
			AssistantLogic.apply(event, to: &messages, assistantId: "a")
		}
		#expect(conversation == "conv_1")
		#expect(messages.map(\.id) == ["u", "a:reasoning", "call_1", "a"], "what the assistant did stands before what it said")
		#expect(messages[1].content == "Ich schaue nach.", "text before a tool call was thinking aloud")
		#expect(messages[2].toolState == .used && messages[2].recordId == "chat_9")
		#expect(AssistantLogic.emailCount(messages[2].content) == 1)
		#expect(messages[3].content == "Eine Mail von Anna.")
		let sent = try body(transport.requests.first)
		#expect(sent["mailboxId"] as? String == "box" && sent["text"] as? String == "Was gibt es Neues?" && sent["conversationId"] == nil)
		#expect(transport.requests.first?.url?.path == "/api/agent/chat")
	}

	@Test func `a refused question says why instead of streaming`() async throws {
		let transport = StubTransport.json(#"{"error":"AI provider is not configured"}"#, status: 400)
		await #expect(throws: APIError.server(status: 400, message: "AI provider is not configured")) {
			_ = try await client(transport).agentChat(mailboxId: "box", conversationId: "conv_1", text: "Hallo")
		}
		let limited = StubTransport.json(#"{"error":"Rate limit exceeded"}"#, status: 429)
		await #expect(throws: APIError.rateLimited(retryAfter: 60)) {
			_ = try await client(limited).agentChat(mailboxId: "box", conversationId: nil, text: "Hallo")
		}
	}

	@Test func `a stored conversation comes back with thinking and tools told apart`() async throws {
		let transport = StubTransport.json(#"{"messages":[{"id":"c1","conversationId":"conv","role":"user","content":"Frage","toolName":null,"createdAt":"2026-11-29T07:00:00.000Z"},{"id":"c2","role":"tool","toolName":"__reasoning__","content":"Überlegung","createdAt":"2026-11-29T07:00:01.000Z"},{"id":"c3","role":"tool","toolName":"move_email","content":"{\"action\":\"move_email\",\"status\":\"pending_approval\",\"emailIds\":[\"m1\"],\"destination\":\"archived\",\"emails\":[{\"id\":\"m1\",\"subject\":\"Angebot\"}]}","createdAt":"2026-11-29T07:00:02.000Z"},{"id":"c4","role":"assistant","content":"Soll ich archivieren?","createdAt":"2026-11-29T07:00:04.000Z"}]}"#)
		let history = try await client(transport).agentHistory(conversationId: "conv", mailboxId: "box")
		#expect(history.map(\.role) == [.user, .reasoning, .tool, .assistant])
		#expect(history[2].recordId == "c3", "an approval names the stored entry")
		let turns = AssistantLogic.turns(history)
		#expect(turns.count == 1 && turns[0].activity.count == 2 && turns[0].durationMs == 4000 && !turns[0].running)
		#expect(AssistantLogic.awaitsApproval(history[2]))
		let proposal = try #require(AssistantLogic.proposal(history[2].content))
		#expect(proposal.destination == "archived" && proposal.emails.map(\.subject) == ["Angebot"])
		#expect(!AssistantLogic.awaitsApproval(history[3]))
	}

	@Test func `drafts keep their newest revision and lose their buttons once sent`() {
		func tool(_ id: String, _ content: String, state: AgentMessage.ToolState = .used) -> AgentMessage {
			AgentMessage(id: id, role: .tool, content: content, toolName: "draft_reply", toolState: state)
		}
		var messages = [
			tool("t1", #"{"draftId":"d1","revision":1}"#),
			tool("t2", #"{"draftId":"d2","revision":1,"scheduledAt":"2026-12-01T08:00:00.000Z"}"#),
			tool("t3", #"{"draftId":"d1","revision":2}"#),
			tool("t4", #"{"draftId":"d3","revision":1}"#, state: .failed),
			tool("t5", #"{"draftId":"d4","revision":true}"#),
		]
		let actions = AssistantLogic.draftActions(in: messages)
		#expect(actions.map(\.draftId) == ["d1", "d2"])
		#expect(actions[0].revision == 2 && actions[0].messageId == "t3")
		#expect(actions[1].scheduledAt == "2026-12-01T08:00:00.000Z")
		messages = AssistantLogic.markDraftSent(messages, draftId: "d1")
		#expect(AssistantLogic.draftActions(in: messages).map(\.draftId) == ["d2"])
	}

	@Test func `the writing help sends what the server's schema asks for and names refusals by their code`() async throws {
		let transport = StubTransport.json(#"{"text":"Guten Tag,\n\nvielen Dank."}"#)
		let text = try await client(transport).refine(RefineRequest(mailboxId: "box", action: .reply, instruction: "kurz zusagen", mode: .shorter, language: .de, subject: "Re: Termin", from: "me@example.test", to: "anna@example.org", threadId: "t1"))
		#expect(text == "Guten Tag,\n\nvielen Dank.")
		let sent = try body(transport.requests.first)
		#expect(sent["action"] as? String == "reply" && sent["mode"] as? String == "shorter" && sent["language"] as? String == "de")
		#expect((sent["replyContext"] as? [String: Any])?["threadId"] as? String == "t1")
		#expect((sent["protectedTokens"] as? [Any])?.isEmpty == true)
		let refused = StubTransport.json(#"{"code":"not_configured"}"#, status: 503)
		await #expect(throws: APIError.server(status: 503, message: "not_configured")) {
			_ = try await client(refused).refine(RefineRequest(mailboxId: "box", action: .refine, text: "Hallo"))
		}
	}

	@Test func `a draft is only reported sent when the server says so`() async throws {
		let sent = StubTransport.json(#"{"status":"sent","messageId":"m9","scheduled":false}"#)
		#expect(try await client(sent).confirmAgentSend(approvalId: "approval_1") == "m9")
		#expect(sent.requests.first?.url?.path == "/api/agent/approvals/approval_1/confirm")
		let expired = StubTransport.json(#"{"status":"expired","messageId":null}"#)
		await #expect(throws: APIError.self) { _ = try await client(expired).confirmAgentSend(approvalId: "approval_1") }
	}

	@Test func `links of the assistant lead to messages and drafts in the app`() {
		#expect(AssistantLogic.messageLink(URL(string: "/inbox/msg_1")!)?.id == "msg_1")
		let draft = AssistantLogic.messageLink(URL(string: "/drafts/d%201")!)
		#expect(draft?.id == "d 1" && draft?.isDraft == true)
		#expect(AssistantLogic.messageLink(URL(string: "/folders/f1/msg_2")!)?.id == "msg_2")
		#expect(AssistantLogic.messageLink(URL(string: "https://example.org/inbox/msg_1")!) == nil)
		#expect(AssistantLogic.messageLink(URL(string: "/settings")!) == nil)
	}
}
