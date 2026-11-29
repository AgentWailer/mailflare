import SwiftUI
import MailflareKit

/// What the screens of the signed-in app share: the list on show, what lies on top of it, and
/// whether the sidebar is out.
@Observable
final class Shell {
	var scope: ListScope
	var path: [Route] = []
	var showsSidebar = false

	init(scope: ListScope) {
		self.scope = scope
	}

	func show(_ scope: ListScope) {
		self.scope = scope
		path = []
		showsSidebar = false
	}

	func open(_ route: Route) {
		showsSidebar = false
		path.append(route)
	}
}

/// A list of mail under the header of the web interface: the menu, the name, settings and the
/// account, the search field, and in the inbox the row of categories.
struct MessageListView: View {
	let session: AccountSession
	@State private var scope: ListScope
	@State private var query = ""
	@State private var search: SearchModel
	@FocusState private var isSearchFocused: Bool
	@Environment(Shell.self) private var shell
	@Environment(ComposeCoordinator.self) private var composer
	@Environment(AssistantCoordinator.self) private var assistant
	private let showsCategories: Bool

	/// The assistant works in one mailbox: the one on show, or the user's own for all of them.
	private func askAssistant() {
		isSearchFocused = false
		let mailboxes = ((try? session.store.mailboxTree()) ?? MailboxTree()).mailboxes
		guard let mailboxId = scope.mailboxId ?? (mailboxes.first { $0.isPrimary == true } ?? mailboxes.first)?.id else { return }
		assistant.request = AssistantRequest(mailboxId: mailboxId)
	}

	init(scope: ListScope, session: AccountSession) {
		self.session = session
		_scope = State(initialValue: scope)
		_search = State(initialValue: SearchModel(session: session, mailboxId: scope.mailboxId))
		showsCategories = scope.folder.isCategory && scope.folderId == nil
	}

	var body: some View {
		MessageListContent(scope: scope, session: session, showsCategories: showsCategories, category: $scope.folder)
			.id(scope)
			// The results lie over the list instead of replacing it: taking the list away while
			// the field is being typed in ends the typing. A search looks through the whole
			// mailbox, not only the list it was started from.
			.overlay {
				if search.isSearching {
					SearchResultsView(model: search, session: session).background(Theme.card.ignoresSafeArea())
				}
			}
			.safeAreaInset(edge: .top, spacing: 0) { header }
			.overlay(alignment: .bottomTrailing) {
				if !search.isSearching && !isSearchFocused {
					Button { composer.intent = .new() } label: {
						Image(systemName: "pencil")
							.font(.system(size: 22, weight: .medium))
							.foregroundStyle(.white)
							.frame(width: 56, height: 56)
							.background(Theme.action, in: Circle())
							.shadow(color: .black.opacity(0.25), radius: 6, y: 3)
					}
					.accessibilityLabel(Text("New message"))
					.padding(.trailing, 16)
					.padding(.bottom, 12)
				}
			}
			.background(Theme.card)
			.toolbar(.hidden, for: .navigationBar)
			.onChange(of: query) { _, text in search.search(text) }
			.onChange(of: scope, initial: true) { _, scope in
				// Remember the list so the app opens on it the next time.
				if let json = try? JSONEncoder().encode(scope) { try? session.store.setSetting(SettingKey.lastScope, String(decoding: json, as: UTF8.self)) }
			}
	}

