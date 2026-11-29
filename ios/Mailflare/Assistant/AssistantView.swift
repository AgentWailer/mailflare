import SwiftUI
import MailflareKit

/// The few measures only the conversation has. Everything else comes from `Metrics`.
private nonisolated enum Chat {
	/// What a question leaves free at the left, so it reads as the user's side of the conversation.
	static let questionGap = Metrics.space6 * 2
	/// The leading of a question and of an answer: text of several lines that is read line by line.
	/// It is the air inside a text, not a distance between two things, so it is not from the scale.
	static let leading: CGFloat = 3
	/// The small marks before the lines about work done: a clock, a tool, a warning.
	static let mark: CGFloat = 12
	/// The column those marks stand in. The words of every such line start after it.
	static let markColumn = Metrics.space4
	/// Where a line about work done starts that has no mark: under the words of the lines that have one.
	static let wordsInset = markColumn + Metrics.space1
	/// The column of the mark on a suggestion. The widest of them, the list of tasks, fills it.
	static let promptMark = Metrics.space6
}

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
					VStack(spacing: 0) {
						// Whatever stands in the conversation is one entry of it: as far from the one before as a question is from the last answer.
						VStack(alignment: .leading, spacing: Metrics.space6) {
							if model.messages.isEmpty && !model.isLoading { welcome }
							ForEach(model.turns) { turn in
								AssistantTurnView(turn: turn, model: model, open: open) { action in
									reviewedDraftId = action.draftId
									Task { await model.reviewDraft(action) }
								}
							}
							if let problem = model.problem {
								ProblemNote(text: problem).accessibilityIdentifier("assistant.problem")
							}
						}
						.frame(maxWidth: .infinity, alignment: .leading)
						.padding(.horizontal, Metrics.margin)
						.padding(.top, Metrics.space4)
						// The air under the last entry, and where the conversation scrolls to when one is added.
						Color.clear.frame(height: Metrics.space4).id("end")
					}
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
		SheetHeader(title: "Assistant", symbol: "sparkles", closeLabel: "Close assistant", onClose: { dismiss() }) {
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
				IconGlyph(symbol: "clock.arrow.circlepath")
			}
			.accessibilityLabel(Text("Chats"))
			.accessibilityIdentifier("assistant.chats")
		}
	}

	/// The greeting heads the suggestions, the suggestions stand close together, and the note
	/// about where the mail goes belongs to them less than they belong to each other.
	private var welcome: some View {
		VStack(alignment: .leading, spacing: 0) {
			Text("How can I help you today?")
				.font(Typo.display)
				// With the air every conversation starts with, the greeting has as much above it as below.
				.padding(.top, Metrics.space2)
				.padding(.bottom, Metrics.space6)
			VStack(spacing: Metrics.space2) {
				ForEach(prompts) { prompt in
					Button { model.send(prompt.text) } label: {
						// The mark belongs to the suggestion as a whole, so it is centred on both lines, not on the first.
						HStack(spacing: Metrics.space3) {
							Image(systemName: prompt.symbol)
								.font(.system(size: Metrics.icon))
								.foregroundStyle(Theme.primary)
								.frame(width: Chat.promptMark)
							VStack(alignment: .leading, spacing: Metrics.space1) {
								Text(prompt.title).font(Typo.button)
								Text(prompt.detail).font(Typo.footnote).foregroundStyle(Theme.secondaryText)
							}
							.frame(maxWidth: .infinity, alignment: .leading)
						}
						.padding(.horizontal, Metrics.space4)
						.padding(.vertical, Metrics.space3)
						.background(Theme.chip, in: RoundedRectangle(cornerRadius: Metrics.radiusField))
					}
					.buttonStyle(.plain)
				}
			}
			Text("What you ask, and the mail the assistant reads for it, is sent to the AI provider set up for this installation. Nothing is sent or moved without your approval.")
				.font(Typo.footnote)
				.foregroundStyle(Theme.secondaryText)
				.padding(.top, Metrics.space4)
		}
	}

	/// The field to ask and the button that sends, in the bar every sheet ends with.
	private var inputBar: some View {
		BottomBar {
			// The button stays at the bottom when the field grows to several lines.
			HStack(alignment: .bottom, spacing: Metrics.space2) {
				TextField("Ask the assistant", text: $input, axis: .vertical)
					.font(Typo.body)
					.lineLimit(1...4)
					.focused($isTyping)
					.padding(.horizontal, Metrics.space4)
					.padding(.vertical, Metrics.space3)
					.frame(minHeight: Metrics.touch)
					.background(Theme.muted, in: RoundedRectangle(cornerRadius: Metrics.radiusBubble))
					.accessibilityIdentifier("assistant.input")
				if model.isRunning {
					Button { model.stop() } label: {
						IconGlyph(symbol: "stop.fill", size: 16).foregroundStyle(.white).background(Theme.action, in: Circle())
					}
					.accessibilityLabel(Text("Stop the answer"))
				} else {
					let empty = input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
					Button(action: send) {
						IconGlyph(symbol: "arrow.up", weight: .semibold).foregroundStyle(.white).background(Theme.action.opacity(empty ? 0.45 : 1), in: Circle())
					}
					.disabled(empty)
					.accessibilityLabel(Text("Send message"))
					.accessibilityIdentifier("assistant.send")
				}
			}
		}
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
		VStack(alignment: .leading, spacing: Metrics.space3) {
			if let user = turn.user {
				Text(user.content)
					.font(Typo.callout)
					.lineSpacing(Chat.leading)
					.padding(.horizontal, Metrics.space4)
					.padding(.vertical, Metrics.space3)
					.background(Theme.selected.opacity(0.65), in: RoundedRectangle(cornerRadius: Metrics.radiusBubble))
					.frame(maxWidth: .infinity, alignment: .trailing)
					.padding(.leading, Chat.questionGap)
			}
			if !turn.activity.isEmpty || turn.running {
				if turn.running {
					work
				} else {
					Button { withAnimation { showsWork.toggle() } } label: {
						HStack(spacing: Metrics.space1) {
							Image(systemName: "clock").font(.system(size: Chat.mark)).frame(width: Chat.markColumn, alignment: .leading)
							Text(turn.durationMs.map { Presentation.current.text("Worked for %@", AssistantWords.duration($0)) } ?? Presentation.current.text("Work details"))
							Image(systemName: showsWork ? "chevron.up" : "chevron.down").font(.system(size: Chat.mark))
						}
						.font(Typo.footnote)
						.foregroundStyle(Theme.secondaryText)
						.frame(height: Metrics.touch)
						.contentShape(Rectangle())
					}
					.buttonStyle(.plain)
					// The line is small and its touch area is not. The area takes the air the turn leaves
					// above and below the line instead of pushing the question and the answer apart.
					.padding(.vertical, -Metrics.space3)
					if showsWork { work }
				}
			}
			if let answer = turn.assistant, !answer.content.isEmpty {
				Text(AssistantWords.attributed(answer.content))
					.font(Typo.callout)
					.lineSpacing(Chat.leading)
					.textSelection(.enabled)
					.foregroundStyle(answer.role == .system ? Theme.danger : Theme.foreground)
					.frame(maxWidth: .infinity, alignment: .leading)
			}
			ForEach(model.draftActions.filter { action in turn.activity.contains { $0.id == action.messageId } }) { action in
				HStack(spacing: Metrics.space3) {
					Spacer(minLength: 0)
					Button("Edit draft") { open(action.draftId, true) }
						.buttonStyle(.pill(prominent: false, compact: true))
					Button { review(action) } label: {
						Text(action.scheduledAt == nil ? "Approve for sending" : "Schedule")
					}
					.buttonStyle(.pill(compact: true))
					.disabled(model.approvingId == action.draftId)
				}
			}
			ForEach(turn.activity.filter(AssistantLogic.awaitsApproval)) { item in
				if let proposal = AssistantLogic.proposal(item.content) {
					// The mail an action is about and the button that approves it are one thing: each line of
					// mail is as high as a finger needs, and the button follows without more air.
					VStack(alignment: .trailing, spacing: 0) {
						ForEach(proposal.emails) { email in
							Button { open(email.id, email.status == "draft") } label: {
								Text(email.subject ?? Presentation.current.text("(No subject)"))
									.font(Typo.subhead)
									.foregroundStyle(Theme.primary)
									.multilineTextAlignment(.leading)
									// A subject of two lines keeps the air a subject of one line has in its touch area.
									.padding(.vertical, Metrics.space3)
									.frame(maxWidth: .infinity, minHeight: Metrics.touch, alignment: .leading)
									.contentShape(Rectangle())
							}
							.buttonStyle(.plain)
						}
						Button { Task { await model.approve(item) } } label: {
							Text(model.approvingId == item.id ? Presentation.current.text("Approving …") : AssistantWords.approveTitle(for: proposal))
						}
						.buttonStyle(.pill(compact: true))
						.disabled(item.recordId == nil || model.approvingId != nil)
					}
					.frame(maxWidth: .infinity, alignment: .trailing)
				}
			}
		}
	}

	/// What the assistant thought and which tools it used, with the mail they found.
	private var work: some View {
		VStack(alignment: .leading, spacing: Metrics.space2) {
			if turn.activity.isEmpty {
				WorkLine { ProgressView().controlSize(.mini) } words: { Text("Waiting for the model …") }
			}
			ForEach(turn.activity) { item in
				if item.role == .reasoning {
					Text(item.content).padding(.leading, Chat.wordsInset)
				} else {
					VStack(alignment: .leading, spacing: 0) {
						WorkLine {
							if item.toolState == .running { ProgressView().controlSize(.mini) } else {
								Image(systemName: item.toolState == .failed ? "exclamationmark.triangle" : "wrench.adjustable").font(.system(size: Chat.mark))
							}
						} words: {
							Text(AssistantWords.label(for: item))
						}
						if let result = AssistantLogic.object(item.content) {
							ForEach(AssistantLogic.emails(in: result).prefix(8)) { email in
								Button { open(email.id, email.status == "draft") } label: {
									VStack(alignment: .leading, spacing: Metrics.space1) {
										Text(email.subject ?? Presentation.current.text("(No subject)")).foregroundStyle(Theme.primary).lineLimit(1)
										if let from = email.from { Text(from).lineLimit(1) }
									}
									.frame(maxWidth: .infinity, minHeight: Metrics.touch, alignment: .leading)
									.contentShape(Rectangle())
								}
								.buttonStyle(.plain)
								.padding(.leading, Chat.wordsInset)
							}
						} else if item.toolState == .failed, !item.content.isEmpty {
							Text(item.content).padding(.leading, Chat.wordsInset).padding(.top, Metrics.space1)
						}
					}
				}
			}
		}
		.font(Typo.footnote)
		.foregroundStyle(Theme.secondaryText)
	}
}

