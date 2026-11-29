import SwiftUI
import UserNotifications
import MailflareKit

/// What is set on this device: how much mail it keeps, how it feels, how it reaches the
/// installation and which accounts are signed in. Mailflare's own settings open as the web page.
struct AppSettingsView: View {
	let session: AccountSession
	@Environment(AppModel.self) private var model
	@Environment(\.dismiss) private var dismiss
	@AppStorage(Haptics.settingKey) private var haptics = true
	@AppStorage("list.conversations") private var conversations = true
	@AppStorage("list.compact") private var compact = false
	@State private var days = 30
	@State private var autoAttachments = true
	@State private var wifiOnly = true
	@State private var isReplacingKey = false
	@State private var accountToSignOut: AccountCredentials?
	@State private var devices: [SignedInDevice]?
	@State private var devicesError: String?
	@State private var deviceToEnd: SignedInDevice?
	@State private var notifications: UNAuthorizationStatus?

	private static let dayChoices = [7, 14, 30, 60, 90]

	private var notificationState: String {
		switch notifications {
		case .authorized, .provisional, .ephemeral: String(localized: "Allowed")
		case .denied: String(localized: "Switched off")
		case .notDetermined: String(localized: "Not asked yet")
		case nil: ""
		@unknown default: ""
		}
	}

	var body: some View {
		VStack(spacing: 0) {
			ScreenHeader(title: "Settings") { dismiss() }
			ScrollView {
				VStack(alignment: .leading, spacing: Metrics.space6) {
					offline
					reading
					notificationSettings
					access
					accounts
					signedInDevices
					more
				}
				.font(Typo.body)
				.foregroundStyle(Theme.foreground)
				.padding(.top, Metrics.space4)
				.padding(.bottom, Metrics.space6)
			}
		}
		.background(Theme.card)
		.toolbar(.hidden, for: .navigationBar)
		.onAppear(perform: load)
		.task { await loadDevices() }
		.confirmationDialog("Sign this device out?", isPresented: Binding(get: { deviceToEnd != nil }, set: { if !$0 { deviceToEnd = nil } }), titleVisibility: .visible, presenting: deviceToEnd) { device in
			Button("Sign out \(device.name)", role: .destructive) {
				Task {
					try? await session.api.endDevice(id: device.id)
					await loadDevices()
				}
			}
		} message: { _ in
			Text("The device is signed out at once. The mail already on it is removed the next time it reaches the server.")
		}
		.onChange(of: days) { _, value in save(SettingKey.offlineDays, String(value)) }
		.onChange(of: autoAttachments) { _, value in save(SettingKey.autoAttachments, value ? "1" : "0") }
		.onChange(of: wifiOnly) { _, value in save(SettingKey.attachmentsWiFiOnly, value ? "1" : "0") }
		.sheet(isPresented: $isReplacingKey) {
			VStack(spacing: 0) {
				SheetHeader(title: "Access key", closeLabel: "Cancel") { model.errorMessage = nil; isReplacingKey = false }
				AccessKeyView(isReplacing: true) { isReplacingKey = false }
			}
			.background(Theme.card)
			.tint(Theme.primary)
		}
		.confirmationDialog("Sign out?", isPresented: Binding(get: { accountToSignOut != nil }, set: { if !$0 { accountToSignOut = nil } }), titleVisibility: .visible, presenting: accountToSignOut) { account in
			Button("Sign out and remove mail", role: .destructive) { Task { await model.signOut(userId: account.userId) } }
		} message: { account in
			Text("The mail of \(account.email) is removed from this device. It stays on the server.")
		}
	}

	// MARK: The groups

	private var offline: some View {
		SettingsSection(title: "Offline", footer: "Mail from this period is on the device with its content. Older mail and larger attachments load when you open them.") {
			SettingsChoice(title: "Keep mail offline", current: Text("\(days) days"), selection: $days) {
				ForEach(Self.dayChoices, id: \.self) { Text("\($0) days").tag($0) }
			}
			Toggle("Fetch attachments up to 5 MB", isOn: $autoAttachments)
			Toggle("Only on Wi-Fi", isOn: $wifiOnly).disabled(!autoAttachments)
		}
	}

