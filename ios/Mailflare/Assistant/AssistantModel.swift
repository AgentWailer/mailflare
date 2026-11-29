import Foundation
import Observation
import MailflareKit

/// Opens the assistant from anywhere in the app.
@Observable
final class AssistantCoordinator {
	var request: AssistantRequest?
}

/// What the assistant is opened for: a mailbox, and the message on screen if there is one.
struct AssistantRequest: Hashable, Identifiable {
	let mailboxId: String
	var messageId: String?
	var id: Self { self }
}

/// One conversation with the assistant on screen.
@Observable
final class AssistantModel {
	private(set) var messages: [AgentMessage] = []
	private(set) var conversations: [AgentConversation] = []
	private(set) var conversationId: String?
	private(set) var isRunning = false
	private(set) var isLoading = false
	private(set) var problem: String?
	/// The entry or draft an approval is under way for.
	private(set) var approvingId: String?
	/// A draft opened for review before it is sent.
	var review: AgentSendReview?
	private(set) var reviewProblem: String?
	private(set) var isSending = false

	let session: AccountSession
	let request: AssistantRequest
	private var task: Task<Void, Never>?
	private let defaults: UserDefaults

	init(request: AssistantRequest, session: AccountSession, defaults: UserDefaults = .standard) {
		self.request = request
		self.session = session
		self.defaults = defaults
	}

	private var rememberedKey: String { "assistant.conversation.\(session.account.userId).\(request.mailboxId)" }

	var turns: [AgentTurn] { AssistantLogic.turns(messages) }
	var draftActions: [AgentDraftAction] { AssistantLogic.draftActions(in: messages) }

	static func message(for error: any Error) -> String {
		guard let error = error as? APIError else { return String(localized: "The assistant failed. Try again.") + Self.detail(of: error) }
		switch error {
		case .server(_, "Assistant is disabled"?): return String(localized: "The assistant has been switched off by the administration.")
		case .server(_, "AI provider is not configured"?): return String(localized: "No AI provider is set up. That is done on the web under Admin → Assistant.")
		case .rateLimited: return String(localized: "Too many AI requests. Try again shortly.")
		default: return error.userMessage
		}
	}

	/// What the system called a failure that is none of the server's answers, such as a connection
	/// that broke while the answer was arriving. Short, and enough to tell one cause from another.
	static func detail(of error: any Error) -> String {
		let underlying = error as NSError
		return " (\(underlying.domain.replacingOccurrences(of: "NSURLErrorDomain", with: "URL")) \(underlying.code))"
	}

	/// Brings the earlier chats and goes on with the one that was open last.
	func load() async {
		isLoading = true
		defer { isLoading = false }
		conversations = (try? await session.api.agentConversations(mailboxId: request.mailboxId)) ?? []
		// A message brought along starts a chat of its own; without one the last chat goes on.
		guard request.messageId == nil, messages.isEmpty, let saved = defaults.string(forKey: rememberedKey), conversations.contains(where: { $0.id == saved }) else { return }
		await open(saved)
	}

	func open(_ id: String) async {
		stop()
		problem = nil
		isLoading = true
		defer { isLoading = false }
		do {
			messages = try await session.api.agentHistory(conversationId: id, mailboxId: request.mailboxId)
			conversationId = id
			defaults.set(id, forKey: rememberedKey)
		} catch {
			problem = String(localized: "The conversation could not be loaded.")
		}
	}

	func newChat() {
		stop()
		messages = []
		conversationId = nil
		problem = nil
		defaults.removeObject(forKey: rememberedKey)
	}

	func delete(_ id: String) async {
		do {
			try await session.api.deleteAgentConversation(id: id)
			conversations.removeAll { $0.id == id }
			if conversationId == id { newChat() }
		} catch {
			problem = String(localized: "The conversation could not be deleted.")
		}
	}

	/// Asks the assistant. The answer is written into the conversation as it arrives.
	func send(_ text: String) {
		let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !text.isEmpty, !isRunning else { return }
		problem = nil
		let started = Date()
		let assistantId = "local-\(UUID().uuidString)"
		messages.append(AgentMessage(id: "local-\(UUID().uuidString)", role: .user, content: text, createdAt: started))
		messages.append(AgentMessage(id: assistantId, role: .assistant, content: "", pending: true))
		isRunning = true
		let api = session.api
		let mailboxId = request.mailboxId
		let conversation = conversationId
		task = Task { [weak self] in
			do {
				for try await event in try await api.agentChat(mailboxId: mailboxId, conversationId: conversation, text: text) {
					guard let self, !Task.isCancelled else { return }
					if case .conversation(let id) = event {
						self.conversationId = id
						self.defaults.set(id, forKey: self.rememberedKey)
					}
					AssistantLogic.apply(event, to: &self.messages, assistantId: assistantId)
				}
			} catch is CancellationError {
			} catch {
				self?.fail(assistantId, Self.message(for: error))
			}
			self?.finish(assistantId, started: started)
		}
	}

	private func fail(_ assistantId: String, _ message: String) {
		guard let index = messages.firstIndex(where: { $0.id == assistantId }) else { return }
		// An answer that never started is taken away again; the reason stands above the field.
		if messages[index].content.isEmpty { messages.remove(at: index) } else { messages[index].pending = false }
		problem = message
		Haptics.play(.error)
	}

