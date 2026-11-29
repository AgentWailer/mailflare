import Foundation
import Testing
import MailflareKit
@testable import Mailflare

@MainActor @Suite struct AssistantModelTests {
	private func session(_ transport: RouteTransport) throws -> AccountSession {
		let access = ServerAccess(baseURL: URL(string: "https://mail.example.test")!, accessClientId: "i", accessClientSecret: "s")
		let account = AccountCredentials(userId: "u1", email: "me@example.test", name: "Me", role: "user", sessionToken: "dev_u1")
		let api = APIClient(access: access, sessionToken: "dev_u1", transport: transport)
		let store = try MailStore.inMemory()
		return AccountSession(account: account, api: api, store: store, engine: SyncEngine(api: api, store: store))
	}

	private func defaults() -> UserDefaults { UserDefaults(suiteName: "mailflare-assistant-tests-\(UUID().uuidString)")! }

	private func settle(_ model: AssistantModel) async throws {
		for _ in 0..<200 where model.isRunning { try await Task.sleep(for: .milliseconds(10)) }
	}

	@Test func `a question is answered into the conversation, and the chat is gone on with the next time`() async throws {
		let transport = RouteTransport.signedIn()
		transport.answer("/api/agent/conversations", #"{"conversations":[{"id":"conv_1","title":"Was ist neu?"}]}"#)
		transport.answer("/api/agent/chat", [
			#"{"type":"conversation","conversationId":"conv_1"}"#,
			#"{"type":"tool","id":"call_1","name":"move_email","state":"complete","recordId":"chat_7","result":{"action":"move_email","status":"pending_approval","emailIds":["m1"],"destination":"archived","emails":[{"id":"m1","subject":"Angebot"}]}}"#,
			#"{"type":"text","text":"Soll das ins Archiv?"}"#,
			#"{"type":"done"}"#,
		].joined(separator: "\n"))
		transport.answer("/api/agent/actions/confirm", #"{"action":"move_email","status":"approved","emailIds":["m1"],"destination":"archived","result":{"moved":1}}"#)
		transport.answer("/api/agent/conversations/conv_1", #"{"messages":[{"id":"c1","role":"user","content":"Was ist neu?","createdAt":"2026-11-29T07:00:00.000Z"},{"id":"c2","role":"assistant","content":"Soll das ins Archiv?","createdAt":"2026-11-29T07:00:03.000Z"}]}"#)
		let kept = defaults()
		let session = try session(transport)
		let model = AssistantModel(request: AssistantRequest(mailboxId: "box"), session: session, defaults: kept)
		await model.load()
		#expect(model.messages.isEmpty && model.conversations.map(\.title) == ["Was ist neu?"])
		model.send("  Was ist neu?  ")
		#expect(model.isRunning)
		try await settle(model)
		#expect(model.conversationId == "conv_1" && model.problem == nil)
		let turn = try #require(model.turns.first)
		#expect(model.turns.count == 1 && turn.user?.content == "Was ist neu?" && turn.assistant?.content == "Soll das ins Archiv?" && !turn.running)
		let waiting = try #require(turn.activity.first(where: AssistantLogic.awaitsApproval))
		#expect(AssistantWords.approveTitle(for: try #require(AssistantLogic.proposal(waiting.content)), words: Presentation(language: "de")) == "Verschieben nach Archiv freigeben")
		await model.approve(waiting)
		#expect(model.turns.first?.activity.contains(where: AssistantLogic.awaitsApproval) == false, "an approved action is not offered again")
		#expect(transport.paths().contains("/api/agent/actions/confirm"))

		let later = AssistantModel(request: AssistantRequest(mailboxId: "box"), session: session, defaults: kept)
		await later.load()
		#expect(later.conversationId == "conv_1" && later.messages.count == 2, "the last chat of this mailbox is open again")
		let about = AssistantModel(request: AssistantRequest(mailboxId: "box", messageId: "m1"), session: session, defaults: kept)
		await about.load()
		#expect(about.messages.isEmpty, "a message brought along starts a chat of its own")
	}

	@Test func `a refused question leaves no empty answer behind and says why`() async throws {
		let transport = RouteTransport.signedIn()
		transport.answer("/api/agent/chat", status: 400, #"{"error":"AI provider is not configured"}"#)
		let model = AssistantModel(request: AssistantRequest(mailboxId: "box"), session: try session(transport), defaults: defaults())
		model.send("Hallo")
		try await settle(model)
		#expect(model.messages.map(\.role) == [.user])
		#expect(model.problem?.isEmpty == false && model.problem != "AI provider is not configured", "the reason is said in the app's own words")
	}

	@Test func `the assistant's writing is drawn with its lists, headings and links`() {
		let text = AssistantWords.attributed("## Heute\n- **Anna** schreibt\n- [Abrechnung](/invoices/m1)")
		#expect(String(text.characters) == "Heute\n• Anna schreibt\n• Abrechnung")
		#expect(text.runs.contains { $0.link?.path == "/invoices/m1" })
		#expect(AssistantWords.duration(900) == "<1s" && AssistantWords.duration(12_400) == "12s" && AssistantWords.duration(125_000) == "2m 05s")
	}
}