/// A line about work done. Its mark stands in a column of its own, centred on the first line
/// of the words, so the words of every line start on one line whatever stands before them.
private struct WorkLine<Mark: View, Words: View>: View {
	@ViewBuilder var mark: Mark
	@ViewBuilder var words: Words

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: Metrics.space1) {
			// An empty text in the line's own size: it has the height and the baseline of the first
			// line, which a spinner has not, and the mark is centred on it.
			Text(verbatim: " ")
				.accessibilityHidden(true)
				.frame(width: Chat.markColumn)
				.overlay(alignment: .leading) { mark }
			words
		}
	}
}

/// The last look at a draft of the assistant before it goes out.
private struct SendReviewView: View {
	let review: AgentSendReview
	let model: AssistantModel
	let draftId: String?
	@Environment(\.dismiss) private var dismiss

	/// The column all labels share. The longest of them, the German for "Send at", is about 82 points wide in a form's size.
	private static let label: CGFloat = 84

	private var snapshot: AgentSendSnapshot { review.snapshot }

	/// The lines of the message's head that have something in them.
	private var lines: [(title: LocalizedStringKey, value: String)] {
		var all: [(LocalizedStringKey, String?)] = [("From", snapshot.from), ("To", snapshot.to), ("Cc", snapshot.cc), ("Bcc", snapshot.bcc), ("Subject", snapshot.subject)]
		if let date = snapshot.scheduledAt { all.append(("Send at", Presentation.current.fullDate(date))) }
		return all.compactMap { title, value in
			guard let value, !value.isEmpty else { return nil }
			return (title, value)
		}
	}