	private var header: some View {
		VStack(spacing: 10) {
			HStack(spacing: 4) {
				Button { isSearchFocused = false; shell.showsSidebar = true } label: {
					Image(systemName: "line.3.horizontal").font(.system(size: 20)).frame(width: 44, height: 44)
				}
				.accessibilityLabel(Text("Menu"))
				Logo(size: 28).padding(.trailing, 6)
				Text(verbatim: "Mailflare")
					.font(.system(size: 20, weight: .bold))
					.foregroundStyle(Theme.primary)
				Spacer()
				Button { shell.open(.appSettings) } label: {
					Image(systemName: "gearshape").font(.system(size: 19)).frame(width: 44, height: 44)
				}
				.accessibilityLabel(Text("Settings"))
				Button { askAssistant() } label: {
					Image(systemName: "sparkles").font(.system(size: 19)).frame(width: 40, height: 44)
				}
				.accessibilityLabel(Text("Assistant"))
				.accessibilityIdentifier("assistant.open")
				AccountSwitcher(session: session)
			}
			.foregroundStyle(Theme.foreground)
			HStack(spacing: 10) {
				Image(systemName: "magnifyingglass").foregroundStyle(Theme.secondaryText)
				TextField("Search mail", text: $query)
					.focused($isSearchFocused)
					.autocorrectionDisabled()
					.textInputAutocapitalization(.never)
					.submitLabel(.search)
					.accessibilityIdentifier("search")
				if !query.isEmpty || isSearchFocused {
					Button { query = ""; isSearchFocused = false } label: {
						Image(systemName: "xmark").font(.system(size: 14, weight: .medium)).foregroundStyle(Theme.secondaryText).frame(width: 30, height: 30)
					}
					.accessibilityLabel(Text("End search"))
				}
			}
			.padding(.horizontal, 14)
			.frame(height: 44)
			.background(Theme.muted, in: RoundedRectangle(cornerRadius: 14))
			.padding(.horizontal, 12)
		}
		.padding(.horizontal, 4)
		.padding(.bottom, 12)
		.background(Theme.background.ignoresSafeArea(edges: .top))
	}
}

private struct MessageListContent: View {
	let session: AccountSession
	let showsCategories: Bool
	@Binding var category: SystemFolder
	@State private var model: MessageListModel
	@AppStorage("list.conversations") private var conversations = true
	@AppStorage("list.compact") private var compact = false
	@State private var prompts = ActionPrompts()
	@State private var tree = MailboxTree()
	@State private var selection = Set<String>()
	@Environment(ComposeCoordinator.self) private var composer
	@Environment(Shell.self) private var shell
	private let words = Presentation.current

	/// Rows show their tick boxes only while the user is selecting, so they cost no room otherwise.
	@State private var isSelecting = false
	/// Set while the selection is everything the list holds, also rows not yet shown.
	@State private var selectsWholeList = false
	/// Counted when selecting starts, not with every redraw.
	@State private var wholeCount = 0

	private func run(_ action: RowAction, on item: ListItem) {
		prompts.run(action, on: [item.id], mailboxId: item.message.mailboxId) { await model.perform($0, on: $1) }
	}

	/// What the selected rows have in common: the offers of the first, kept to what all may do.
	private var selectionOffer: [RowAction] {
		let rows = model.items.filter { selection.contains($0.id) }
		guard let first = rows.first else { return [] }
		let canManage = rows.allSatisfy { MailActions.canManage(mailboxId: $0.message.mailboxId, in: tree) }
		let offer = MailActions.offered(for: first.message, canManage: canManage)
		return Array((offer.leading + offer.trailing).filter { $0 != .snooze && $0 != .unsnooze }.prefix(4))
	}

	private func runOnSelection(_ action: RowAction) {
		guard !selection.isEmpty else { return }
		let shown = model.items.map(\.id).filter(selection.contains)
		// Rows further down than the list has shown are acted on too when the whole list is chosen.
		let ids = selectsWholeList ? shown + selection.subtracting(shown) : shown
		let mailboxId = model.items.first { selection.contains($0.id) }?.message.mailboxId
		prompts.run(action, on: ids, mailboxId: mailboxId) { await model.perform($0, on: $1) }
		if action != .move && action != .deletePermanently { endSelecting() }
	}

	private func endSelecting() {
		withAnimation { selection = []; selectsWholeList = false; isSelecting = false }
	}

	private func select(_ ids: [String], wholeList: Bool = false) {
		Haptics.play(.selection)
		selection = Set(ids)
		selectsWholeList = wholeList && !ids.isEmpty
	}

	/// Every row of this list the device holds, not only those scrolled to.
	private var wholeList: [String] {
		((try? session.store.list(model.scope, limit: 100_000)) ?? model.items).map(\.id)
	}

	private func toggle(_ id: String) {
		Haptics.play(.selection)
		selectsWholeList = false
		if selection.contains(id) { selection.remove(id) } else { selection.insert(id) }
	}

	private func open(_ item: ListItem) {
		if isSelecting { toggle(item.id); return }
		// A draft is opened to go on writing, not to be read.
		if item.message.status == "draft" { composer.intent = .serverDraft(id: item.id) } else { shell.open(.message(item.id)) }
	}

	init(scope: ListScope, session: AccountSession, showsCategories: Bool, category: Binding<SystemFolder>) {
		self.session = session
		self.showsCategories = showsCategories
		_category = category
		_model = State(initialValue: MessageListModel(scope: scope, session: session))
	}

