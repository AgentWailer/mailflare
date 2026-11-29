import SwiftUI
import MailflareKit

/// The writing help of the composer: a suggestion for the text, shown before it replaces anything.
struct RefineSheet: View {
	let model: ComposeModel
	@State private var instruction = ""
	@State private var mode = RefineRequest.Mode.polish
	@State private var language = RefineRequest.Language.keep
	@State private var suggestion: String?
	@State private var problem: String?
	@State private var task: Task<Void, Never>?
	@State private var isWorking = false
	@FocusState private var isInstructing: Bool
	@Environment(\.dismiss) private var dismiss

	private var action: RefineRequest.Action { !model.writtenText.isEmpty ? .refine : model.answersMessage ? .reply : .compose }

	private var startTitle: LocalizedStringKey {
		switch action {
		case .refine: "Refine"
		case .reply: "Suggest a reply"
		case .compose: "Write text"
		}
	}

	private static func title(_ mode: RefineRequest.Mode) -> LocalizedStringKey {
		switch mode {
		case .polish: "Improve"
		case .correct: "Correct"
		case .professional: "More professional"
		case .friendly: "Friendlier"
		case .shorter: "Shorter"
		case .longer: "More detailed"
		}
	}

	static func message(for error: any Error) -> String {
		guard let error = error as? APIError else { return String(localized: "The AI request failed. Try again.") + AssistantModel.detail(of: error) }
		switch error {
		case .server(_, "disabled"?): return String(localized: "The assistant has been switched off by the administration.")
		case .server(_, "not_configured"?): return String(localized: "No AI provider is set up. That is done on the web under Admin → Assistant.")
		case .server(_, "forbidden"?): return String(localized: "You may not write messages in this mailbox.")
		case .server(_, "too_long"?), .server(_, "invalid_request"?): return String(localized: "The text is too long or the request is incomplete. Refine at most 12,000 characters at once.")
		case .server(_, "truncated"?): return String(localized: "The suggestion was incomplete. Try a shorter text.")
		case .server(_, "invalid_output"?), .server(_, "provider_error"?), .decoding: return String(localized: "The AI request failed. Try again.")
		case .rateLimited: return String(localized: "Too many AI requests. Try again shortly.")
		default: return error.userMessage
		}
	}

	private func start() {
		guard let request = model.refineRequest(mode: mode, language: language, instruction: instruction) else { return }
		if request.action == .compose && request.instruction.isEmpty {
			problem = String(localized: "Describe first what the message should say.")
			return
		}
		problem = nil
		isWorking = true
		let api = model.session.api
		task = Task {
			defer { isWorking = false }
			do {
				let text = try await api.refine(request)
				guard !Task.isCancelled else { return }
				suggestion = text
				Haptics.play(.success)
			} catch is CancellationError {
			} catch {
				problem = Self.message(for: error)
				Haptics.play(.error)
			}
		}
	}

	/// What a part of the sheet is called, above it.
	private func label(_ title: LocalizedStringKey) -> some View {
		Text(title).font(Typo.subheadStrong).foregroundStyle(Theme.secondaryText)
	}

	/// An explanation under what it explains.
	private func hint(_ text: LocalizedStringKey) -> some View {
		Text(text).font(Typo.footnote).foregroundStyle(Theme.secondaryText)
	}