	private func finish(_ assistantId: String, started: Date) {
		isRunning = false
		task = nil
		for index in messages.indices where messages[index].toolState == .running { messages[index].toolState = .failed }
		if let index = messages.firstIndex(where: { $0.id == assistantId }) {
			messages[index].pending = false
			messages[index].durationMs = Int(Date().timeIntervalSince(started) * 1000)
			// A turn that only used tools and said nothing still closes.
			if messages[index].content.isEmpty && !messages.contains(where: { $0.role == .tool || $0.role == .reasoning }) { messages.remove(at: index) }
		}
		// The first question names a new chat in the list of earlier ones.
		if let conversationId, !conversations.contains(where: { $0.id == conversationId }) {
			Task { conversations = (try? await session.api.agentConversations(mailboxId: request.mailboxId)) ?? conversations }
		}
		// The assistant may have written a draft; the lists should know.
		Task { await session.engine.syncNow() }
	}

	func stop() {
		task?.cancel()
	}

	// MARK: Approvals

	/// Carries out an action the assistant prepared, such as moving mail.
	func approve(_ item: AgentMessage) async {
		guard let recordId = item.recordId, approvingId == nil else { return }
		approvingId = item.id
		defer { approvingId = nil }
		do {
			let content = try await session.api.confirmAgentAction(toolMessageId: recordId)
			if let index = messages.firstIndex(where: { $0.id == item.id }) { messages[index].content = content }
			Haptics.play(.success)
			await session.engine.syncNow()
		} catch {
			problem = (error as? APIError)?.userMessage ?? String(localized: "The action could not be approved.")
			Haptics.play(.error)
		}
	}

	/// Opens the review of a draft: the message exactly as it would go out.
	func reviewDraft(_ action: AgentDraftAction) async {
		guard approvingId == nil else { return }
		approvingId = action.draftId
		defer { approvingId = nil }
		reviewProblem = nil
		do {
			review = try await session.api.requestAgentSend(draftId: action.draftId, revision: action.revision)
		} catch {
			problem = (error as? APIError)?.userMessage ?? String(localized: "The review of the draft could not be opened.")
			Haptics.play(.error)
		}
	}

	/// Sends the reviewed draft. True when it went.
	func confirmSend(draftId: String?) async -> Bool {
		guard let review, !isSending else { return false }
		isSending = true
		defer { isSending = false }
		reviewProblem = nil
		do {
			_ = try await session.api.confirmAgentSend(approvalId: review.approvalId)
			if let draftId { messages = AssistantLogic.markDraftSent(messages, draftId: draftId) }
			Haptics.play(.success)
			Task { await session.engine.syncNow() }
			return true
		} catch {
			let said = (error as? APIError).flatMap { error -> String? in if case .server(_, let message?) = error { return message } else { return nil } }
			reviewProblem = said ?? ((error as? APIError) == .offline ? APIError.offline.userMessage : String(localized: "The message could not be sent. Check the draft."))
			Haptics.play(.error)
			return false
		}
	}
}

/// The assistant's words for what its tools did.
enum AssistantWords {
	/// One line for a tool's entry: what it is doing, or what it did and to how many messages.
	static func label(for item: AgentMessage, words: Presentation = .current) -> String {
		let name = item.toolName ?? ""
		guard AssistantLogic.toolNames.contains(name) else {
			let plain = name.replacingOccurrences(of: "_", with: " ")
			return plain.isEmpty ? words.text("Tool") : plain.prefix(1).uppercased() + plain.dropFirst()
		}
		if item.toolState == .running { return words.text("agent.tool.\(name).running") }
		if let count = AssistantLogic.emailCount(item.content) {
			switch name {
			case "search_emails": return words.text("Searched %lld messages", count)
			case "list_emails": return words.text("Listed %lld messages", count)
			case "get_thread": return words.text("Read %lld messages of the conversation", count)
			case "move_email", "move_emails":
				return words.text(AssistantLogic.proposal(item.content)?.status == .approved ? "Moved %lld messages" : "Prepared %lld messages for approval", count)
			default: break
			}
		}
		return words.text("agent.tool.\(name).completed")
	}

	static func approveTitle(for proposal: AgentActionProposal, words: Presentation = .current) -> String {
		switch proposal.action {
		case "discard_draft": return words.text("Approve discarding")
		case "mark_email_read": return words.text("Approve the change of status")
		default:
			let place: String
			switch proposal.destination {
			case "inbox": place = words.name(of: .inbox)
			case "archived": place = words.name(of: .archived)
			case "trash": place = words.name(of: .trash)
			case "spam": place = words.name(of: .spam)
			default: place = proposal.destination ?? ""
			}
			return words.text("Approve moving to %@", place)
		}
	}

	static func duration(_ milliseconds: Int) -> String {
		if milliseconds < 1000 { return "<1s" }
		let seconds = Int((Double(milliseconds) / 1000).rounded())
		return seconds < 60 ? "\(seconds)s" : "\(seconds / 60)m \(String(format: "%02d", seconds % 60))s"
	}

	/// The assistant writes Markdown. Lists and headings are turned into plain lines first,
	/// because only the marks inside a line are drawn.
	static func attributed(_ markdown: String) -> AttributedString {
		let lines = markdown.split(separator: "\n", omittingEmptySubsequences: false).map { line -> String in
			var text = String(line)
			if let match = text.firstMatch(of: /^(\s*)[-*+]\s+/) { text = match.1 + "• " + text[match.range.upperBound...] }
			if let match = text.firstMatch(of: /^#{1,6}\s+(.*)$/) { text = "**\(match.1.replacing("**", with: ""))**" }
			return text
		}
		let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible)
		return (try? AttributedString(markdown: lines.joined(separator: "\n"), options: options)) ?? AttributedString(markdown)
	}
}