	private var reading: some View {
		SettingsSection(title: "Reading") {
			SettingsChoice(title: "List density", current: compact ? Text("Compact") : Text("Comfortable"), selection: $compact) {
				Text("Comfortable").tag(false)
				Text("Compact").tag(true)
			}
			Toggle("Group conversations", isOn: $conversations)
			Toggle("Haptic feedback", isOn: $haptics)
		}
	}

	private var notificationSettings: some View {
		SettingsSection(title: "Notifications", footer: "A notification shows sender, subject and the first lines. Archive, mark as read and delete work from the notification itself.") {
			SettingsValue(title: "New mail", value: notificationState)
			if notifications == .notDetermined {
				Button("Allow notifications") {
					Task {
						await Notifications.requestPermissionAndRegister()
						notifications = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
					}
				}
				.buttonStyle(.pill(prominent: false))
			} else if let settings = URL(string: UIApplication.openNotificationSettingsURLString) {
				Link("Open the notification settings of iOS", destination: settings)
					.buttonStyle(.pill(prominent: false))
			}
		}
		.task { notifications = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus }
	}

	private var access: some View {
		SettingsSection(title: "Access", footer: "If a key was revoked in Cloudflare, enter this device's new one here. Accounts and mail stay.") {
			SettingsValue(title: "Server", value: session.api.access.baseURL.host() ?? "")
			SettingsValue(title: "Access key", value: session.api.access.accessClientId)
			Button("Replace access key") { isReplacingKey = true }
				.buttonStyle(.pill(prominent: false))
		}
	}

	private var accounts: some View {
		SettingsSection(title: "Accounts") {
			ForEach(model.accounts) { account in
				SettingsEntry {
					Text(account.name.isEmpty ? account.email : account.name)
				} detail: {
					Text(account.email)
				} action: {
					SignOutButton { accountToSignOut = account }
				}
			}
			Button { model.beginAddingAccount() } label: {
				HStack(spacing: Metrics.space1) {
					Image(systemName: "plus").accessibilityHidden(true)
					Text("Add account")
				}
			}
			.buttonStyle(.pill(prominent: false))
		}
	}

	private var signedInDevices: some View {
		SettingsSection(title: "Signed-in devices", footer: "Sign a lost phone out here. Revoking its access key in Cloudflare cuts it off as well.") {
			if let devices {
				ForEach(devices) { device in
					SettingsEntry {
						// Two texts, not one chosen by a condition: only a literal is looked up in the user's language.
						if device.current { Text("\(device.name) (this device)") } else { Text(device.name) }
					} detail: {
						Text("Signed in \(device.signedInAt.formatted(date: .abbreviated, time: .omitted))")
					} action: {
						if !device.current {
							SignOutButton { deviceToEnd = device }
						}
					}
				}
			} else if let devicesError {
				HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
					Image(systemName: "wifi.slash").accessibilityHidden(true)
					Text(devicesError)
				}
				.font(Typo.footnote)
				.foregroundStyle(Theme.secondaryText)
				.padding(.vertical, Metrics.space3)
			} else {
				ProgressView()
			}
		}
	}

	@ViewBuilder private var more: some View {
		SettingsSection(footer: "Signature, rules, security and everything else that belongs to your account opens as the web page for now.") {
			NavigationLink(value: Route.web(.settings)) {
				HStack(spacing: Metrics.space2) {
					// The mark in a column as wide as the sidebar's, so the name starts where the names there do.
					Image(systemName: "slider.horizontal.3").font(.system(size: Metrics.icon)).foregroundStyle(Theme.primary).frame(width: Metrics.space6).accessibilityHidden(true)
					Text("Mailflare settings")
					Spacer(minLength: 0)
					Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.secondaryText).accessibilityHidden(true)
				}
				.frame(minHeight: Metrics.row)
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
		}
		SettingsSection {
			SettingsValue(title: "Version", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
		}
	}

	private func loadDevices() async {
		do {
			devices = try await session.api.devices()
			devicesError = nil
		} catch let error as APIError {
			devicesError = error.userMessage
		} catch {
			devicesError = String(localized: "That did not work. Try again.")
		}
	}

	private func load() {
		let settings = model.syncSettings(for: session.store)
		days = Self.dayChoices.contains(settings.days) ? settings.days : 30
		autoAttachments = settings.autoAttachmentBytes > 0
		wifiOnly = settings.attachmentsOnWiFiOnly
	}

	/// Stores the setting and rebuilds the sync, which reads its settings when it is created.
	private func save(_ key: String, _ value: String) {
		guard (try? session.store.setting(key)) != value else { return }
		try? session.store.setSetting(key, value)
		model.reloadSession()
	}
}

