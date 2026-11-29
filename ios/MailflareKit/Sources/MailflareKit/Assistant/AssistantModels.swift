import Foundation

/// What the assistant's answer says while it arrives, one line of the stream each.
public enum AgentEvent: Equatable, Sendable {
	case conversation(id: String)
	case text(String)
	case reasoning(String)
	/// Text that was shown as the answer and turned out to be thinking aloud before a tool.
	case reclassify(String)
	/// `result` is the tool's answer as JSON text, or its error as plain text.
	case tool(id: String, name: String, state: ToolState, result: String?, recordId: String?)
	case error(String)
	case done

	public enum ToolState: String, Sendable { case running, complete, failed }

	/// Reads one line of the stream. Nil for a line this version does not understand.
	public init?(line: String) {
		guard let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any], let type = object["type"] as? String else { return nil }
		switch type {
		case "conversation":
			guard let id = object["conversationId"] as? String else { return nil }
			self = .conversation(id: id)
		case "text": self = .text(object["text"] as? String ?? "")
		case "reasoning": self = .reasoning(object["text"] as? String ?? "")
		case "reclassify": self = .reclassify(object["text"] as? String ?? "")
		case "tool":
			guard let id = object["id"] as? String, let name = object["name"] as? String, let state = (object["state"] as? String).flatMap(ToolState.init) else { return nil }
			var result: String?
			if let text = object["result"] as? String {
				result = text
			} else if let value = object["result"], !(value is NSNull), let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys]) {
				result = String(decoding: data, as: UTF8.self)
			}
			self = .tool(id: id, name: name, state: state, result: result, recordId: object["recordId"] as? String)
		case "error": self = .error(object["message"] as? String ?? "")
		case "done": self = .done
		default: return nil
		}
	}
}

/// One entry of a conversation with the assistant, as the server keeps it and as the screen shows it.
public struct AgentMessage: Identifiable, Equatable, Sendable, Decodable {
	public enum Role: String, Sendable, Decodable { case user, assistant, system, tool, reasoning }
	public enum ToolState: String, Sendable { case running, used, failed }

	public var id: String
	public var role: Role
	public var content: String
	public var toolName: String?
	public var toolState: ToolState?
	/// The server's id of a tool's answer, which an approval names.
	public var recordId: String?
	public var createdAt: Date?
	public var durationMs: Int?
	/// True while the answer is still being written.
	public var pending = false

	public init(id: String, role: Role, content: String, toolName: String? = nil, toolState: ToolState? = nil, recordId: String? = nil, createdAt: Date? = nil, durationMs: Int? = nil, pending: Bool = false) {
		self.id = id; self.role = role; self.content = content; self.toolName = toolName; self.toolState = toolState
		self.recordId = recordId; self.createdAt = createdAt; self.durationMs = durationMs; self.pending = pending
	}

	enum CodingKeys: String, CodingKey { case id, role, content, toolName, createdAt }

	public init(from decoder: any Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		id = try container.decode(String.self, forKey: .id)
		content = try container.decodeIfPresent(String.self, forKey: .content) ?? ""
		toolName = try container.decodeIfPresent(String.self, forKey: .toolName)
		createdAt = try? container.decodeIfPresent(Date.self, forKey: .createdAt)
		let stored = Role(rawValue: try container.decode(String.self, forKey: .role)) ?? .system
		// The server keeps the model's thinking as a tool entry of its own name.
		if stored == .tool && toolName == "__reasoning__" {
			role = .reasoning
		} else {
			role = stored
			if stored == .tool { recordId = id; toolState = .used }
		}
	}
}

public struct AgentConversation: Identifiable, Equatable, Sendable, Decodable {
	public let id: String
	public let title: String

	public init(id: String, title: String) { self.id = id; self.title = title }
}

/// A message the assistant drafted, exactly as it would go out; shown before it is approved.
public struct AgentSendSnapshot: Equatable, Sendable, Decodable {
	public struct Attachment: Equatable, Sendable, Decodable { public let filename: String }
	public let from: String
	public let to: String
	public let cc: String?
	public let bcc: String?
	public let subject: String
	public let text: String?
	public let html: String?
	public let scheduledAt: Date?
	public let attachments: [Attachment]
}

public struct AgentSendReview: Equatable, Sendable, Decodable, Identifiable {
	public var id: String { approvalId }
	public let approvalId: String
	public let snapshot: AgentSendSnapshot
}

/// What the writing help is asked for.
public struct RefineRequest: Equatable, Sendable {
	public enum Action: String, Sendable { case refine, reply, compose }
	public enum Mode: String, Sendable, CaseIterable { case polish, correct, professional, friendly, shorter, longer }
	public enum Language: String, Sendable, CaseIterable { case keep, de, en }

	public var mailboxId: String
	public var action: Action
	public var text: String
	public var instruction: String
	public var mode: Mode
	public var language: Language
	public var subject: String
	public var from: String
	public var to: String
	public var cc: String
	public var threadId: String?
	public var inReplyTo: String?
	public var quotedText: String?

	public init(mailboxId: String, action: Action, text: String = "", instruction: String = "", mode: Mode = .polish, language: Language = .keep,
	            subject: String = "", from: String = "", to: String = "", cc: String = "", threadId: String? = nil, inReplyTo: String? = nil, quotedText: String? = nil) {
		self.mailboxId = mailboxId; self.action = action; self.text = text; self.instruction = instruction; self.mode = mode; self.language = language
		self.subject = subject; self.from = from; self.to = to; self.cc = cc; self.threadId = threadId; self.inReplyTo = inReplyTo; self.quotedText = quotedText
	}
}

/// An action the assistant prepared and the user has to approve before it happens.
public struct AgentActionProposal: Equatable, Sendable {
	public enum Status: String, Sendable { case pendingApproval = "pending_approval", processing, approved }
	public let action: String
	public let status: Status
	public let destination: String?
	public let emails: [AgentEmailReference]
}

/// A message a tool's answer points at.
public struct AgentEmailReference: Identifiable, Equatable, Sendable {
	public let id: String
	public let subject: String?
	public let status: String?
	public let from: String?
	public let snippet: String?
}

/// A draft the assistant wrote that can be opened or approved for sending.
public struct AgentDraftAction: Identifiable, Equatable, Sendable {
	public let messageId: String
	public let draftId: String
	public let revision: Int
	public let scheduledAt: String?
	public var id: String { draftId }
}

/// One question with everything the assistant did and said in answer to it.
public struct AgentTurn: Identifiable, Equatable, Sendable {
	public let id: String
	public var user: AgentMessage?
	public var assistant: AgentMessage?
	public var activity: [AgentMessage] = []
	public var durationMs: Int?
	public var running = false
}
