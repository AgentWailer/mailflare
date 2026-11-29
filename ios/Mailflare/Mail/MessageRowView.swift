import SwiftUI
import MailflareKit

/// One row of a list, laid out as the web lays it out on a phone: a tick box, who and when,
/// the subject, one line of the text, and the star at the lower right.
///
/// Across, everything stands on the margin: the tick box or the unread dot at the leading end,
/// the date, the tags and the star at the trailing end. The three texts share one leading edge,
/// read or unread, because the dot keeps its place when it is not shown.
struct MessageRowView: View {
	let item: ListItem
	let showsThread: Bool
	var isSelected = false
	/// The web's compact density: the same row with smaller text and less air.
	var compact = false
	/// Nil where rows cannot be ticked or starred, such as search results.
	var onSelect: (() -> Void)?
	var onStar: (() -> Void)?
	private let words = Presentation.current

	/// The unread dot, and the dot of a label's colour.
	private static let dot: CGFloat = 8
	/// The widest a label's tag gets beside the name; a longer name is cut short.
	private static let tagWidth: CGFloat = 96

	private var row: MessageRow { item.message }
	private var isUnread: Bool { showsThread ? item.threadUnread > 0 || !row.read : !row.read }
	var background: Color { isSelected ? Theme.selected : isUnread ? Theme.rowUnread : Theme.rowRead }

	/// The height of each of the three lines, as on the web (20, compact less). The lines are boxes
	/// of this height with nothing between them, so the row is set tight, a mark can be centred on
	/// the line it belongs to, and a row is exactly as high with a tag, a paperclip, a count or a
	/// star as without.
	private var line: CGFloat { compact ? 16 : 20 }
	private var titleFont: Font { (compact ? Typo.footnote : Typo.body).weight(isUnread ? .semibold : .regular) }
	private var snippetFont: Font { compact ? Typo.caption : Typo.subhead }
	private var smallFont: Font { compact ? Typo.caption : Typo.footnote }
	private var starSize: CGFloat { compact ? 16 : Metrics.icon }

	var body: some View {
		HStack(alignment: .top, spacing: 0) {
			if let onSelect {
				Button(action: onSelect) {
					Checkbox(isOn: isSelected)
						.frame(width: Metrics.touch, height: Metrics.touch)
						.contentShape(Rectangle())
				}
				.buttonStyle(.plain)
				.accessibilityLabel(Text(isSelected ? "Deselect" : "Select"))
				.accessibilityIdentifier("select." + row.id)
				// Only the box takes room, so it stands on the margin and on the first line; the area
				// a finger gets reaches around it.
				.frame(width: Metrics.icon, height: line)
				.padding(.trailing, Metrics.space3)
			}
			Circle()
				.fill(isUnread ? Theme.primary : .clear)
				.frame(width: Self.dot, height: Self.dot)
				.frame(height: line)
				.padding(.trailing, Metrics.space2)
				.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: 0) {
				HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
					Text(words.correspondent(of: row))
						.font(titleFont)
						.lineLimit(1)
						.layoutPriority(-1)
					if showsThread && item.threadCount > 1 {
						Text(item.threadCount, format: .number)
							.font(smallFont.monospacedDigit())
							.foregroundStyle(Theme.secondaryText)
					}
					Spacer(minLength: 0)
					ForEach(row.labels.prefix(2), id: \.id) { label in
						HStack(spacing: Metrics.space1) {
							Circle().fill(Color(hex: label.color) ?? Theme.secondaryText).frame(width: Self.dot, height: Self.dot)
							Text(label.name).font(Typo.caption).lineLimit(1)
						}
						.padding(.horizontal, Metrics.space2)
						// The tag's ground reaches a little above and below its text without taking
						// room: the tag stays inside the line, on the baseline of the name and the date.
						.background { RoundedRectangle(cornerRadius: Metrics.radiusChip).fill(Theme.chip).padding(.vertical, compact ? -1 : -2) }
						.frame(maxWidth: Self.tagWidth)
						.fixedSize()
					}
					Text(words.rowDate(row.createdAt))
						.font(Typo.caption.weight(isUnread ? .semibold : .regular).monospacedDigit())
						.foregroundStyle(isUnread ? Theme.foreground : Theme.secondaryText)
				}
				.frame(height: line)
				HStack(spacing: Metrics.space1) {
					Text(words.subject(of: row))
						.font(titleFont)
						.lineLimit(1)
					if row.attachmentCount > 0 {
						Image(systemName: "paperclip").font(.system(size: compact ? 11 : 13)).foregroundStyle(Theme.secondaryText)
					}
				}
				.frame(height: line)
				HStack(spacing: 0) {
					if let snippet = row.snippet, !snippet.isEmpty {
						Text(snippet)
							.font(snippetFont)
							.foregroundStyle(Theme.secondaryText)
							.lineLimit(1)
					}
					Spacer(minLength: 0)
					star
				}
				.frame(height: line)
			}
		}
		.padding(.horizontal, Metrics.margin)
		.padding(.vertical, compact ? Metrics.space2 : Metrics.space3)
		.foregroundStyle(Theme.foreground)
		// The row draws its own line, from edge to edge; the list's own stops short of the trailing edge.
		.overlay(alignment: .bottom) { Hairline() }
		.contentShape(Rectangle())
		.accessibilityElement(children: .contain)
		.accessibilityLabel(accessibilityText)
	}

	/// The star on the line of the snippet, its mark on the margin under the date.
	@ViewBuilder private var star: some View {
		if let onStar {
			IconButton(symbol: row.starred ? "star.fill" : "star", label: row.starred ? "Remove star" : "Star", size: starSize, edge: .trailing, action: onStar)
				.foregroundStyle(row.starred ? Theme.star : Theme.secondaryText)
				// Only the mark takes room. The area a finger gets reaches into the margin, as at the
				// end of a bar, and over the lines above and below, so the line stays as high as its text.
				.padding(.trailing, Metrics.iconEdge - Metrics.margin)
				.frame(width: starSize, height: line, alignment: .trailing)
				.padding(.leading, Metrics.space3)
		} else if row.starred {
			EdgeMark(symbol: "star.fill", size: starSize, edge: .trailing)
				.foregroundStyle(Theme.star)
				.frame(width: starSize, height: line, alignment: .trailing)
				.padding(.leading, Metrics.space3)
		}
	}

	private var accessibilityText: Text {
		var parts: [String] = []
		if isUnread { parts.append(words.text("Unread")) }
		parts.append(words.correspondent(of: row))
		parts.append(words.subject(of: row))
		if let snippet = row.snippet, !snippet.isEmpty { parts.append(snippet) }
		parts.append(words.rowDate(row.createdAt))
		if row.starred { parts.append(words.text("Starred")) }
		if row.attachmentCount > 0 { parts.append(words.text("Has attachments")) }
		if showsThread && item.threadCount > 1 { parts.append(words.text("%lld messages", item.threadCount)) }
		return Text(parts.joined(separator: ", "))
	}
}
