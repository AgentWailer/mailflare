import SwiftUI
import MailflareKit

/// The sidebar of the web interface: writing, the folders with their unread counts, the
/// categories, the user's own labels, and the other areas.
struct SidebarView: View {
	let session: AccountSession
	@Environment(Shell.self) private var shell
	@Environment(ComposeCoordinator.self) private var composer
	@State private var tree = MailboxTree()
	@State private var waiting: [OutgoingMessage] = []
	@AppStorage("list.conversations") private var conversations = true
	@AppStorage("sidebar.moreFolders") private var showsMoreFolders = false
	private let words = Presentation.current

	private static let mainFolders: [SystemFolder] = [.inbox, .starred, .all, .sent, .drafts]
	private static let moreFolders: [SystemFolder] = [.snoozed, .scheduled, .archived, .spam, .trash]
	private static let categories: [SystemFolder] = [.invoices, .promotions, .social, .orders]

	private func scope(_ folder: SystemFolder, mailboxId: String? = nil, folderId: String? = nil) -> ListScope {
		ListScope(mailboxId: mailboxId, folder: folder, folderId: folderId, conversations: conversations)
	}

	private func unread(_ folder: SystemFolder) -> Int {
		// Drafts and scheduled mail are counted whole: none of them is "unread".
		let count = tree.counts.folders[folder.rawValue]
		return [.drafts, .scheduled].contains(folder) ? count?.total ?? 0 : count?.unread ?? 0
	}

	private func isCurrent(_ scope: ListScope) -> Bool {
		shell.path.isEmpty && shell.scope.folder == scope.folder && shell.scope.folderId == scope.folderId && shell.scope.mailboxId == scope.mailboxId
	}

