import SwiftUI
import UIKit

/// The colours and shapes of the web interface (`src/app/globals.css`), so the app looks like it.
nonisolated enum Theme {
	private static func dynamic(_ light: UInt32, _ dark: UInt32) -> Color {
		// SwiftUI resolves colours off the main thread too, so this closure must not belong to it.
		Color(UIColor { @Sendable traits in
			let value = traits.userInterfaceStyle == .dark ? dark : light
			return UIColor(red: CGFloat((value >> 16) & 0xFF) / 255, green: CGFloat((value >> 8) & 0xFF) / 255, blue: CGFloat(value & 0xFF) / 255, alpha: 1)
		})
	}

	/// The shell around lists and messages.
	static let background = dynamic(0xF6F8FC, 0x202124)
	static let foreground = dynamic(0x202124, 0xE8EAED)
	/// Surfaces that carry content: a message, a form.
	static let card = dynamic(0xFFFFFF, 0x292A2D)
	/// Fields and chips at rest.
	static let muted = dynamic(0xE9EEF6, 0x303134)
	static let chip = dynamic(0xEEF3FB, 0x303134)
	static let border = dynamic(0xDADCE0, 0x3C4043)
	static let primary = dynamic(0x0B57D0, 0x8AB4F8)
	static let onPrimary = dynamic(0xFFFFFF, 0x202124)
	/// The round button that starts a message keeps its blue in the dark, as on the web.
	static let action = dynamic(0x0B57D0, 0x1A73E8)
	static let secondaryText = dynamic(0x5F6368, 0x9AA0A6)
	static let rowRead = dynamic(0xF1F3F4, 0x202124)
	static let rowUnread = dynamic(0xFFFFFF, 0x303134)
	/// A chosen row, chip or folder.
	static let selected = dynamic(0xD3E3FD, 0x33486A)
	static let onSelected = dynamic(0x0B57D0, 0xE8EAED)
	static let star = dynamic(0xF4B400, 0xE8710A)
	/// Something that went wrong, and what cannot be undone.
	static let danger = dynamic(0xDC2626, 0xF87171)
	/// A state worth knowing that is no failure, such as being offline: the web's amber.
	static let warning = dynamic(0xBB4D00, 0xFFD230)

	/// The colours behind a correspondent's initial, picked by their address so one sender keeps one.
	private static let avatars: [Color] = [
		dynamic(0xFFD6D9, 0xFFD6D9), dynamic(0xFFE0B2, 0xFFE0B2), dynamic(0xFFF1B8, 0xFFF1B8), dynamic(0xCDEFD3, 0xCDEFD3),
		dynamic(0xC8E7F5, 0xC8E7F5), dynamic(0xD3E3FD, 0xD3E3FD), dynamic(0xE4D7FB, 0xE4D7FB), dynamic(0xF9D2EA, 0xF9D2EA),
	]

	static func avatar(for key: String) -> Color {
		let sum = key.lowercased().unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xFFFF }
		return avatars[sum % avatars.count]
	}
}

/// The app's own mark, the one on its icon.
struct Logo: View {
	var size: CGFloat = 32

	var body: some View {
		Image("Logo")
			.resizable()
			.frame(width: size, height: size)
			.clipShape(RoundedRectangle(cornerRadius: size * 0.23, style: .continuous))
			.accessibilityHidden(true)
	}
}

/// A correspondent's initial on their colour.
struct Avatar: View {
	let name: String
	let key: String
	var size: CGFloat = 36

	var body: some View {
		Text(String(initials(name).prefix(1)))
			.font(.system(size: size * 0.42, weight: .semibold))
			.foregroundStyle(Color(red: 0.13, green: 0.13, blue: 0.14))
			.frame(width: size, height: size)
			.background(Theme.avatar(for: key), in: Circle())
			.accessibilityHidden(true)
	}
}

/// The square tick box of the web's lists.
struct Checkbox: View {
	let isOn: Bool

	var body: some View {
		ZStack {
			RoundedRectangle(cornerRadius: 3)
				.fill(isOn ? Theme.primary : Theme.card)
			RoundedRectangle(cornerRadius: 3)
				.strokeBorder(isOn ? Theme.primary : Theme.secondaryText, lineWidth: 1.5)
			if isOn { Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundStyle(Theme.onPrimary) }
		}
		.frame(width: 18, height: 18)
	}
}
