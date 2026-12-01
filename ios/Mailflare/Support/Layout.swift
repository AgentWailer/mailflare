import SwiftUI
import UIKit

/// The measures every screen is laid out on, so that text, fields, icons and bars line up from
/// one screen to the next. A view takes its distances from here, not from a number of its own.
nonisolated enum Metrics {
	/// The one horizontal inset. Text, fields, rows and the outer marks of a bar start and end on it.
	static let margin: CGFloat = 16

	// The spacing scale: tight inside a group, generous between groups. Nothing in between.
	/// Two lines of one entry, a small mark and the word it belongs to.
	static let space1: CGFloat = 4
	/// The parts of one control or of one row: an icon and its text, a label and its value.
	static let space2: CGFloat = 8
	/// Controls beside each other, the air above and below a row.
	static let space3: CGFloat = 12
	/// Groups.
	static let space4: CGFloat = 16
	/// Sections.
	static let space6: CGFloat = 24

	/// The smallest area a finger gets, also where the mark inside it is smaller.
	static let touch: CGFloat = 44
	/// A bar: the strip that names a sheet, the line under the header, the reader's line of actions.
	static let bar: CGFloat = 48
	/// A line of a form or of settings at its lowest.
	static let row: CGFloat = 48
	/// The mark of an icon button.
	static let icon: CGFloat = 18
	/// The inset of a bar's edge that holds an icon button: its 44 point area reaches this far
	/// out so that the mark itself stands on `margin`.
	static let iconEdge: CGFloat = 4
	/// What is drawn of a letter starts about a point inside the box of its text. A mark at the
	/// margin is set in by as much, so that marks and text, not their boxes, form one line.
	static let inkInset: CGFloat = 1
	/// The column of a form's labels (From, To, Cc, Bcc), so that what follows starts on one line.
	static let label: CGFloat = 40

	/// Chips, small buttons, a label's tag.
	static let radiusChip: CGFloat = 8
	/// Fields, boxes of text, cards.
	static let radiusField: CGFloat = 12
	/// A bubble of a conversation.
	static let radiusBubble: CGFloat = 18

	/// A chip and a small button.
	static let chip: CGFloat = 36
	/// A recipient in a line of a form: smaller than a chip, because the line around it is the touch area.
	static let token: CGFloat = 32
}

/// The sizes of text, by what the text is. One role, one size, on every screen.
nonisolated enum Typo {
	/// The one large line of a screen that greets or explains.
	static let display = Font.system(size: 22, weight: .medium)
	/// The product's name in the header.
	static let brand = Font.system(size: 20, weight: .bold)
	/// What a sheet or a screen is called.
	static let title = Font.system(size: 17, weight: .semibold)
	/// What is read and written: a sender, a subject, a field, a line of settings.
	static let body = Font.system(size: 16)
	static let bodyStrong = Font.system(size: 16, weight: .semibold)
	/// Running text beside the main thing: an answer of the assistant, an explanation.
	static let callout = Font.system(size: 15)
	/// The words on a button.
	static let button = Font.system(size: 15, weight: .medium)
	/// The second line: a snippet, the name of a list, a chip.
	static let subhead = Font.system(size: 14)
	static let subheadStrong = Font.system(size: 14, weight: .medium)
	/// Hints and what happened: a note under a field, a state, the details of work done.
	static let footnote = Font.system(size: 13)
	/// The smallest: a date, a tag, a count.
	static let caption = Font.system(size: 12)
}

/// How much air a symbol has between what is drawn of it and the box the system lays out for
/// it. It differs from symbol to symbol (three lines have nearly 3 points at each side, a cross
/// 2, an arrow less), so it is measured once per symbol instead of guessed.
@MainActor enum SymbolInk {
	private static var known: [String: (leading: CGFloat, trailing: CGFloat)] = [:]

	static func air(_ symbol: String, size: CGFloat, weight: Font.Weight = .regular) -> (leading: CGFloat, trailing: CGFloat) {
		let key = "\(symbol)|\(size)|\(weight.hashValue)"
		if let hit = known[key] { return hit }
		let measured = measure(symbol, size: size, weight: weight)
		known[key] = measured
		return measured
	}

