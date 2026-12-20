import SwiftUI
import MailflareKit

/// The signed-in app as the web lays it out on a phone: a list of mail, a message on top of
/// it, and the folders in a sidebar that slides in over both.
struct MainView: View {
	let session: AccountSession
	@State private var shell: Shell
	@Environment(\.scenePhase) private var scenePhase
	@Environment(AppModel.self) private var model
	@State private var composer = ComposeCoordinator()
	@State private var assistant = AssistantCoordinator()

	init(session: AccountSession) {
		self.session = session
		// Open where the user left, on the inbox the first time.
		let saved = (try? session.store.setting(SettingKey.lastScope)).flatMap { $0 }.flatMap { try? JSONDecoder().decode(ListScope.self, from: Data($0.utf8)) }
		_shell = State(initialValue: Shell(scope: saved ?? ListScope(folder: .inbox)))
	}

	var body: some View {
		NavigationStack(path: $shell.path) {
			MessageListView(scope: shell.scope, session: session)
				.id(shell.scope)
				.navigationDestination(for: Route.self) { route in
					switch route {
					case .list(let scope): MessageListView(scope: scope, session: session)
					case .message(let id): MessageView(messageId: id, session: session)
					case .web(let area): WebAreaView(area: area, session: session)
					case .appSettings: AppSettingsView(session: session)
					case .outbox: OutboxView(session: session)
					}
				}
		}
		.overlay { sidebar }
		.environment(composer)
		.environment(assistant)
		.environment(shell)
		.tint(Theme.primary)
		.sheet(item: $composer.intent) { intent in
			ComposeView(intent: intent, session: session)
		}
		.sheet(item: $assistant.request) { request in
			AssistantView(request: request, session: session)
				.environment(composer)
				.environment(shell)
				.tint(Theme.primary)
		}
		// An action the server refused is back as it was; say so, or it looks like it never happened.
		.task {
			for await failure in await session.engine.actionFailures() {
				model.notice = String(localized: "The server did not accept the last change (\(failure.reason)). The mail is back as it was.")
				Haptics.play(.error)
			}
		}
		// A tapped notification opens its message on top of wherever the user was.
		.onChange(of: model.messageToOpen, initial: true) { _, id in
			guard let id else { return }
			model.messageToOpen = nil
			composer.intent = nil
			if shell.path.last != .message(id) { shell.open(.message(id)) }
		}
		.task { await model.askForNotifications() }
		.onChange(of: scenePhase, initial: true) { _, phase in ScenePresence.isActive = phase == .active }
		.onChange(of: scenePhase) { _, phase in
			if phase == .active { Task { await session.engine.syncNow() } }
			if phase == .background { BackgroundRefresh.schedule() }
		}
		// While the app is on screen, the server says when something changed; nobody has to pull.
		.task(id: scenePhase == .active) {
			guard scenePhase == .active else { return }
			let engine = session.engine
			await RealtimeListener(access: session.api.access, sessionToken: session.account.sessionToken).run {
				await engine.syncNow()
			}
		}
	}

	/// The sidebar over a dimmed app, closed by tapping beside it or dragging it away.
	private var sidebar: some View {
		GeometryReader { proxy in
			let width = min(proxy.size.width * 0.85, 360)
			ZStack(alignment: .leading) {
				if shell.showsSidebar {
					Color.black.opacity(0.4)
						.ignoresSafeArea()
						.onTapGesture { shell.showsSidebar = false }
						.accessibilityLabel(Text("Close menu"))
						.accessibilityAddTraits(.isButton)
						.transition(.opacity)
					SidebarView(session: session)
						.frame(width: width)
						.background(Theme.background.ignoresSafeArea())
						.clipShape(UnevenRoundedRectangle(bottomTrailingRadius: 24, topTrailingRadius: 24).inset(by: 0))
						.ignoresSafeArea(edges: .bottom)
						.gesture(DragGesture(minimumDistance: 20).onEnded { drag in
							if drag.translation.width < -60 { shell.showsSidebar = false }
						})
						.transition(.move(edge: .leading))
				}
			}
			.animation(.easeOut(duration: 0.22), value: shell.showsSidebar)
		}
	}
}
