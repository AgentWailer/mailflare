import SwiftUI
import MailflareKit

/// One row of a list, laid out as the web lays it out on a phone: a tick box, who and when,
/// the subject, one line of the text, and the star at the lower right.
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

	private var row: MessageRow { item.message }
	private var titleSize: CGFloat { compact ? 13 : 16 }
	private var snippetSize: CGFloat { compact ? 12 : 14 }
	private var isUnread: Bool { showsThread ? item.threadUnread > 0 || !row.read : !row.read }
	var background: Color { isSelected ? Theme.selected : isUnread ? Theme.rowUnread : Theme.rowRead }

	var body: some View {
		HStack(alignment: .top, spacing: 0) {
			if let onSelect {
				Button(action: onSelect) {
					Checkbox(isOn: isSelected).frame(width: 44, height: 44)
				}
				.buttonStyle(.plain)
				.accessibilityLabel(Text(isSelected ? "Deselect" : "Select"))
				.accessibilityIdentifier("select." + row.id)
				.padding(.top, compact ? -13 : -10)
			}
			Circle()
				.fill(isUnread ? Theme.primary : .clear)
				.frame(width: 7, height: 7)
				.padding(.top, compact ? 5 : 8)
				.padding(.trailing, 6)
				.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: compact ? 1 : 3) {
				HStack(alignment: .firstTextBaseline, spacing: 8) {
					Text(words.correspondent(of: row))
						.font(.system(size: titleSize, weight: isUnread ? .semibold : .regular))
						.lineLimit(1)
						.layoutPriority(-1)
					if showsThread && item.threadCount > 1 {
						Text(item.threadCount, format: .number)
							.font(.system(size: 13).monospacedDigit())
							.foregroundStyle(Theme.secondaryText)
					}
					Spacer(minLength: 8)
					// The labels stand beside the name, so a row with labels is as tall as one without.
					ForEach(row.labels.prefix(2), id: \.id) { label in
						HStack(spacing: 4) {
							Circle().fill(Color(hex: label.color) ?? .gray).frame(width: 7, height: 7)
							Text(label.name).font(.system(size: compact ? 11 : 12)).lineLimit(1)
						}
						.padding(.horizontal, 5).padding(.vertical, 2)
						.background(Theme.chip, in: RoundedRectangle(cornerRadius: 4))
						.frame(maxWidth: 96)
						.fixedSize()
					}
					Text(words.rowDate(row.createdAt))
						.font(.system(size: 12, weight: isUnread ? .semibold : .regular).monospacedDigit())
						.foregroundStyle(isUnread ? Theme.foreground : Theme.secondaryText)
				}
				HStack(spacing: 6) {
					Text(words.subject(of: row))
						.font(.system(size: titleSize, weight: isUnread ? .semibold : .regular))
						.lineLimit(1)
					if row.attachmentCount > 0 { Image(systemName: "paperclip").font(.system(size: 13)).foregroundStyle(Theme.secondaryText) }
				}
				HStack(alignment: .bottom, spacing: 8) {
					VStack(alignment: .leading, spacing: 5) {
						if let snippet = row.snippet, !snippet.isEmpty {
							Text(snippet)
								.font(.system(size: snippetSize))
								.foregroundStyle(Theme.secondaryText)
								.lineLimit(1)
						}
					}
					Spacer(minLength: 0)
					if let onStar {
						Button(action: onStar) {
							Image(systemName: row.starred ? "star.fill" : "star")
								.font(.system(size: compact ? 16 : 19))
								.foregroundStyle(row.starred ? Theme.star : Theme.secondaryText)
								.frame(width: 36, height: compact ? 20 : 30)
						}
						.buttonStyle(.plain)
						.accessibilityLabel(Text(row.starred ? "Remove star" : "Star"))
					} else if row.starred {
						Image(systemName: "star.fill").font(.system(size: 15)).foregroundStyle(Theme.star)
					}
				}
			}
		}
		.padding(.leading, onSelect == nil ? 16 : 4)
		.padding(.trailing, 10)
		.padding(.vertical, compact ? 6 : 12)
		.foregroundStyle(Theme.foreground)
		.contentShape(Rectangle())
		.accessibilityElement(children: .contain)
		.accessibilityLabel(accessibilityText)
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