	private static func measure(_ symbol: String, size: CGFloat, weight: Font.Weight) -> (leading: CGFloat, trailing: CGFloat) {
		// What most symbols have; used when one cannot be drawn.
		let usual: (leading: CGFloat, trailing: CGFloat) = (2, 2)
		let weights: [Font.Weight: UIImage.SymbolWeight] = [.ultraLight: .ultraLight, .thin: .thin, .light: .light, .regular: .regular, .medium: .medium, .semibold: .semibold, .bold: .bold, .heavy: .heavy, .black: .black]
		let configuration = UIImage.SymbolConfiguration(pointSize: size, weight: weights[weight] ?? .regular)
		guard let image = UIImage(systemName: symbol, withConfiguration: configuration), image.size.width > 0, image.size.height > 0 else { return usual }
		let scale: CGFloat = 3
		let width = Int((image.size.width * scale).rounded(.up)), height = Int((image.size.height * scale).rounded(.up))
		let format = UIGraphicsImageRendererFormat()
		format.scale = 1
		format.opaque = false
		// Drawn in white, every byte of a pixel that is covered is above zero, whatever the order of its bytes.
		let drawn = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).image { _ in
			image.withTintColor(.white, renderingMode: .alwaysOriginal).draw(in: CGRect(x: 0, y: 0, width: width, height: height))
		}
		guard let bitmap = drawn.cgImage, let data = bitmap.dataProvider?.data, let bytes = CFDataGetBytePtr(data) else { return usual }
		let perRow = bitmap.bytesPerRow, perPixel = max(1, bitmap.bitsPerPixel / 8)
		func isCovered(column: Int) -> Bool {
			for row in 0..<bitmap.height where bytes[row * perRow + column * perPixel] > 60 { return true }
			return false
		}
		guard let first = (0..<bitmap.width).first(where: isCovered), let last = (0..<bitmap.width).last(where: isCovered) else { return usual }
		return (CGFloat(first) / scale, CGFloat(bitmap.width - 1 - last) / scale)
	}
}

/// A mark that is no button and starts or ends a line on the margin: what is drawn of it, not
/// its box, stands where the text of the lines around it stands.
struct EdgeMark: View {
	let symbol: String
	var size: CGFloat = Metrics.icon
	var weight: Font.Weight = .regular
	var edge: HorizontalEdge = .leading

	var body: some View {
		let ink = SymbolInk.air(symbol, size: size, weight: weight)
		Image(systemName: symbol)
			.font(.system(size: size, weight: weight))
			.offset(x: edge == .leading ? Metrics.inkInset - ink.leading : ink.trailing - Metrics.inkInset)
	}
}

/// The mark of an icon button in its 44 point area, for menus and other controls that bring
/// their own action. `edge` names the side of a bar it ends; what is drawn of the mark then
/// stands on the margin, in line with the text above and below, when the bar is inset by
/// `Metrics.iconEdge` on that side.
struct IconGlyph: View {
	let symbol: String
	var size: CGFloat = Metrics.icon
	var weight: Font.Weight = .regular
	var edge: HorizontalEdge?

	/// From the edge of the touch area to the box of the symbol, less the air inside that box.
	private var inset: CGFloat {
		guard let edge else { return 0 }
		let ink = SymbolInk.air(symbol, size: size, weight: weight)
		return Metrics.margin - Metrics.iconEdge + Metrics.inkInset - (edge == .leading ? ink.leading : ink.trailing)
	}

	var body: some View {
		Image(systemName: symbol)
			.font(.system(size: size, weight: weight))
			.padding(edge == .leading ? .leading : edge == .trailing ? .trailing : [], inset)
			.frame(width: Metrics.touch, height: Metrics.touch, alignment: edge == .leading ? .leading : edge == .trailing ? .trailing : .center)
			.contentShape(Rectangle())
	}
}

