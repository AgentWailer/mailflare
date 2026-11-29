import Foundation

/// How a conversation with the assistant is read: a port of `src/components/agent/utils.ts`,
/// so both show the same turns, drafts and approvals for the same history.
public enum AssistantLogic {
	public static let toolNames: Set<String> = [
		"list_emails", "get_email", "get_thread", "search_emails", "find_contacts", "draft_email", "draft_reply", "mark_email_read", "move_email", "move_emails",
		"discard_draft", "get_schedule", "search_events", "get_event", "create_event", "update_events", "delete_events", "find_free_time", "get_calendars",
	]

	/// A tool's answer as an object, when it is one.
	public static func object(_ content: String) -> [String: Any]? {
		guard content.hasPrefix("{") else { return nil }
		return (try? JSONSerialization.jsonObject(with: Data(content.utf8))) as? [String: Any]
	}

	private static func number(_ value: Any?) -> Int? {
		// A Boolean is a number to Foundation, and `true` is no revision.
		guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
		return number.intValue
	}

	private static func draft(in result: [String: Any]) -> (draftId: String, revision: Int)? {
		guard result["status"] as? String != "sent", let draftId = result["draftId"] as? String, let revision = number(result["revision"]) else { return nil }
		return (draftId, revision)
	}

	/// The drafts a conversation left to act on: the newest revision of each, without those sent.
	public static func draftActions(in messages: [AgentMessage]) -> [AgentDraftAction] {
		var order: [String] = []
		var byDraft: [String: AgentDraftAction] = [:]
		for item in messages where item.role == .tool && item.toolState != .running && item.toolState != .failed {
			guard let result = object(item.content) else { continue }
			if result["status"] as? String == "sent", let draftId = result["draftId"] as? String {
				byDraft[draftId] = nil
				order.removeAll { $0 == draftId }
				continue
			}
			guard let draft = draft(in: result) else { continue }
			let current = byDraft[draft.draftId]
			if let current, draft.revision < current.revision { continue }
			let scheduledAt = result.keys.contains("scheduledAt") ? (result["scheduledAt"] as? String).flatMap { $0.isEmpty ? nil : $0 } : current?.scheduledAt
			if current == nil { order.append(draft.draftId) }
			byDraft[draft.draftId] = AgentDraftAction(messageId: item.id, draftId: draft.draftId, revision: draft.revision, scheduledAt: scheduledAt)
		}
		return order.compactMap { byDraft[$0] }
	}

