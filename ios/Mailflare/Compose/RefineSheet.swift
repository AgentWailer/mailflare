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

	var body: some View {
		NavigationStack {
			ScrollView {
				VStack(alignment: .leading, spacing: 16) {
					if let suggestion {
						Text("Suggestion").font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.secondaryText)
						Text(suggestion)
							.font(.system(size: 16))
							.textSelection(.enabled)
							.frame(maxWidth: .infinity, alignment: .leading)
							.padding(12)
							.background(Theme.muted, in: RoundedRectangle(cornerRadius: 12))
							.accessibilityIdentifier("refine.suggestion")
						Text("Check the suggestion before you take it. Your signature and the earlier message stay as they are.")
							.font(.footnote).foregroundStyle(Theme.secondaryText)
					} else {
						VStack(alignment: .leading, spacing: 6) {
							Text("Writing instruction").font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.secondaryText)
							TextField("Describe the message or the change …", text: $instruction, axis: .vertical)
								.lineLimit(2...5)
								.padding(10)
								.background(Theme.muted, in: RoundedRectangle(cornerRadius: 12))
								.accessibilityIdentifier("refine.instruction")
						}
						VStack(alignment: .leading, spacing: 6) {
							Text("Style").font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.secondaryText)
							FlowLayoutPlain(spacing: 8) {
								ForEach(RefineRequest.Mode.allCases, id: \.self) { item in
									let selected = item == mode
									Button { mode = item; Haptics.play(.selection) } label: {
										Text(Self.title(item))
											.font(.system(size: 14, weight: selected ? .semibold : .regular))
											.padding(.horizontal, 12).frame(height: 36)
											.background(selected ? Theme.selected : Theme.chip, in: RoundedRectangle(cornerRadius: 8))
											.foregroundStyle(selected ? Theme.onSelected : Theme.foreground)
									}
									.buttonStyle(.plain)
									.accessibilityAddTraits(selected ? .isSelected : [])
								}
							}
						}
						VStack(alignment: .leading, spacing: 6) {
							Text("Language").font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.secondaryText)
							Picker("Language", selection: $language) {
								Text("Keep").tag(RefineRequest.Language.keep)
								Text(verbatim: "Deutsch").tag(RefineRequest.Language.de)
								Text(verbatim: "English").tag(RefineRequest.Language.en)
							}
							.pickerStyle(.segmented)
						}
						Text("The text of this message, and for a reply the conversation it answers, is sent to the AI provider set up for this installation.")
							.font(.footnote).foregroundStyle(Theme.secondaryText)
					}
					if let problem {
						Label(problem, systemImage: "exclamationmark.triangle.fill").font(.callout).foregroundStyle(.red)
							.accessibilityIdentifier("refine.problem")
					}
					if isWorking {
						HStack(spacing: 10) {
							ProgressView()
							Text(action == .reply ? "Suggesting a reply from the conversation …" : "Working on your text …").font(.callout).foregroundStyle(Theme.secondaryText)
						}
					}
				}
				.padding(16)
			}
			.background(Theme.card)
			.safeAreaInset(edge: .bottom, spacing: 0) {
				HStack(spacing: 10) {
					if suggestion != nil {
						Button("Again") { suggestion = nil; start() }
							.buttonStyle(.bordered)
						Spacer()
						Button {
							if let suggestion { model.applySuggestion(suggestion) }
							dismiss()
						} label: {
							Text("Replace").font(.system(size: 15, weight: .medium)).foregroundStyle(.white)
								.padding(.horizontal, 22).frame(height: 44).background(Theme.action, in: Capsule())
						}
						.buttonStyle(.plain)
					} else {
						Spacer()
						Button(action: start) {
							Text(startTitle).font(.system(size: 15, weight: .medium)).foregroundStyle(.white)
								.padding(.horizontal, 22).frame(height: 44).background(Theme.action.opacity(isWorking ? 0.45 : 1), in: Capsule())
						}
						.buttonStyle(.plain)
						.disabled(isWorking)
						.accessibilityIdentifier("refine.start")
					}
				}
				.padding(.horizontal, 16).padding(.vertical, 10)
				.background(Theme.card)
			}
			.navigationTitle("Writing help")
			.navigationBarTitleDisplayMode(.inline)
			.toolbar {
				ToolbarItem(placement: .cancellationAction) {
					Button("Cancel") { task?.cancel(); dismiss() }
				}
			}
		}
		.presentationDetents([.medium, .large])
		.onDisappear { task?.cancel() }
	}
}

/// Chips in rows, each as wide as its text.
struct FlowLayoutPlain: Layout {
	var spacing: CGFloat = 8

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
