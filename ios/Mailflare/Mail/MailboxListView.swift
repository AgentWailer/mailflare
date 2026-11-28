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
			VStack(alignment: .leading, spacing: 2) {
				HStack(spacing: 12) {
					Button { shell.showsSidebar = false } label: {
						Image(systemName: "xmark").font(.system(size: 17)).frame(width: 44, height: 44)
					}
					.accessibilityLabel(Text("Close menu"))
					Logo(size: 30)
					Text(verbatim: "Mailflare").font(.system(size: 19, weight: .semibold))
				}
				.foregroundStyle(Theme.foreground)
				.padding(.bottom, 10)

				Button {
					shell.showsSidebar = false
					composer.intent = .new()
				} label: {
					HStack(spacing: 14) {
						Image(systemName: "square.and.pencil").font(.system(size: 18))
						Text("Compose").font(.system(size: 16))
						Spacer()
					}
					.padding(.horizontal, 14)
					.frame(height: 50)
					.foregroundStyle(Theme.onSelected)
					.background(Theme.selected.opacity(0.75), in: RoundedRectangle(cornerRadius: 14))
					.shadow(color: .black.opacity(0.12), radius: 2, y: 1)
				}
				.buttonStyle(.plain)
				.padding(.bottom, 12)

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
					SidebarRow(title: words.text("Outbox"), symbol: failed ? "exclamationmark.circle" : "arrow.up.circle", tint: failed ? .red : nil, count: waiting.count, isCurrent: false) { shell.open(.outbox) }
				}
				Button {
					withAnimation { showsMoreFolders.toggle() }
				} label: {
					HStack(spacing: 14) {
						Image(systemName: showsMoreFolders ? "chevron.up" : "chevron.down").font(.system(size: 13)).frame(width: 22)
						Text(showsMoreFolders ? "Fewer folders" : "More folders").font(.system(size: 15))
						Spacer()
					}
					.padding(.horizontal, 14)
					.frame(height: 44)
					.foregroundStyle(Theme.secondaryText)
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
			.padding(.horizontal, 12)
			.padding(.top, 4)
			.padding(.bottom, 32)
		}
		.task {
			for await tree in session.store.observeMailboxes() { self.tree = tree }
		}
		.task {
			for await waiting in session.store.observeOutgoing() { self.waiting = waiting }
		}
	}
}

private struct SidebarHeading: View {
	let title: LocalizedStringKey
	init(_ title: LocalizedStringKey) { self.title = title }

	var body: some View {
		Text(title)
			.font(.system(size: 12, weight: .medium))
			.foregroundStyle(Theme.secondaryText)
			.padding(.horizontal, 14)
			.padding(.top, 8)
			.padding(.bottom, 6)
			.accessibilityAddTraits(.isHeader)
	}
}

private struct SidebarDivider: View {
	var body: some View {
		Rectangle().fill(Theme.border).frame(height: 1).padding(.vertical, 8)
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
			HStack(spacing: 14) {
				Image(systemName: symbol).font(.system(size: 17)).foregroundStyle(tint ?? Theme.foreground).frame(width: 22)
				Text(title).font(.system(size: 15, weight: isCurrent || count > 0 ? .semibold : .regular)).lineLimit(1)
				Spacer()
				if count > 0 {
					Text(count, format: .number).font(.system(size: 13, weight: .medium).monospacedDigit())
				}
			}
			.padding(.horizontal, 14)
			.frame(height: 44)
			.foregroundStyle(Theme.foreground)
			.background(isCurrent ? Theme.selected : .clear, in: RoundedRectangle(cornerRadius: 14))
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
			Avatar(name: session.account.name.isEmpty ? session.account.email : session.account.name, key: session.account.email, size: 38)
				.frame(width: 44, height: 44)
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