	private var title: String {
		if let folderId = model.scope.folderId, let folder = (try? session.store.mailboxTree())?.folders.first(where: { $0.id == folderId }) { return folder.name }
		return words.name(of: showsCategories ? .inbox : model.scope.folder)
	}

	var body: some View {
		List {
			ForEach(model.items) { item in
				let offer = MailActions.offered(for: item.message, canManage: MailActions.canManage(mailboxId: item.message.mailboxId, in: tree))
				let row = MessageRowView(
					item: item, showsThread: model.conversations && item.message.status != "draft", isSelected: selection.contains(item.id), compact: compact,
					onSelect: isSelecting ? { toggle(item.id) } : nil,
					onStar: { run(item.message.starred ? .unstar : .star, on: item) })
				row
					.onTapGesture { open(item) }
					.accessibilityAddTraits(.isButton)
					.listRowInsets(EdgeInsets())
					.listRowBackground(row.background)
					.listRowSeparatorTint(Theme.border)
					.alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
					.swipeActions(edge: .leading, allowsFullSwipe: true) {
						ForEach(offer.leading, id: \.self) { action in
							RowActionButton(action: action) { run(action, on: item) }.tint(action.tint)
						}
					}
					.swipeActions(edge: .trailing, allowsFullSwipe: true) {
						ForEach(offer.trailing, id: \.self) { action in
							RowActionButton(action: action) { run(action, on: item) }.tint(action.tint)
						}
					}
					.contextMenu {
						ForEach(offer.menu, id: \.self) { action in
							RowActionButton(action: action) { run(action, on: item) }
						}
					}
			}
			footer
		}
		.listStyle(.plain)
		.scrollContentBackground(.hidden)
		.background(Theme.card)
		.actionPrompts(prompts, tree: tree, onDone: endSelecting) { await model.perform($0, on: $1) }
		.overlay {
			if model.hasLoaded && model.items.isEmpty { emptyState }
		}
		.safeAreaInset(edge: .top, spacing: 0) {
			VStack(spacing: 0) {
				bar
				if showsCategories { CategoryBar(selection: $category) }
				Divider().overlay(Theme.border)
			}
			.background(Theme.card)
		}
		.refreshable {
			Haptics.play(.impact)
			await model.refresh()
		}
		.onChange(of: conversations, initial: true) { _, value in model.conversations = value }
		.onChange(of: model.unreadOnly) { _, _ in Haptics.play(.selection) }
		.onChange(of: model.items) { _, items in
			// A row that left the list cannot stay ticked.
			let present = Set(items.map(\.id))
			if !selectsWholeList && !selection.isSubset(of: present) { selection.formIntersection(present) }
		}
		.onAppear { model.start() }
		.onDisappear { model.stop() }
		.task {
			for await tree in session.store.observeMailboxes() { self.tree = tree }
		}
	}

	/// The line under the header: the list's name and its state, or, while selecting, what is
	/// chosen and what can be done with it.
	private var bar: some View {
		HStack(spacing: 4) {
			if isSelecting {
				Button(action: endSelecting) {
					Image(systemName: "xmark").font(.system(size: 17)).frame(width: 44, height: 44)
				}
				.foregroundStyle(Theme.foreground)
				.accessibilityLabel(Text("End selecting"))
				.accessibilityIdentifier("select.end")
				Menu {
					Button("All shown (\(model.items.count))") { select(model.items.map(\.id)) }
					Button("All in this list (\(wholeCount))") { select(wholeList, wholeList: true) }
					Button("None") { select([]) }
				} label: {
					HStack(spacing: 4) {
						Text("\(selection.count) selected").font(.system(size: 14, weight: .medium))
						Image(systemName: "chevron.down").font(.system(size: 11, weight: .semibold))
					}
					.foregroundStyle(Theme.foreground)
					.frame(height: 44)
				}
				.accessibilityIdentifier("select.menu")
				Spacer()
				ForEach(selectionOffer, id: \.self) { action in
					Button { runOnSelection(action) } label: {
						Image(systemName: action.symbol).font(.system(size: 18)).frame(width: 44, height: 44)
					}
					.accessibilityLabel(Text(action.title))
					.foregroundStyle(action.isDestructive ? Color.red : Theme.foreground)
				}
			} else {
				Text(title).font(.system(size: 14, weight: .medium)).foregroundStyle(Theme.secondaryText).lineLimit(1)
					.accessibilityAddTraits(.isHeader)
					.accessibilityIdentifier("list.title")
					.padding(.leading, 10)
					.layoutPriority(1)
				Spacer()
				SyncStatusLabel(status: model.status)
				Button {
					Haptics.play(.selection)
					wholeCount = wholeList.count
					withAnimation { isSelecting = true }
				} label: {
					Image(systemName: "checkmark.circle").font(.system(size: 18)).frame(width: 40, height: 44)
				}
				.foregroundStyle(Theme.foreground)
				.disabled(model.items.isEmpty)
				.accessibilityLabel(Text("Select"))
				.accessibilityIdentifier("select.mode")
				Menu {
					Picker("Show", selection: $model.unreadOnly) {
						Text("All").tag(false)
						Text("Unread").tag(true)
					}
					Toggle("Group conversations", isOn: $conversations)
				} label: {
					Image(systemName: "line.3.horizontal.decrease")
						.font(.system(size: 18))
						.foregroundStyle(model.unreadOnly ? Theme.primary : Theme.foreground)
						.frame(width: 40, height: 44)
				}
				.accessibilityLabel(Text("Filter"))
			}
		}
		.padding(.horizontal, 6)
		.frame(height: 48)
	}

