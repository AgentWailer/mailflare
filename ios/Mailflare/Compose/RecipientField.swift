import SwiftUI
import MailflareKit

/// A recipient carried from one line to another under the finger. The composer holds one and
/// gives it to its lines; they say where they lie, and the composer draws the chip in hand.
///
/// It is the app's own gesture, not the system's drag and drop: a text field takes a system
/// drop for itself, and the field for typing covers most of a line.
@Observable
final class RecipientDrag {
	/// The space the lines and the finger are measured in.
	static let space = "compose.recipients"

	/// The entry in hand and the line it was taken from.
	private(set) var item: String?
	private(set) var origin: ComposeModel.RecipientLine?
	/// Where the finger is. Nil until it has moved.
	var location: CGPoint?
	/// Where the lines lie.
	var frames: [ComposeModel.RecipientLine: CGRect] = [:]

	/// The line under the finger, if it is another one than the chip came from.
	var target: ComposeModel.RecipientLine? {
		guard item != nil, let location else { return nil }
		// A line reaches from edge to edge, so only the height counts.
		let line = frames.first { location.y >= $0.value.minY && location.y < $0.value.maxY }?.key
		return line == origin ? nil : line
	}

	func pickUp(_ item: String, from line: ComposeModel.RecipientLine) {
		self.item = item
		origin = line
		location = nil
	}

	func putDown() {
		item = nil
		origin = nil
		location = nil
	}
}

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
	/// The chip in hand, shared by the lines of one composer.
	var drag = RecipientDrag()
	/// True while a finger holds a chip of this line. It falls back by itself when the touch
	/// ends or is taken away, which is what puts the chip down in every case.
	@GestureState private var isHolding = false
	/// Set while a chip is in hand and for a moment after, so letting it go is not also a tap on it.
	@State private var wasCarried = false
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
	/// How long a chip is held before it comes along, as on the web: shorter and a swipe over it
	/// would no longer scroll.
	private static let hold = 0.3

	private var isTargeted: Bool { drag.target == line }

	/// Holding a chip picks it up; moving then carries it; letting go over another line moves it there.
	private func carry(_ item: String) -> some Gesture {
		LongPressGesture(minimumDuration: Self.hold)
			.sequenced(before: DragGesture(minimumDistance: 0, coordinateSpace: .named(RecipientDrag.space)))
			.updating($isHolding) { value, isHolding, _ in
				if case .second(true, _) = value { isHolding = true }
			}
			.onChanged { value in
				guard case .second(true, let moved) = value else { return }
				if drag.item == nil {
					Haptics.play(.selection)
					wasCarried = true
					drag.pickUp(item, from: line)
					onDragStart()
				}
				if let moved { drag.location = moved.location }
			}
			.onEnded { value in
				guard case .second(true, _) = value, drag.item == item, let target = drag.target else { return }
				Haptics.play(.selection)
				move(item, target)
			}
	}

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
								// Let go at once, the chip shows its choices; held, it comes along instead.
								.onTapGesture { if !wasCarried { asked = item } }
								.simultaneousGesture(carry(item))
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
						// The chip in hand is drawn by the composer under the finger; its place stays, paler.
						.opacity(drag.item == item && drag.origin == line ? 0.35 : 1)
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
							// A pasted address arrives all at once. It is a recipient for this line, moved here
							// if another line held it.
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
			// Shown inside the margins and clear of the hairlines while a chip is held over the line.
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
		// The line says where it lies, so the chip in hand knows which line it is over.
		.background {
			GeometryReader { proxy in
				Color.clear
					.onChange(of: proxy.frame(in: .named(RecipientDrag.space)), initial: true) { _, frame in drag.frames[line] = frame }
			}
		}
		.onDisappear { drag.frames[line] = nil }
		.onChange(of: isHolding) { _, holding in
			guard !holding else { return }
			if drag.origin == line { drag.putDown() }
			Task {
				try? await Task.sleep(for: .milliseconds(300))
				wasCarried = false
			}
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