	private func folder(_ folder: SystemFolder) -> some View {
		let target = scope(folder)
		return SidebarRow(title: words.name(of: folder), symbol: Presentation.symbol(of: folder), count: unread(folder), isCurrent: isCurrent(target)) { shell.show(target) }
	}

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: 0) {
				// The first line of the list's header behind it, part for part: as high, the cross
				// where its menu mark is, the logo and the name where they are there. The names of
				// the rows below start under the logo.
				HStack(spacing: 0) {
					IconButton(symbol: "xmark", label: "Close menu", size: 16, weight: .medium, edge: .leading) { shell.showsSidebar = false }
					Logo(size: SidebarMetrics.logo)
					Text(verbatim: "Mailflare").font(Typo.brand).lineLimit(1).padding(.leading, Metrics.space2)
					Spacer(minLength: 0)
				}
				.foregroundStyle(Theme.foreground)
				.padding(.leading, Metrics.iconEdge)
				.padding(.trailing, Metrics.margin)
				.frame(height: Metrics.bar)

				Button {
					shell.showsSidebar = false
					composer.intent = .new()
				} label: {
					SidebarLine(symbol: "square.and.pencil") {
						Text("Compose").font(Typo.bodyStrong)
						Spacer(minLength: 0)
					}
					.foregroundStyle(Theme.onSelected)
					.background(Theme.selected.opacity(0.75), in: RoundedRectangle(cornerRadius: Metrics.radiusField))
					.shadow(color: .black.opacity(0.12), radius: 2, y: 1)
					.padding(.horizontal, SidebarMetrics.inset)
				}
				.buttonStyle(.plain)
				.padding(.vertical, Metrics.space2)

				if tree.mailboxes.count > 1 {
					SidebarHeading("Mailboxes")
					ForEach(tree.mailboxes) { mailbox in
						let target = scope(.inbox, mailboxId: mailbox.id)
						SidebarRow(title: mailbox.displayName ?? mailbox.address, symbol: mailbox.isShared ? "person.2" : "envelope",
						           count: tree.counts.mailboxes.first { $0.mailboxId == mailbox.id }?.unread ?? 0, isCurrent: isCurrent(target)) { shell.show(target) }
					}
					SidebarDivider()
				}

				SidebarHeading(tree.mailboxes.count > 1 ? "All mailboxes" : "Mailbox")
				ForEach(Self.mainFolders, id: \.self) { folder($0) }
				if !waiting.isEmpty {
					let failed = waiting.contains { $0.state.kind == .failed }
					SidebarRow(title: words.text("Outbox"), symbol: failed ? "exclamationmark.circle" : "arrow.up.circle", tint: failed ? Theme.danger : nil, count: waiting.count, isCurrent: false) { shell.open(.outbox) }
				}
				Button {
					withAnimation { showsMoreFolders.toggle() }
				} label: {
					SidebarLine(symbol: showsMoreFolders ? "chevron.up" : "chevron.down", size: 13) {
						Text(showsMoreFolders ? "Fewer folders" : "More folders").font(Typo.body)
						Spacer(minLength: 0)
					}
					.foregroundStyle(Theme.secondaryText)
					.padding(.horizontal, SidebarMetrics.inset)
					.contentShape(Rectangle())
				}
				.buttonStyle(.plain)
				if showsMoreFolders { ForEach(Self.moreFolders, id: \.self) { folder($0) } }

				SidebarDivider()
				SidebarHeading("Categories")
				ForEach(Self.categories, id: \.self) { folder($0) }

				if !tree.folders.isEmpty {
					SidebarDivider()
					SidebarHeading("Labels")
					ForEach(tree.folders) { folder in
						let target = scope(.inbox, mailboxId: folder.mailboxId, folderId: folder.id)
						SidebarRow(title: folder.name, symbol: "folder", tint: Color(hex: folder.color), count: tree.counts.customFolders[folder.id]?.unread ?? 0, isCurrent: isCurrent(target)) { shell.show(target) }
					}
				}

				SidebarDivider()
				SidebarRow(title: words.text("Calendar"), symbol: "calendar", count: 0, isCurrent: false) { shell.open(.web(.calendar)) }
				SidebarRow(title: words.text("Drive"), symbol: "externaldrive", count: 0, isCurrent: false) { shell.open(.web(.drive)) }
				if session.account.isAdmin {
					SidebarRow(title: words.text("Administration"), symbol: "wrench.and.screwdriver", count: 0, isCurrent: false) { shell.open(.web(.admin)) }
				}
				SidebarRow(title: words.text("Settings"), symbol: "gearshape", count: 0, isCurrent: false) { shell.open(.appSettings) }
			}
			// The drawer reaches under the home indicator; this keeps the last row clear of it.
			.padding(.bottom, Metrics.space6)
		}
		.task {
			for await tree in session.store.observeMailboxes() { self.tree = tree }
		}
		.task {
			for await waiting in session.store.observeOutgoing() { self.waiting = waiting }
		}
	}
}

/// The sidebar's own measures, put together from the shared ones. A row's highlight stands in
/// from both edges of the drawer by the same amount, and what the row holds starts and ends on
/// the margin: the marks in one column, the names in the next, the counts on the other margin.
private enum SidebarMetrics {
	/// How far a row's highlight and the compose button stand in from the drawer's edges: as
	/// far as the area of an icon button at the edge of a bar does.
	static let inset = Metrics.iconEdge
	/// From the highlight's edge to what the row holds, which puts that on `Metrics.margin`.
	static let padding = Metrics.margin - inset
	/// The column every mark is centred in. It is wider than the marks, so a name never starts
	/// where its mark happens to end. With `Metrics.space2` after it the names start where the
	/// area of the cross in the header ends, which is where the logo stands.
	static let iconColumn = Metrics.space6
	/// A row and the compose button, as high as the web's rows and the search field of the list.
	static let row = Metrics.touch
	/// The product's mark beside its name, as large as in the list's header.
	static let logo: CGFloat = 28
}

/// The line every entry of the sidebar is laid out on: its mark in the shared column, then its name.
private struct SidebarLine<Content: View>: View {
	let symbol: String
	var size: CGFloat = Metrics.icon
	/// The mark's own colour; without one it takes the line's.
	var tint: Color?
	@ViewBuilder var content: Content