	@ViewBuilder private var footer: some View {
		if !model.items.isEmpty {
			Group {
				switch model.olderState {
				case .idle, .loading:
					HStack { Spacer(); ProgressView(); Spacer() }
						.task(id: model.items.count) { await model.loadOlder() }
				case .needsNetwork:
					Label("Older mail loads when you are online again.", systemImage: "wifi.slash")
						.font(.footnote).foregroundStyle(.secondary)
						.frame(maxWidth: .infinity)
				case .end:
					EmptyView()
				}
			}
			.listRowSeparator(.hidden)
		}
	}

	@ViewBuilder private var emptyState: some View {
		if case .syncing(firstRun: true) = model.status {
			ContentUnavailableView { Label("Fetching your mail", systemImage: "arrow.down.circle") } description: { Text("The first sync brings the last days onto this device.") }
		} else if model.unreadOnly {
			ContentUnavailableView("Nothing unread", systemImage: "checkmark.circle")
		} else {
			ContentUnavailableView("No mail here", systemImage: Presentation.symbol(of: model.scope.folder))
		}
	}
}

/// The inbox and its categories as a row of chips.
struct CategoryBar: View {
	@Binding var selection: SystemFolder
	private let words = Presentation.current

	var body: some View {
		ScrollViewReader { proxy in
		ScrollView(.horizontal, showsIndicators: false) {
			HStack(spacing: 8) {
				ForEach(SystemFolder.categories, id: \.self) { folder in
					let selected = folder == selection
					Button {
						guard !selected else { return }
						Haptics.play(.selection)
						selection = folder
					} label: {
						Text(words.categoryChip(folder))
							.font(.system(size: 13, weight: selected ? .semibold : .regular))
							.padding(.horizontal, 10)
							.frame(height: 36)
							.background(selected ? Theme.selected : Theme.chip, in: RoundedRectangle(cornerRadius: 8))
							.foregroundStyle(selected ? Theme.onSelected : Theme.foreground)
					}
					.buttonStyle(.plain)
					.accessibilityAddTraits(selected ? .isSelected : [])
					.id(folder)
				}
			}
			.padding(.horizontal, 8)
			.padding(.bottom, 10)
		}
		// A chip chosen at the edge of the screen moves fully into view.
		.onChange(of: selection, initial: true) { _, folder in
			withAnimation { proxy.scrollTo(folder, anchor: .center) }
		}
		}
	}
}

struct SyncStatusLabel: View {
	let status: SyncStatus

	private var isProblem: Bool {
		switch status {
		case .offline, .accessDenied, .signedOut, .failed: true
		case .idle, .syncing: false
		}
	}

	var body: some View {
		// The wording depends on the clock, so it is refreshed while it is on screen.
		TimelineView(.periodic(from: .now, by: 30)) { context in
			Text(Presentation.current.syncStatus(status, now: context.date))
				.font(.caption)
				.foregroundStyle(isProblem ? Color.orange : Theme.secondaryText)
				.lineLimit(1)
		}
	}
}