/// A group of settings: its name, its lines between hairlines that run from margin to margin,
/// and what explains them. Every line starts and ends on the margin, as on all other screens.
private struct SettingsSection<Content: View>: View {
	var title: LocalizedStringKey?
	var footer: LocalizedStringKey?
	@ViewBuilder var content: Content

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			if let title {
				Text(title)
					.font(Typo.subheadStrong)
					.foregroundStyle(Theme.secondaryText)
					.padding(.bottom, Metrics.space2)
					.accessibilityAddTraits(.isHeader)
			}
			Hairline()
			Group(subviews: content) { lines in
				ForEach(lines) { line in
					line.frame(maxWidth: .infinity, minHeight: Metrics.row, alignment: .leading)
					Hairline()
				}
			}
			if let footer {
				Text(footer)
					.font(Typo.footnote)
					.foregroundStyle(Theme.secondaryText)
					.fixedSize(horizontal: false, vertical: true)
					.padding(.top, Metrics.space2)
			}
		}
		.padding(.horizontal, Metrics.margin)
	}
}

/// A line that says how something is: its name on the one margin, the state on the other.
private struct SettingsValue: View {
	let title: LocalizedStringKey
	let value: String

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: Metrics.space3) {
			Text(title).lineLimit(1).layoutPriority(1)
			Spacer(minLength: 0)
			Text(value).foregroundStyle(Theme.secondaryText).lineLimit(1).truncationMode(.middle)
		}
		.accessibilityElement(children: .combine)
	}
}

/// A line with a choice among a few. The whole line opens the system's menu, as a line of a
/// form does; the menu itself and its tick are the system's.
private struct SettingsChoice<Value: Hashable, Options: View>: View {
	let title: LocalizedStringKey
	/// What is chosen now, in words.
	let current: Text
	@Binding var selection: Value
	@ViewBuilder var options: Options

	var body: some View {
		Menu {
			Picker(title, selection: $selection) { options }
		} label: {
			HStack(alignment: .firstTextBaseline, spacing: Metrics.space3) {
				Text(title).foregroundStyle(Theme.foreground).lineLimit(1).layoutPriority(1)
				Spacer(minLength: 0)
				HStack(alignment: .firstTextBaseline, spacing: Metrics.space1) {
					current.lineLimit(1)
					Image(systemName: "chevron.up.chevron.down").font(.system(size: 12, weight: .medium)).accessibilityHidden(true)
				}
				.foregroundStyle(Theme.primary)
			}
			.font(Typo.body)
			.frame(maxWidth: .infinity, minHeight: Metrics.row)
			.contentShape(Rectangle())
		}
	}
}

/// The words that end a session, in the colour of what cannot be undone, ending on the margin.
private struct SignOutButton: View {
	let action: () -> Void

	var body: some View {
		Button(role: .destructive, action: action) { Text("Sign out").foregroundStyle(Theme.danger) }
			.buttonStyle(.pill(prominent: false))
	}
}

/// A line of two: who or what it is, a second line about it, and what can be done with it at the other margin.
private struct SettingsEntry<Name: View, Detail: View, Action: View>: View {
	@ViewBuilder var name: Name
	@ViewBuilder var detail: Detail
	@ViewBuilder var action: Action

	var body: some View {
		HStack(spacing: Metrics.space3) {
			VStack(alignment: .leading, spacing: Metrics.space1) {
				name.lineLimit(1)
				detail.font(Typo.subhead).foregroundStyle(Theme.secondaryText).lineLimit(1)
			}
			Spacer(minLength: 0)
			action.fixedSize()
		}
		.padding(.vertical, Metrics.space2)
	}
}