	/// After a draft went out, its entries say so, which takes its buttons away.
	public static func markDraftSent(_ messages: [AgentMessage], draftId: String) -> [AgentMessage] {
		messages.map { item in
			guard item.role == .tool, var result = object(item.content), result["draftId"] as? String == draftId else { return item }
			result["status"] = "sent"
			var changed = item
			if let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) { changed.content = String(decoding: data, as: UTF8.self) }
			return changed
		}
	}

	public static func emails(in result: [String: Any]) -> [AgentEmailReference] {
		func reference(_ value: Any) -> AgentEmailReference? {
			guard let item = value as? [String: Any], let id = item["id"] as? String else { return nil }
			return AgentEmailReference(id: id, subject: item["subject"] as? String, status: item["status"] as? String, from: item["from"] as? String, snippet: item["snippet"] as? String)
		}
		if let list = result["emails"] as? [Any] { return list.compactMap(reference) }
		if result["id"] is String, result["subject"] is String { return [reference(result)].compactMap { $0 } }
		return []
	}

	/// The approval a tool's answer asks for, if it asks for one.
	public static func proposal(_ content: String) -> AgentActionProposal? {
		guard let value = object(content), let action = value["action"] as? String, ["move_email", "move_emails", "mark_email_read", "discard_draft"].contains(action),
		      let status = (value["status"] as? String).flatMap(AgentActionProposal.Status.init) else { return nil }
		return AgentActionProposal(action: action, status: status, destination: value["destination"] as? String, emails: emails(in: value))
	}

	/// True when this entry still waits for the user's approval of an action (not of a draft).
	public static func awaitsApproval(_ item: AgentMessage) -> Bool {
		guard item.role == .tool, let proposal = proposal(item.content), proposal.status == .pendingApproval else { return false }
		return object(item.content).flatMap(draft(in:)) == nil
	}

	/// How many messages a tool's answer is about, when it says.
	public static func emailCount(_ content: String) -> Int? {
		guard let result = object(content) else { return nil }
		if let list = result["emails"] as? [Any] { return list.count }
		return result["id"] is String || result["emailId"] is String ? 1 : nil
	}

	public static func turns(_ messages: [AgentMessage]) -> [AgentTurn] {
		var turns: [AgentTurn] = []
		for item in messages {
			if item.role == .user || turns.isEmpty { turns.append(AgentTurn(id: item.id)) }
			switch item.role {
			case .user: turns[turns.count - 1].user = item
			case .assistant, .system: turns[turns.count - 1].assistant = item
			case .tool, .reasoning: turns[turns.count - 1].activity.append(item)
			}
		}
		return turns.map { turn in
			var turn = turn
			turn.running = turn.assistant?.pending ?? false
			if let duration = turn.assistant?.durationMs {
				turn.durationMs = duration
			} else if let asked = turn.user?.createdAt, let answered = turn.assistant?.createdAt, answered >= asked {
				turn.durationMs = Int(answered.timeIntervalSince(asked) * 1000)
			}
			return turn
		}
	}

	/// Takes one event of a running answer into the conversation. `assistantId` is the entry the answer is written into.
	public static func apply(_ event: AgentEvent, to messages: inout [AgentMessage], assistantId: String) {
		func index(_ id: String) -> Int? { messages.firstIndex { $0.id == id } }
		let reasoningId = "\(assistantId):reasoning"
		func addReasoning(_ text: String) {
			if let at = index(reasoningId) {
				messages[at].content += text
			} else {
				// Thinking belongs before the answer it led to.
				messages.insert(AgentMessage(id: reasoningId, role: .reasoning, content: text), at: index(assistantId) ?? messages.count)
			}
		}
		switch event {
		case .conversation, .done:
			break
		case .text(let text):
			if let at = index(assistantId) { messages[at].content += text }
		case .reasoning(let text):
			addReasoning(text)
		case .reclassify(let text):
			if let at = index(assistantId), messages[at].content.hasSuffix(text) { messages[at].content.removeLast(text.count) }
			addReasoning(text)
		case .tool(let id, let name, let state, let result, let recordId):
			let toolState: AgentMessage.ToolState = state == .running ? .running : state == .failed ? .failed : .used
			if let at = index(id) {
				messages[at].toolState = toolState
				if let result { messages[at].content = result }
				if let recordId { messages[at].recordId = recordId }
			} else {
				messages.insert(AgentMessage(id: id, role: .tool, content: result ?? "", toolName: name, toolState: toolState, recordId: recordId), at: index(assistantId) ?? messages.count)
			}
		case .error(let message):
			if let at = index(assistantId) {
				messages[at].content += (messages[at].content.isEmpty ? "" : "\n\n") + message
				messages[at].role = .system
			}
		}
	}

	/// The message a relative link of the assistant points at (`/inbox/<id>`, `/drafts/<id>`), and whether it is a draft.
	public static func messageLink(_ url: URL) -> (id: String, isDraft: Bool)? {
		guard url.scheme == nil || url.scheme == "mailflare", url.host == nil || url.scheme == "mailflare" else { return nil }
		let parts = url.path.split(separator: "/").map(String.init)
		guard parts.count >= 2, let id = parts.last?.removingPercentEncoding, !id.isEmpty else { return nil }
		return (id, parts[0] == "drafts")
	}
}