/// A button that is only a mark. It takes the colour of the bar it stands in.
struct IconButton: View {
	let symbol: String
	let label: LocalizedStringKey
	var size: CGFloat = Metrics.icon
	var weight: Font.Weight = .regular
	var edge: HorizontalEdge?
	let action: () -> Void

	var body: some View {
		Button(action: action) { IconGlyph(symbol: symbol, size: size, weight: weight, edge: edge) }
			.buttonStyle(.plain)
			.accessibilityLabel(Text(label))
	}
}

/// The app's buttons with words on them. Prominent is the one action a screen is for, on the
/// blue of the round compose button; quiet is everything beside it, as words in the accent
/// colour that start and end on the line of the text around them.
struct PillButtonStyle: ButtonStyle {
	var prominent = true
	/// For a button inside running content, such as an approval in a conversation.
	var compact = false

	func makeBody(configuration: Configuration) -> some View {
		PillLabel(configuration: configuration, prominent: prominent, compact: compact)
	}

	private struct PillLabel: View {
		let configuration: Configuration
		let prominent: Bool
		let compact: Bool
		@Environment(\.isEnabled) private var isEnabled

		var body: some View {
			configuration.label
				.font(compact ? Typo.subheadStrong : Typo.button)
				.lineLimit(1)
				.foregroundStyle(prominent ? Color.white : Theme.primary)
				.padding(.horizontal, prominent ? (compact ? Metrics.space4 : Metrics.space6) : 0)
				.frame(height: compact ? Metrics.chip : Metrics.touch)
				.background(prominent ? Theme.action : Color.clear, in: Capsule())
				.contentShape(Rectangle())
				.opacity(isEnabled ? (configuration.isPressed ? 0.75 : 1) : 0.45)
		}
	}
}

extension ButtonStyle where Self == PillButtonStyle {
	/// The one action a screen is for.
	static var pill: PillButtonStyle { PillButtonStyle() }
	static func pill(prominent: Bool = true, compact: Bool = false) -> PillButtonStyle { PillButtonStyle(prominent: prominent, compact: compact) }
}

/// A choice among a few, as the row of categories shows it.
struct ChipButtonStyle: ButtonStyle {
	var selected = false

	func makeBody(configuration: Configuration) -> some View {
		// As wide as its stronger form, so choosing a chip does not move the ones beside it.
		configuration.label
			.font(Typo.subheadStrong)
			.lineLimit(1)
			.hidden()
			.overlay { configuration.label.font(selected ? Typo.subheadStrong : Typo.subhead).lineLimit(1).fixedSize() }
			.padding(.horizontal, Metrics.space3)
			.frame(height: Metrics.chip)
			.background(selected ? Theme.selected : Theme.chip, in: RoundedRectangle(cornerRadius: Metrics.radiusChip))
			.foregroundStyle(selected ? Theme.onSelected : Theme.foreground)
			.opacity(configuration.isPressed ? 0.75 : 1)
	}
}

extension ButtonStyle where Self == ChipButtonStyle {
	static func chip(selected: Bool) -> ChipButtonStyle { ChipButtonStyle(selected: selected) }
}

/// The strip that names a sheet, as the web names a window: what it is at the margin, and the
/// cross that closes it at the other. More marks go before the cross.
struct SheetHeader<Accessory: View>: View {
	let title: LocalizedStringKey
	/// A mark before the name, in the accent colour.
	var symbol: String?
	let closeLabel: LocalizedStringKey
	let onClose: () -> Void
	@ViewBuilder var accessory: Accessory

	var body: some View {
		HStack(spacing: 0) {
			if let symbol {
				Image(systemName: symbol)
					.font(.system(size: Metrics.icon))
					.foregroundStyle(Theme.primary)
					.padding(.trailing, Metrics.space2)
					.accessibilityHidden(true)
			}
			Text(title).font(Typo.title).lineLimit(1).accessibilityAddTraits(.isHeader)
			Spacer(minLength: Metrics.space3)
			accessory
			IconButton(symbol: "xmark", label: closeLabel, size: 16, weight: .medium, edge: .trailing, action: onClose)
		}
		.foregroundStyle(Theme.foreground)
		.padding(.leading, Metrics.margin)
		.padding(.trailing, Metrics.iconEdge)
		.frame(height: Metrics.bar)
		// A sheet's corners are wide; a little air keeps the name clear of them.
		.padding(.top, Metrics.space1)
		.background(Theme.rowRead)
	}
}