	var body: some View {
		VStack(spacing: 0) {
			SheetHeader(title: snapshot.scheduledAt == nil ? "Check and send" : "Check and schedule", closeLabel: "Cancel", onClose: { dismiss() })
				.disabled(model.isSending)
			ScrollView {
				VStack(alignment: .leading, spacing: 0) {
					Text(snapshot.scheduledAt == nil ? "Confirm exactly this draft before it is delivered." : "Confirm exactly this draft before it is scheduled.")
						.font(Typo.callout)
						.foregroundStyle(Theme.secondaryText)
						.padding(.bottom, Metrics.space2)
					ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
						HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
							FormLabel(title: line.title, width: Self.label)
							Text(line.value).font(Typo.body).frame(maxWidth: .infinity, alignment: .leading)
						}
						.padding(.vertical, Metrics.space3)
						.frame(minHeight: Metrics.row)
						Hairline()
					}
					Text(snapshot.text ?? ReplyBuilder.plainText(fromHTML: snapshot.html ?? ""))
						.font(Typo.body)
						.frame(maxWidth: .infinity, alignment: .leading)
						.padding(Metrics.space3)
						// Drawn inside its edge, so the box ends on the margin exactly as the lines above it do.
						.overlay(RoundedRectangle(cornerRadius: Metrics.radiusField).strokeBorder(Theme.border))
						.padding(.top, Metrics.space4)
					if !snapshot.attachments.isEmpty {
						Text(Presentation.current.text("Attachments: %@", snapshot.attachments.map(\.filename).joined(separator: ", ")))
							.font(Typo.callout)
							.padding(.top, Metrics.space3)
					}
					if let problem = model.reviewProblem {
						ProblemNote(text: problem).padding(.top, Metrics.space3)
					}
				}
				.padding(.horizontal, Metrics.margin)
				.padding(.vertical, Metrics.space4)
			}
			BottomBar {
				Spacer(minLength: 0)
				Button {
					Task { if await model.confirmSend(draftId: draftId) { dismiss() } }
				} label: {
					Text(model.isSending ? (snapshot.scheduledAt == nil ? "Sending …" : "Scheduling …") : (snapshot.scheduledAt == nil ? "Confirm and send" : "Confirm and schedule"))
				}
				.buttonStyle(.pill)
				.disabled(model.isSending)
			}
		}
		.background(Theme.card)
		.foregroundStyle(Theme.foreground)
		.interactiveDismissDisabled(model.isSending)
	}
}
