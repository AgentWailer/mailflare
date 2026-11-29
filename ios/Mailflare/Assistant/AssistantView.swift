import SwiftUI
import MailflareKit

/// The assistant as a chat, as the web shows it in its panel.
struct AssistantView: View {
	@State private var model: AssistantModel
	@State private var input = ""
	@State private var reviewedDraftId: String?
	@FocusState private var isTyping: Bool
	@Environment(\.dismiss) private var dismiss
	@Environment(Shell.self) private var shell
	@Environment(ComposeCoordinator.self) private var composer

	init(request: AssistantRequest, session: AccountSession) {
		_model = State(initialValue: AssistantModel(request: request, session: session))
	}

	private struct Prompt: Identifiable {
		let title: LocalizedStringKey
		let detail: LocalizedStringKey
		let symbol: String
		/// What the model is asked, in the web's own words.
		let text: String
		var id: String { text }
	}

	/// The questions behind the cards, asked in the user's language so the answer comes in it.
	private var prompts: [Prompt] {
		let words = Presentation.current
		if let id = model.request.messageId {
			return [
				Prompt(title: "Summarise this message", detail: "Get the most important points", symbol: "doc.text", text: words.text("Read the conversation containing the e-mail %@ and summarise its most important points.", id)),
				Prompt(title: "Suggest a reply", detail: "Write a draft to check", symbol: "pencil.line", text: words.text("Read the conversation containing the e-mail %@ and draft a reply.", id)),
				Prompt(title: "List the tasks", detail: "Find the next steps in this message", symbol: "checklist", text: words.text("Read the conversation containing the e-mail %@ and list the tasks in it.", id)),
			]
		}
		return [
			Prompt(title: "Summarise recent mail", detail: "Catch up on the inbox", symbol: "doc.text", text: words.text("Summarise my recent e-mails in this mailbox.")),
			Prompt(title: "Suggest a reply", detail: "Write a draft to check", symbol: "pencil.line", text: words.text("Read my latest e-mail and draft a reply.")),
			Prompt(title: "Find tasks", detail: "See what needs attention", symbol: "checklist", text: words.text("Find the tasks in my recent e-mails.")),
		]
	}

	private func send() {
		let text = input
		input = ""
		model.send(text)
	}

	/// Leaves the assistant for a message it named: a draft opens in the composer, anything else in the reader.
	private func open(messageId: String, isDraft: Bool) {
		dismiss()
		if isDraft { composer.intent = .serverDraft(id: messageId) } else { shell.open(.message(messageId)) }
	}

	var body: some View {
		VStack(spacing: 0) {
			header
			ScrollViewReader { proxy in
				ScrollView {
					VStack(alignment: .leading, spacing: 4) {
						if model.messages.isEmpty && !model.isLoading { welcome }
						ForEach(model.turns) { turn in
							AssistantTurnView(turn: turn, model: model, open: open) { action in
								reviewedDraftId = action.draftId
								Task { await model.reviewDraft(action) }
							}
						}
						if let problem = model.problem {
							Label(problem, systemImage: "exclamationmark.triangle.fill").font(.callout).foregroundStyle(.red).padding(.vertical, 8)
								.accessibilityIdentifier("assistant.problem")
						}
						Color.clear.frame(height: 1).id("end")
					}
					.padding(.horizontal, 16)
					.padding(.top, 8)
				}
				.scrollDismissesKeyboard(.interactively)
				.overlay { if model.isLoading { ProgressView() } }
				.onChange(of: model.messages) { _, _ in proxy.scrollTo("end", anchor: .bottom) }
			}
			inputBar
		}
		.background(Theme.card)
		.foregroundStyle(Theme.foreground)
		.task { await model.load() }
		.onDisappear { model.stop() }
		.sheet(item: $model.review) { review in
			SendReviewView(review: review, model: model, draftId: reviewedDraftId)
		}
		// A link in an answer that names a message opens it in the app, not in a browser.
		.environment(\.openURL, OpenURLAction { url in
			guard let link = AssistantLogic.messageLink(url) else { return url.scheme == nil ? .discarded : .systemAction }
			open(messageId: link.id, isDraft: link.isDraft)
			return .handled
		})
	}