extension SheetHeader where Accessory == EmptyView {
	init(title: LocalizedStringKey, symbol: String? = nil, closeLabel: LocalizedStringKey, onClose: @escaping () -> Void) {
		self.init(title: title, symbol: symbol, closeLabel: closeLabel, onClose: onClose) { EmptyView() }
	}
}

/// The line at the top of a screen that was opened from another: the arrow back on the margin,
/// what the screen is called, and marks of its own at the other end.
struct ScreenHeader<Accessory: View>: View {
	let title: LocalizedStringKey
	let onBack: () -> Void
	@ViewBuilder var accessory: Accessory

	var body: some View {
		VStack(spacing: 0) {
			HStack(spacing: 0) {
				IconButton(symbol: "arrow.left", label: "Back", edge: .leading, action: onBack)
				Text(title).font(Typo.title).lineLimit(1).accessibilityAddTraits(.isHeader)
				Spacer(minLength: Metrics.space3)
				accessory
			}
			.foregroundStyle(Theme.foreground)
			.padding(.leading, Metrics.iconEdge)
			.padding(.trailing, Metrics.margin)
			.frame(height: Metrics.bar)
			Hairline()
		}
		.background(Theme.background.ignoresSafeArea(edges: .top))
	}
}

extension ScreenHeader where Accessory == EmptyView {
	init(title: LocalizedStringKey, onBack: @escaping () -> Void) {
		self.init(title: title, onBack: onBack) { EmptyView() }
	}
}

/// The line of actions at the bottom of a sheet or a screen: on the margin at both ends, with
/// the same air above and below on every screen.
struct BottomBar<Content: View>: View {
	/// `Metrics.iconEdge` for an end that holds an icon button (with its `edge` set), so its mark stands on the margin.
	var leading: CGFloat = Metrics.margin
	var trailing: CGFloat = Metrics.margin
	@ViewBuilder var content: Content

	var body: some View {
		HStack(spacing: Metrics.space3) { content }
			.padding(.leading, leading)
			.padding(.trailing, trailing)
			.padding(.vertical, Metrics.space2)
			.frame(maxWidth: .infinity)
			.background(Theme.card)
	}
}

/// The thin line between two things.
struct Hairline: View {
	@Environment(\.displayScale) private var displayScale

	var body: some View {
		// Not the system's divider: that one turns upright inside a row of a list.
		Rectangle()
			.fill(Theme.border)
			.frame(maxWidth: .infinity)
			.frame(height: 1 / max(displayScale, 1))
			.accessibilityHidden(true)
	}
}

/// The label of a form's line, in the column all labels of the form share.
struct FormLabel: View {
	let title: LocalizedStringKey
	/// Wider where a form has longer labels; all labels of one form share one width.
	var width: CGFloat = Metrics.label

	var body: some View {
		Text(title)
			.font(Typo.body)
			.foregroundStyle(Theme.secondaryText)
			.lineLimit(1)
			.frame(width: width, alignment: .leading)
	}
}

/// Something that went wrong, said where it happened.
struct ProblemNote: View {
	let text: String

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
			Image(systemName: "exclamationmark.triangle.fill").accessibilityHidden(true)
			Text(text).frame(maxWidth: .infinity, alignment: .leading)
		}
		.font(Typo.subhead)
		.foregroundStyle(Theme.danger)
	}
}

extension View {
	/// For a row that scrolls sideways: it is exactly as tall as its content and does not move up
	/// or down under a finger that drags it.
	func horizontalOnly() -> some View {
		fixedSize(horizontal: false, vertical: true)
			.scrollBounceBehavior(.basedOnSize, axes: .vertical)
	}
}
