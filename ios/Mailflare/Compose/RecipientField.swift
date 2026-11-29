import SwiftUI
import UniformTypeIdentifiers
import MailflareKit

/// One recipient line: the chosen people as chips, a field to type the next one, and
/// suggestions from the address book while typing.
struct RecipientField: View {
	let title: LocalizedStringKey
	let identifier: String
	@Binding var entries: [String]
	let suggest: (String) -> [RecipientCandidate]
	let entry: (RecipientCandidate) -> String
	/// The line this is, and how a recipient gets from one line to another: by dragging its
	/// chip onto the line or from the chip's menu.
	var line: ComposeModel.RecipientLine = .to
	var move: @MainActor @Sendable (String, ComposeModel.RecipientLine) -> Void = { _, _ in }
	/// Called when a chip is picked up, so lines that are folded away can be shown to drop on.
	var onDragStart: () -> Void = {}
	@State private var isTargeted = false
	/// The chip whose choices are on show.
	@State private var asked: String?
	@State private var typed = ""
	@FocusState private var isFocused: Bool

	/// The room the field for typing needs on a row while it is written in. With less left beside
	/// the chips it starts a row of its own.
	private static let typingRoom: CGFloat = 120
	/// What the field keeps while the cursor is elsewhere and nothing is typed: enough to be found,
	/// too little to need a row of its own. So recipients at rest are not followed by an empty row,
	/// as on the web.
	private static let restingRoom = Metrics.space2
	/// How far a chip takes a touch above and below its own edge: the line around it is its touch
	/// area, so a finger gets `Metrics.touch` although the chip is drawn smaller.
	private static let reach = (Metrics.touch - Metrics.token) / 2

	/// Takes what was typed as a recipient. Several addresses may be pasted at once.
	private func commit() {
		let parts = MailAddress.list(typed.replacingOccurrences(of: ";", with: ","))
		guard !parts.isEmpty else { return }
		for part in parts {
			let text = part.name.map { "\($0) <\(part.address)>" } ?? part.address
			if !entries.contains(where: { MailAddress($0).address.caseInsensitiveCompare(part.address) == .orderedSame }) { entries.append(text) }
		}
		typed = ""
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
				FormLabel(title: title)
				// Every row is as high as a chip, so a line is as high with recipients as without.
				FlowLayout(spacing: Metrics.space2, rowHeight: Metrics.token) {
					ForEach(entries, id: \.self) { item in
						let valid = ComposeModel.isValid(item)
						// A tap on the name offers the other lines, the cross removes, and a chip held
						// for a moment is dragged to another line, as on the web.
						HStack(spacing: 0) {
							// A plain tap, not a menu button: a menu would take the hold that starts a drag.
							Text(MailAddress(item).label).lineLimit(1)
								.padding(.leading, Metrics.space3)
								.frame(height: Metrics.token)
								.padding(.vertical, Self.reach)
								.contentShape(Rectangle())
								.onTapGesture { asked = item }
								.accessibilityAddTraits(.isButton)
								// The chip says where the mail really goes, whatever name it shows.
								.accessibilityLabel(Text(MailAddress(item).address))
								.accessibilityIdentifier("recipient." + line.rawValue)
								.padding(.vertical, -Self.reach)
							Button {
								Haptics.play(.selection)
								entries.removeAll { $0 == item }
							} label: {
								Image(systemName: "xmark").font(.system(size: 11, weight: .medium))
									.padding(.leading, Metrics.space2)
									.padding(.trailing, Metrics.space3)
									.frame(height: Metrics.token)
									.padding(.vertical, Self.reach)
									.contentShape(Rectangle())
							}
							.accessibilityLabel(Text("\(MailAddress(item).address), remove"))
							.padding(.vertical, -Self.reach)
						}
						.font(Typo.subhead)
						.buttonStyle(.plain)
						.foregroundStyle(valid ? Theme.foreground : Theme.danger)
						.background(valid ? Theme.muted : Theme.danger.opacity(0.18), in: Capsule())
						.contentShape(.dragPreview, Capsule())
						.onDrag {
							Haptics.play(.selection)
							onDragStart()
							return NSItemProvider(object: item as NSString)
						}
					}
					TextField("", text: $typed)
						.font(Typo.body)
						.foregroundStyle(Theme.foreground)
						.textContentType(.emailAddress)
						.keyboardType(.emailAddress)
						.textInputAutocapitalization(.never)
						.autocorrectionDisabled()
						.focused($isFocused)
						.frame(minWidth: isFocused || !typed.isEmpty ? Self.typingRoom : Self.restingRoom)
						.onSubmit(commit)
						.onChange(of: typed) { old, value in
							// A chip dropped on the field arrives as text all at once, as a pasted address
							// does. It is a recipient for this line, moved here if another line held it.
							if value.count > old.count + 1, value.hasPrefix(old) {
								let arrived = String(value.dropFirst(old.count)).trimmingCharacters(in: .whitespacesAndNewlines)
								if ComposeModel.isValid(arrived) {
									typed = old
									move(arrived, line)
									return
								}
							}
							if value.hasSuffix(",") || value.hasSuffix(";") || (value.hasSuffix(" ") && ComposeModel.isValid(value.trimmingCharacters(in: .whitespaces))) { commit() }
						}
						.onChange(of: isFocused) { _, focused in if !focused { commit() } }
						.accessibilityIdentifier(identifier)
						.accessibilityLabel(title)
				}
			}
			let suggestions = isFocused ? suggest(typed) : []
			if !suggestions.isEmpty {
				VStack(alignment: .leading, spacing: 0) {
					ForEach(suggestions, id: \.email) { candidate in
						Button {
							entries.append(entry(candidate))
							typed = ""
							Haptics.play(.selection)
						} label: {
							VStack(alignment: .leading, spacing: 0) {
								if let name = candidate.name, !name.isEmpty {
									Text(name).font(Typo.body).foregroundStyle(Theme.foreground)
									Text(candidate.email).font(Typo.footnote).foregroundStyle(Theme.secondaryText)
								} else {
									Text(candidate.email).font(Typo.body).foregroundStyle(Theme.foreground)
								}
							}
							.padding(.vertical, Metrics.space1)
							.frame(maxWidth: .infinity, minHeight: Metrics.touch, alignment: .leading)
							.contentShape(Rectangle())
						}
						.buttonStyle(.plain)
					}
				}
				// In the column of the values, under what is being typed.
				.padding(.leading, Metrics.label + Metrics.space2)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		// The line's own air belongs to it, so a chip dropped between two lines still lands on one.
		// With a row as high as a chip it also brings the line to `Metrics.row`.
		.padding(.vertical, Metrics.space2)
		.background {
			// Shown inside the margins and clear of the hairlines; the line takes the drop on all of its area.
			RoundedRectangle(cornerRadius: Metrics.radiusChip)
				.fill(isTargeted ? Theme.selected.opacity(0.6) : .clear)
				.padding(.horizontal, -Metrics.space2)
				.padding(.vertical, Metrics.space1)
		}
		.contentShape(Rectangle())
		// All of the line starts the typing, not only the field's own line of text. A chip, its
		// cross and a suggestion come first, as they lie on top.
		.onTapGesture { isFocused = true }
		.confirmationDialog(asked.map { MailAddress($0).address } ?? "", isPresented: Binding(get: { asked != nil }, set: { if !$0 { asked = nil } }), titleVisibility: .visible, presenting: asked) { item in
			ForEach(ComposeModel.RecipientLine.allCases.filter { $0 != line }, id: \.self) { other in
				Button(Self.moveTitle(other)) { onDragStart(); move(item, other) }
			}
			Button("Remove", role: .destructive) { entries.removeAll { $0 == item } }
		}
		.onDrop(of: [.plainText], isTargeted: $isTargeted) { providers in
			guard let provider = providers.first else { return false }
			let line = line, move = move
			_ = provider.loadObject(ofClass: NSString.self) { text, _ in
				guard let text = text as? String else { return }
				Task { @MainActor in
					Haptics.play(.selection)
					move(text, line)
				}
			}
			return true
		}
	}

