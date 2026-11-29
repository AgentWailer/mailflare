import Foundation

public extension APIClient {
	/// True when the installation has the assistant switched on.
	func assistantEnabled() async throws -> Bool {
		struct Answer: Decodable { let enabled: Bool }
		return try await decode(Answer.self, .get, "/api/agent/availability").enabled
	}

	/// A suggestion for the text of a message. Never writes a draft and never sends.
	/// A refusal arrives as `APIError.server` with the server's code as its message.
	func refine(_ input: RefineRequest) async throws -> String {
		struct Answer: Decodable { let text: String }
		var body: [String: Any] = ["mailboxId": input.mailboxId, "action": input.action.rawValue, "text": input.text, "instruction": input.instruction,
		                           "mode": input.mode.rawValue, "language": input.language.rawValue, "protectedTokens": [String]()]
		var context: [String: Any] = ["subject": input.subject, "from": input.from, "to": input.to, "cc": input.cc]
		if let threadId = input.threadId, !threadId.isEmpty { context["threadId"] = threadId }
		if let inReplyTo = input.inReplyTo, !inReplyTo.isEmpty { context["inReplyTo"] = inReplyTo }
		if let quoted = input.quotedText, !quoted.isEmpty { context["quotedText"] = String(quoted.prefix(60_000)) }
		body["replyContext"] = context
		return try await decode(Answer.self, .post, "/api/compose/refine", body: try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]), timeout: 90).text
	}

	func agentConversations(mailboxId: String) async throws -> [AgentConversation] {
		struct Answer: Decodable { let conversations: [AgentConversation] }
		return try await decode(Answer.self, .get, "/api/agent/conversations", query: [URLQueryItem(name: "mailboxId", value: mailboxId)]).conversations
	}

	func agentHistory(conversationId: String, mailboxId: String) async throws -> [AgentMessage] {
		struct Answer: Decodable { let messages: [AgentMessage] }
		return try await decode(Answer.self, .get, "/api/agent/conversations/\(Self.segment(conversationId))", query: [URLQueryItem(name: "mailboxId", value: mailboxId)]).messages
	}

	func deleteAgentConversation(id: String) async throws {
		_ = try await data(.delete, "/api/agent/conversations/\(Self.segment(id))")
	}

	/// Asks the assistant and returns its answer as it is written. Ending the stream stops the answer.
	func agentChat(mailboxId: String, conversationId: String?, text: String) async throws -> AsyncThrowingStream<AgentEvent, any Error> {
		var body: [String: Any] = ["mailboxId": mailboxId, "text": text, "timeZone": TimeZone.current.identifier]
		if let conversationId { body["conversationId"] = conversationId }
		var request = try request(.post, "/api/agent/chat", query: [], body: try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]))
		// A tool may keep the line silent for a while.
		request.timeoutInterval = 180
		let lines: AsyncThrowingStream<String, any Error>
		let response: HTTPURLResponse
		do {
			(lines, response) = try await transport.lines(request)
		} catch let error as APIError {
			throw error
		} catch is CancellationError {
			throw CancellationError()
		} catch let error as URLError where error.code == .cancelled {
			throw CancellationError()
		} catch {
			throw APIError.offline
		}
		let type = (response.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
		guard (200..<300).contains(response.statusCode), type.contains("ndjson") else {
			// A refusal is a short JSON answer; read it whole to say what it means.
			var text = ""
			for try await line in lines { text += line }
			throw Self.failure(response, Data(text.utf8), expectJSON: true) ?? APIError.accessDenied
		}
		return AsyncThrowingStream { continuation in
			let task = Task {
				do {
					for try await line in lines {
						if let event = AgentEvent(line: line) { continuation.yield(event) }
					}
					continuation.finish()
				} catch {
					continuation.finish(throwing: error)
				}
			}
			continuation.onTermination = { _ in task.cancel() }
		}
	}

	/// Opens the review of a draft the assistant wrote: the message exactly as it would go out.
	func requestAgentSend(draftId: String, revision: Int) async throws -> AgentSendReview {
		try await decode(AgentSendReview.self, .post, "/api/agent/approvals", body: try JSONSerialization.data(withJSONObject: ["draftId": draftId, "expectedRevision": revision], options: [.sortedKeys]))
	}

	/// Sends the reviewed draft. Returns the id of the sent message; throws when the server did not send.
	func confirmAgentSend(approvalId: String) async throws -> String {
		struct Answer: Decodable { let status: String?; let messageId: String? }
		let answer = try await decode(Answer.self, .post, "/api/agent/approvals/\(Self.segment(approvalId))/confirm", timeout: 90)
		guard answer.status == "sent", let messageId = answer.messageId else { throw APIError.server(status: 409, message: nil) }
		return messageId
	}

	/// Carries out an action the assistant prepared. Returns the tool entry's new content.
	func confirmAgentAction(toolMessageId: String) async throws -> String {
		let data = try await data(.post, "/api/agent/actions/confirm", body: try JSONSerialization.data(withJSONObject: ["toolMessageId": toolMessageId], options: [.sortedKeys]), timeout: 90)
		return String(decoding: data, as: UTF8.self)
	}
}