	var body: some View {
		HStack(spacing: Metrics.space2) {
			Image(systemName: symbol)
				.font(.system(size: size))
				.foregroundStyle(tint.map { AnyShapeStyle($0) } ?? AnyShapeStyle(.foreground))
				.frame(width: SidebarMetrics.iconColumn)
				.accessibilityHidden(true)
			content
		}
		.padding(.horizontal, SidebarMetrics.padding)
		.frame(height: SidebarMetrics.row)
	}
}

/// The name of a group of entries, on the margin like the marks under it. It stands right on
/// its first row, whose own height is the air between them, and further from what is above.
private struct SidebarHeading: View {
	let title: LocalizedStringKey
	init(_ title: LocalizedStringKey) { self.title = title }

	var body: some View {
		Text(title)
			.font(Typo.subheadStrong)
			.foregroundStyle(Theme.secondaryText)
			.lineLimit(1)
			.padding(.horizontal, Metrics.margin)
			.padding(.top, Metrics.space3)
			.accessibilityAddTraits(.isHeader)
	}
}

/// The line between two groups, from margin to margin, as far from the row above as from the row below.
private struct SidebarDivider: View {
	var body: some View {
		Hairline().padding(.horizontal, Metrics.margin).padding(.vertical, Metrics.space2)
	}
}

/// One entry of the sidebar. Its name is bold while it holds unread mail, as on the web.
struct SidebarRow: View {
	let title: String
	let symbol: String
	var tint: Color?
	let count: Int
	let isCurrent: Bool
	let action: () -> Void

	var body: some View {
		Button(action: action) {
			SidebarLine(symbol: symbol, tint: tint) {
				HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
					Text(title).font(isCurrent || count > 0 ? Typo.bodyStrong : Typo.body).lineLimit(1)
					Spacer(minLength: 0)
					if count > 0 {
						// The size of a count; its weight follows the name beside it, which is bold while there
						// is one. Digits of their own width: a 1 of the width of an 8 ends two points short of the margin.
						Text(count, format: .number).font(Typo.caption.weight(.medium)).fixedSize()
					}
				}
			}
			.foregroundStyle(Theme.foreground)
			.background(isCurrent ? Theme.selected : .clear, in: RoundedRectangle(cornerRadius: Metrics.radiusField))
			.padding(.horizontal, SidebarMetrics.inset)
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.accessibilityLabel(count > 0 ? Text("\(title), \(count) unread") : Text(title))
		.accessibilityAddTraits(isCurrent ? .isSelected : [])
	}
}

/// The profile button: which account is in use, switching, adding and signing out.
struct AccountSwitcher: View {
	let session: AccountSession
	@Environment(AppModel.self) private var model

	var body: some View {
		Menu {
			Section(session.account.email) {
				ForEach(model.accounts.filter { $0.userId != session.account.userId }) { account in
					Button(account.email, systemImage: "person.crop.circle") {
						Haptics.play(.selection)
						Task { await model.switchAccount(userId: account.userId) }
					}
				}
				Button("Add account", systemImage: "plus") { model.beginAddingAccount() }
			}
		} label: {
			// As wide as the round picture (36) and as high as a touch area, with no air of its
			// own around it: whoever places it can put its edge on the margin.
			Avatar(name: session.account.name.isEmpty ? session.account.email : session.account.name, key: session.account.email)
				.frame(height: Metrics.touch)
				.contentShape(Rectangle())
		}
		.accessibilityLabel(Text("Account: \(session.account.email)"))
	}
}

func initials(_ name: String) -> String {
	let words = name.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).prefix(2)
	let letters = words.compactMap(\.first).map(String.init).joined().uppercased()
	return letters.isEmpty ? "?" : letters
}

extension Color {
	/// A `#rrggbb` colour as the web stores it for folders. Nil when it is not one.
	init?(hex: String?) {
		guard let hex, hex.hasPrefix("#"), hex.count == 7, let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
		self.init(.sRGB, red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
	}
}