	private static func moveTitle(_ line: ComposeModel.RecipientLine) -> LocalizedStringKey {
		switch line {
		case .to: "Move to To"
		case .cc: "Move to Cc"
		case .bcc: "Move to Bcc"
		}
	}
}

/// Lays chips out in rows and starts a new row when one is full. The last view is the field
/// for typing: it takes what is left of its row.
struct FlowLayout: Layout {
	var spacing: CGFloat = Metrics.space2
	/// The least height of a row, so that a row holding only the field is as high as one with chips.
	var rowHeight: CGFloat = 0

	func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
		let rows = arrange(subviews, width: proposal.width ?? .infinity)
		return CGSize(width: proposal.width ?? rows.map(\.width).max() ?? 0, height: rows.last.map { $0.y + $0.height } ?? 0)
	}

	func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
		for row in arrange(subviews, width: bounds.width) {
			for item in row.items {
				// Centred on its row: a chip fills it, the field for typing is lower than it.
				subviews[item.index].place(at: CGPoint(x: bounds.minX + item.x, y: bounds.minY + row.y + row.height / 2), anchor: .leading, proposal: ProposedViewSize(width: item.width, height: row.height))
			}
		}
	}

	/// The baseline for a label beside the rows: the one the field has when it stands in the
	/// first row, also when chips have pushed it further down. So a line's label stands at one
	/// height whatever the line holds, and on the baseline of what is typed next to it.
	func explicitAlignment(of guide: VerticalAlignment, in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGFloat? {
		guard guide == .firstTextBaseline, let field = subviews.last, let first = arrange(subviews, width: bounds.width).first else { return nil }
		let size = field.dimensions(in: .unspecified)
		return bounds.minY + first.y + (first.height - size.height) / 2 + size[VerticalAlignment.firstTextBaseline]
	}

	private struct Row { var items: [(index: Int, x: CGFloat, width: CGFloat)] = []; var y: CGFloat = 0; var height: CGFloat = 0; var width: CGFloat = 0 }

	private func arrange(_ subviews: Subviews, width: CGFloat) -> [Row] {
		var rows: [Row] = [Row(height: rowHeight)]
		for (index, subview) in subviews.enumerated() {
			let ideal = subview.sizeThatFits(.unspecified)
			let itemWidth = min(ideal.width, width)
			if rows[rows.count - 1].width + itemWidth > width, !rows[rows.count - 1].items.isEmpty {
				let last = rows[rows.count - 1]
				rows.append(Row(y: last.y + last.height + spacing, height: rowHeight))
			}
			var row = rows[rows.count - 1]
			// The field for typing takes what is left of its row.
			let isLast = index == subviews.count - 1
			let x = row.width
			let used = isLast ? max(itemWidth, width - x) : itemWidth
			row.items.append((index, x, used))
			row.width = x + used + spacing
			row.height = max(row.height, ideal.height)
			rows[rows.count - 1] = row
		}
		return rows
	}
}