	private var header: some View {
		HStack(spacing: 2) {
			Image(systemName: "sparkles").foregroundStyle(Theme.primary)
			Text("Assistant").font(.system(size: 15, weight: .medium)).accessibilityAddTraits(.isHeader).padding(.leading, 6)
			Spacer()
			Menu {
				Button("New chat", systemImage: "square.and.pencil") { model.newChat() }
				if let current = model.conversationId {
					Button("Delete chat", systemImage: "trash", role: .destructive) { Task { await model.delete(current) } }
				}
				Section("Earlier chats") {
					if model.conversations.isEmpty { Text("No earlier chats") }
					ForEach(model.conversations) { conversation in
						Button {
							Task { await model.open(conversation.id) }
						} label: {
							if conversation.id == model.conversationId { Label(conversation.title, systemImage: "checkmark") } else { Text(conversation.title) }
						}
					}
				}
			} label: {
				Image(systemName: "clock.arrow.circlepath").font(.system(size: 17)).frame(width: 44, height: 44)
			}
			.accessibilityLabel(Text("Chats"))
			.accessibilityIdentifier("assistant.chats")
			Button { dismiss() } label: { Image(systemName: "xmark").font(.system(size: 15)).frame(width: 44, height: 44) }
				.accessibilityLabel(Text("Close assistant"))
		}
		.foregroundStyle(Theme.foreground)
		.padding(.leading, 16)
		.padding(.trailing, 4)
		.padding(.top, 6)
		.background(Theme.rowRead)
	}

	private var welcome: some View {
		VStack(alignment: .leading, spacing: 10) {
			Text("How can I help you today?").font(.system(size: 22, weight: .medium)).padding(.top, 16).padding(.bottom, 10)
			ForEach(prompts) { prompt in
				Button { model.send(prompt.text) } label: {
					HStack(spacing: 12) {
						Image(systemName: prompt.symbol).font(.system(size: 17)).foregroundStyle(Theme.primary).frame(width: 28)
						VStack(alignment: .leading, spacing: 2) {
							Text(prompt.title).font(.system(size: 15, weight: .medium))
							Text(prompt.detail).font(.system(size: 13)).foregroundStyle(Theme.secondaryText)
						}
						Spacer()
					}
					.padding(12)
					.background(Theme.chip, in: RoundedRectangle(cornerRadius: 14))
				}
				.buttonStyle(.plain)
			}
			Text("What you ask, and the mail the assistant reads for it, is sent to the AI provider set up for this installation. Nothing is sent or moved without your approval.")
				.font(.footnote).foregroundStyle(Theme.secondaryText).padding(.top, 8)
		}
	}

	private var inputBar: some View {
		HStack(alignment: .bottom, spacing: 8) {
			TextField("Ask the assistant", text: $input, axis: .vertical)
				.lineLimit(1...4)
				.focused($isTyping)
				.padding(.horizontal, 14).padding(.vertical, 10)
				.background(Theme.muted, in: RoundedRectangle(cornerRadius: 20))
				.accessibilityIdentifier("assistant.input")
			if model.isRunning {
				Button { model.stop() } label: {
					Image(systemName: "stop.fill").font(.system(size: 15)).foregroundStyle(.white).frame(width: 42, height: 42).background(Theme.action, in: Circle())
				}
				.accessibilityLabel(Text("Stop the answer"))
			} else {
				let empty = input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
				Button(action: send) {
					Image(systemName: "arrow.up").font(.system(size: 17, weight: .semibold)).foregroundStyle(.white).frame(width: 42, height: 42)
						.background(Theme.action.opacity(empty ? 0.45 : 1), in: Circle())
				}
				.disabled(empty)
				.accessibilityLabel(Text("Send message"))
				.accessibilityIdentifier("assistant.send")
			}
		}
		.padding(.horizontal, 12)
		.padding(.vertical, 8)
		.background(Theme.card)
	}
}