	var body: some View {
		ScrollView {
			// Parts are a group's distance apart; a part's name, its control and its hint stay close.
			VStack(alignment: .leading, spacing: Metrics.space4) {
				if let suggestion {
					VStack(alignment: .leading, spacing: Metrics.space2) {
						label("Suggestion")
						Text(suggestion)
							.font(Typo.body)
							.foregroundStyle(Theme.foreground)
							.textSelection(.enabled)
							.frame(maxWidth: .infinity, alignment: .leading)
							.padding(Metrics.space3)
							.background(Theme.muted, in: RoundedRectangle(cornerRadius: Metrics.radiusField))
							.accessibilityIdentifier("refine.suggestion")
						hint("Check the suggestion before you take it. Your signature and the earlier message stay as they are.")
					}
				} else {
					VStack(alignment: .leading, spacing: Metrics.space2) {
						label("Writing instruction")
						TextField("Describe the message or the change …", text: $instruction, prompt: Text("Describe the message or the change …").foregroundStyle(Theme.secondaryText), axis: .vertical)
							.font(Typo.body)
							.foregroundStyle(Theme.foreground)
							.lineLimit(2...5)
							.focused($isInstructing)
							.padding(Metrics.space3)
							.background(Theme.muted, in: RoundedRectangle(cornerRadius: Metrics.radiusField))
							// All of the box starts the writing, not only the field's own lines of text.
							.onTapGesture { isInstructing = true }
							.accessibilityIdentifier("refine.instruction")
					}
					VStack(alignment: .leading, spacing: Metrics.space2) {
						label("Style")
						FlowLayoutPlain(spacing: Metrics.space2) {
							ForEach(RefineRequest.Mode.allCases, id: \.self) { item in
								let selected = item == mode
								Button { mode = item; Haptics.play(.selection) } label: { Text(Self.title(item)) }
									.buttonStyle(.chip(selected: selected))
									.accessibilityAddTraits(selected ? .isSelected : [])
							}
						}
					}
					VStack(alignment: .leading, spacing: Metrics.space2) {
						label("Language")
						Picker("Language", selection: $language) {
							Text("Keep").tag(RefineRequest.Language.keep)
							Text(verbatim: "Deutsch").tag(RefineRequest.Language.de)
							Text(verbatim: "English").tag(RefineRequest.Language.en)
						}
						.pickerStyle(.segmented)
					}
					hint("The text of this message, and for a reply the conversation it answers, is sent to the AI provider set up for this installation.")
				}
				if let problem {
					ProblemNote(text: problem).accessibilityIdentifier("refine.problem")
				}
				if isWorking {
					// A state, in the size and with the small spinner the assistant shows its work with.
					HStack(spacing: Metrics.space2) {
						ProgressView().controlSize(.mini)
						Text(action == .reply ? "Suggesting a reply from the conversation …" : "Working on your text …").font(Typo.footnote).foregroundStyle(Theme.secondaryText)
					}
				}
			}
			.frame(maxWidth: .infinity, alignment: .leading)
			.padding(Metrics.margin)
		}
		.background(Theme.card)
		.safeAreaInset(edge: .top, spacing: 0) {
			SheetHeader(title: "Writing help", closeLabel: "Cancel", onClose: { task?.cancel(); dismiss() })
		}
		.safeAreaInset(edge: .bottom, spacing: 0) {
			// The one action of the sheet at the trailing end, the quiet one at the leading end.
			BottomBar {
				if suggestion != nil {
					Button("Again") { suggestion = nil; start() }
						.buttonStyle(.pill(prominent: false))
					Spacer(minLength: 0)
					Button("Replace") {
						if let suggestion { model.applySuggestion(suggestion) }
						dismiss()
					}
					.buttonStyle(.pill)
				} else {
					Spacer(minLength: 0)
					Button(startTitle, action: start)
						.buttonStyle(.pill)
						.disabled(isWorking)
						.accessibilityIdentifier("refine.start")
				}
			}
		}
		.presentationDetents([.medium, .large])
		.onDisappear { task?.cancel() }
	}
}

/// Chips in rows, each as wide as its text.
struct FlowLayoutPlain: Layout {
	var spacing: CGFloat = Metrics.space2

	private func rows(_ subviews: Subviews, width: CGFloat) -> [(y: CGFloat, height: CGFloat, items: [(Int, CGFloat, CGSize)])] {
		var rows: [(y: CGFloat, height: CGFloat, items: [(Int, CGFloat, CGSize)])] = [(0, 0, [])]
		var x: CGFloat = 0
		for (index, subview) in subviews.enumerated() {
			let size = subview.sizeThatFits(.unspecified)
			if x + size.width > width, !rows[rows.count - 1].items.isEmpty {
				let last = rows[rows.count - 1]
				rows.append((last.y + last.height + spacing, 0, []))
				x = 0
			}
			rows[rows.count - 1].items.append((index, x, size))
			rows[rows.count - 1].height = max(rows[rows.count - 1].height, size.height)
			x += size.width + spacing
		}
		return rows
	}

	func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
		let rows = rows(subviews, width: proposal.width ?? .infinity)
		return CGSize(width: proposal.width ?? 0, height: rows.last.map { $0.y + $0.height } ?? 0)
	}

	func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
		for row in rows(subviews, width: bounds.width) {
			for (index, x, size) in row.items {
				subviews[index].place(at: CGPoint(x: bounds.minX + x, y: bounds.minY + row.y), proposal: ProposedViewSize(size))
			}
		}
	}
}