/// One question with what the assistant did and said, and what it left to approve.
private struct AssistantTurnView: View {
	let turn: AgentTurn
	let model: AssistantModel
	let open: (String, Bool) -> Void
	let review: (AgentDraftAction) -> Void
	@State private var showsWork = false

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			if let user = turn.user {
				Text(user.content)
					.font(.system(size: 15))
					.padding(.horizontal, 14).padding(.vertical, 10)
					.background(Theme.selected.opacity(0.65), in: RoundedRectangle(cornerRadius: 18))
					.frame(maxWidth: .infinity, alignment: .trailing)
					.padding(.leading, 40)
			}
			if !turn.activity.isEmpty || turn.running {
				if turn.running {
					work
				} else {
					Button { withAnimation { showsWork.toggle() } } label: {
						HStack(spacing: 6) {
							Image(systemName: "clock").font(.system(size: 12))
							Text(turn.durationMs.map { Presentation.current.text("Worked for %@", AssistantWords.duration($0)) } ?? Presentation.current.text("Work details"))
							Image(systemName: showsWork ? "chevron.up" : "chevron.down").font(.system(size: 11))
						}
						.font(.system(size: 13)).foregroundStyle(Theme.secondaryText)
					}
					.buttonStyle(.plain)
					if showsWork { work }
				}
			}
			if let answer = turn.assistant, !answer.content.isEmpty {
				Text(AssistantWords.attributed(answer.content))
					.font(.system(size: 15))
					.lineSpacing(3)
					.textSelection(.enabled)
					.foregroundStyle(answer.role == .system ? Color.red : Theme.foreground)
					.frame(maxWidth: .infinity, alignment: .leading)
			}
			ForEach(model.draftActions.filter { action in turn.activity.contains { $0.id == action.messageId } }) { action in
				HStack(spacing: 14) {
					Spacer()
					Button("Edit draft") { open(action.draftId, true) }.font(.system(size: 14)).foregroundStyle(Theme.primary)
					Button { review(action) } label: {
						Text(action.scheduledAt == nil ? "Approve for sending" : "Schedule")
							.font(.system(size: 14, weight: .medium)).foregroundStyle(.white)
							.padding(.horizontal, 14).frame(height: 38).background(Theme.action, in: RoundedRectangle(cornerRadius: 10))
					}
					.buttonStyle(.plain)
					.disabled(model.approvingId == action.draftId)
				}
			}
			ForEach(turn.activity.filter(AssistantLogic.awaitsApproval)) { item in
				if let proposal = AssistantLogic.proposal(item.content) {
					VStack(alignment: .trailing, spacing: 8) {
						ForEach(proposal.emails) { email in
							Button(email.subject ?? Presentation.current.text("(No subject)")) { open(email.id, email.status == "draft") }
								.font(.system(size: 14)).foregroundStyle(Theme.primary).frame(maxWidth: .infinity, alignment: .leading)
						}
						Button { Task { await model.approve(item) } } label: {
							Text(model.approvingId == item.id ? Presentation.current.text("Approving …") : AssistantWords.approveTitle(for: proposal))
								.font(.system(size: 14, weight: .medium)).foregroundStyle(.white)
								.padding(.horizontal, 14).frame(height: 38).background(Theme.action, in: RoundedRectangle(cornerRadius: 10))
						}
						.buttonStyle(.plain)
						.disabled(item.recordId == nil || model.approvingId != nil)
					}
				}
			}
		}
		.padding(.vertical, 8)
	}

	/// What the assistant thought and which tools it used, with the mail they found.
	private var work: some View {
		VStack(alignment: .leading, spacing: 8) {
			if turn.activity.isEmpty {
				HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Waiting for the model …") }
			}
			ForEach(turn.activity) { item in
				if item.role == .reasoning {
					Text(item.content).padding(.leading, 20)
				} else {
					VStack(alignment: .leading, spacing: 4) {
						HStack(spacing: 6) {
							if item.toolState == .running { ProgressView().controlSize(.mini) } else {
								Image(systemName: item.toolState == .failed ? "exclamationmark.triangle" : "wrench.adjustable").font(.system(size: 12))
							}
							Text(AssistantWords.label(for: item))
						}
						if let result = AssistantLogic.object(item.content) {
							ForEach(AssistantLogic.emails(in: result).prefix(8)) { email in
								Button { open(email.id, email.status == "draft") } label: {
									VStack(alignment: .leading, spacing: 1) {
										Text(email.subject ?? Presentation.current.text("(No subject)")).foregroundStyle(Theme.primary).lineLimit(1)
										if let from = email.from { Text(from).lineLimit(1) }
									}
								}
								.buttonStyle(.plain)
								.padding(.leading, 20)
							}
						} else if item.toolState == .failed, !item.content.isEmpty {
							Text(item.content).padding(.leading, 20)
						}
					}
				}
			}
		}
		.font(.system(size: 13))
		.foregroundStyle(Theme.secondaryText)
	}
}

/// The last look at a draft of the assistant before it goes out.
private struct SendReviewView: View {
	let review: AgentSendReview
	let model: AssistantModel
	let draftId: String?
	@Environment(\.dismiss) private var dismiss

	private var snapshot: AgentSendSnapshot { review.snapshot }

	private func line(_ title: LocalizedStringKey, _ value: String?) -> some View {
		Group {
			if let value, !value.isEmpty {
				HStack(alignment: .firstTextBaseline, spacing: 10) {
					Text(title).foregroundStyle(Theme.secondaryText).frame(width: 64, alignment: .leading)
					Text(value).frame(maxWidth: .infinity, alignment: .leading)
				}
			}
		}
	}

	var body: some View {
		NavigationStack {
			ScrollView {
				VStack(alignment: .leading, spacing: 10) {
					Text(snapshot.scheduledAt == nil ? "Confirm exactly this draft before it is delivered." : "Confirm exactly this draft before it is scheduled.")
						.font(.callout).foregroundStyle(Theme.secondaryText)
					line("From", snapshot.from)
					line("To", snapshot.to)
					line("Cc", snapshot.cc)
					line("Bcc", snapshot.bcc)
					line("Subject", snapshot.subject)
					if let date = snapshot.scheduledAt { line("Send at", Presentation.current.fullDate(date)) }
					Text(snapshot.text ?? ReplyBuilder.plainText(fromHTML: snapshot.html ?? ""))
						.font(.system(size: 15))
						.frame(maxWidth: .infinity, alignment: .leading)
						.padding(12)
						.overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.border))
					if !snapshot.attachments.isEmpty {
						Text(Presentation.current.text("Attachments: %@", snapshot.attachments.map(\.filename).joined(separator: ", "))).font(.callout)
					}
					if let problem = model.reviewProblem {
						Label(problem, systemImage: "exclamationmark.triangle.fill").font(.callout).foregroundStyle(.red)
					}
				}
				.font(.system(size: 15))
				.padding(16)
			}
			.background(Theme.card)
			.safeAreaInset(edge: .bottom, spacing: 0) {
				HStack {
					Spacer()
					Button {
						Task { if await model.confirmSend(draftId: draftId) { dismiss() } }
					} label: {
						Text(model.isSending ? (snapshot.scheduledAt == nil ? "Sending …" : "Scheduling …") : (snapshot.scheduledAt == nil ? "Confirm and send" : "Confirm and schedule"))
							.font(.system(size: 15, weight: .medium)).foregroundStyle(.white)
							.padding(.horizontal, 22).frame(height: 44).background(Theme.action.opacity(model.isSending ? 0.45 : 1), in: Capsule())
					}
					.buttonStyle(.plain)
					.disabled(model.isSending)
				}
				.padding(.horizontal, 16).padding(.vertical, 10)
				.background(Theme.card)
			}
			.navigationTitle(snapshot.scheduledAt == nil ? "Check and send" : "Check and schedule")
			.navigationBarTitleDisplayMode(.inline)
			.toolbar {
				ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(model.isSending) }
			}
		}
		.interactiveDismissDisabled(model.isSending)
	}
}
