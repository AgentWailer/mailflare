import Foundation
import Observation
import Synchronization
import MailflareKit

/// What the app needs from outside, so tests can supply their own.
struct AppDependencies {
	var credentials: any CredentialStore
	var storeDirectory: URL
	var transport: any HTTPTransport
	var defaults: UserDefaults
	var deviceName: String
	/// Removes what the in-app web pages stored for an account: their cookies above all.
	var removeWebData: @Sendable (String) async -> Void = { _ in }
	/// Which of Apple's two push services this build is known to: a development build to the sandbox.
	var pushEnvironment = "sandbox"
	/// Asks for permission to notify and, when given, for the address Apple reaches this app at.
	var requestNotifications: @MainActor () async -> Void = {}
	/// Sets the number at the app's icon.
	var setBadge: @Sendable (Int) -> Void = { _ in }
	/// Makes the background transfer of an account's large files. Nil leaves such messages waiting.
	var makeTransfer: (String) -> BackgroundPartTransfer? = { _ in nil }
}

/// One signed-in account in use: its server client, its mail on the device and its sync.
final class AccountSession {
	let account: AccountCredentials
	let api: APIClient
	let store: MailStore
	let engine: SyncEngine
	/// Moves the large files of the account's queued messages up; nil when there is no background transfer.
	let uploads: LargeUploadCoordinator?

	init(account: AccountCredentials, api: APIClient, store: MailStore, engine: SyncEngine, uploads: LargeUploadCoordinator? = nil) {
		self.account = account
		self.api = api
		self.store = store
		self.engine = engine
		self.uploads = uploads
	}
}

enum SettingKey {
	static let offlineDays = "offline.days"
	static let autoAttachments = "attachments.auto"
	static let attachmentsWiFiOnly = "attachments.wifiOnly"
	static let lastScope = "list.lastScope"
	/// The address book the composer suggests from, as last fetched.
	static let recipientBook = "recipients.book"
	/// The account's own setting for pictures from the internet, as last fetched from the server.
	static let externalContent = "externalContent"
}

@Observable
final class AppModel {
	enum Phase: Equatable { case loading, needsServer, needsAccessKey, needsSignIn, ready }

	private(set) var phase: Phase = .loading
	private(set) var accounts: [AccountCredentials] = []
	private(set) var session: AccountSession?
	private(set) var access: ServerAccess?
	/// Why the last step failed, in the user's words.
	var errorMessage: String?
	/// Something the user should know that is not the answer to what they just did.
	var notice: String?
	private(set) var isWorking = false
	/// True while a sign-in waits for the code of the second factor.
	var needsSecondFactor: Bool { challengeToken != nil }
	/// True when the sign-in form was opened to add a further account.
	private(set) var isAddingAccount = false
	/// A message a notification asked to open; the main view takes it and clears it.
	var messageToOpen: String?
	/// The address Apple reaches this app at, and the accounts the server already knows it for.
	private var pushToken: String?
	private var pushRegistrations = Set<String>()

	private let dependencies: AppDependencies
	private var pendingServer: URL?
	private var challengeToken: String?
	private var statusTask: Task<Void, Never>?
	/// Accounts currently being signed out / removed: notifications or switches must not reopen them.
	private var removingAccounts = Set<String>()
	/// Serializes account-switch handoffs so an older activation cannot resume uploads after a newer switch.
	private var activationTask: Task<Void, Never>?
	/// Each account's background transfer, made at most once in a process: a second session with
	/// the same identifier is not allowed. Kept after a sign-out for the same reason.
	private var transfers: [String: AccountUploads] = [:]
	/// What iOS gave to be called once the events of an account's background uploads are handled,
	/// with the wake it belongs to: a wake gives back only its own handler.
	private var uploadsWakeHandlers: [String: (wake: UUID, handler: @Sendable () -> Void)] = [:]
	private static let activeUserKey = "activeUserId"

	init(dependencies: AppDependencies) {
		self.dependencies = dependencies
	}

	var activeUserIdForTesting: String? { dependencies.defaults.string(forKey: Self.activeUserKey) }
	var serverAddress: URL? { access?.baseURL ?? pendingServer }

	// MARK: Start

	/// `syncing` false is for a launch by a background wake of the uploads: the account's mail
	/// is opened and its uploads resumed, but nothing is pulled; the wake only sends. Once started,
	/// a later call (the app's view after a cold wake) does not open the account again, which would
	/// stop its engine in the middle of a send: with `syncing` it only syncs.
	func start(syncing: Bool = true) async {
		guard phase == .loading else {
			if syncing, let session { await session.engine.syncNow() }
			return
		}
		do {
			access = try dependencies.credentials.loadAccess()
			accounts = try dependencies.credentials.accounts()
		} catch {
			errorMessage = String(localized: "The saved sign-in could not be read. Set the app up again.")
		}
		guard access != nil else { phase = .needsServer; return }
		let preferred = dependencies.defaults.string(forKey: Self.activeUserKey)
		guard let account = accounts.first(where: { $0.userId == preferred }) ?? accounts.first else { phase = .needsSignIn; return }
		activate(account, syncing: syncing)
	}

	// MARK: Setup

	@discardableResult
	func submitServer(_ text: String) -> Bool {
		guard let url = normalizeServerAddress(text) else {
			errorMessage = String(localized: "That is not a server address. Enter it like mail.example.com.")
			return false
		}
		errorMessage = nil
		pendingServer = url
		phase = .needsAccessKey
		return true
	}

	func backToServer() {
		errorMessage = nil
		phase = .needsServer
	}

	func submitAccessKey(_ key: AccessKey) async {
		guard let server = pendingServer ?? access?.baseURL else { phase = .needsServer; return }
		let candidate = ServerAccess(baseURL: server, accessClientId: key.clientId, accessClientSecret: key.clientSecret)
		await work {
			try await self.client(candidate, token: nil).checkAccess()
			try self.dependencies.credentials.saveAccess(candidate)
			self.access = candidate
			self.phase = .needsSignIn
		}
	}

	/// Swaps the device's key, for example after the old one was revoked. Accounts and mail stay.
	func replaceAccessKey(_ key: AccessKey) async {
		guard let current = access else { return }
		let candidate = ServerAccess(baseURL: current.baseURL, accessClientId: key.clientId, accessClientSecret: key.clientSecret)
		await work {
			try await self.client(candidate, token: nil).checkAccess()
			try self.dependencies.credentials.saveAccess(candidate)
			self.access = candidate
			// The Access cookie the web pages hold belongs to the old key.
			for account in self.accounts { await self.dependencies.removeWebData(account.userId) }
			if let account = self.session?.account { self.activate(account) }
		}
	}

	// MARK: Sign-in

	func signIn(email: String, password: String) async {
		guard let access else { phase = .needsServer; return }
		await work {
			let result = try await self.client(access, token: nil).signIn(
				email: email.trimmingCharacters(in: .whitespacesAndNewlines), password: password, deviceName: self.dependencies.deviceName)
			switch result {
			case .signedIn(let account): try self.finishSignIn(account)
			case .secondFactor(let challenge): self.challengeToken = challenge
			}
		}
	}

	func submitSecondFactor(code: String) async {
		guard let access, let challengeToken else { return }
		await work {
			let account = try await self.client(access, token: nil).verifySecondFactor(
				challengeToken: challengeToken, code: code.trimmingCharacters(in: .whitespacesAndNewlines), deviceName: self.dependencies.deviceName)
			try self.finishSignIn(account)
		}
	}

	func cancelSecondFactor() {
		challengeToken = nil
		errorMessage = nil
	}

	private func finishSignIn(_ account: AccountCredentials) throws {
		try dependencies.credentials.save(account)
		accounts = try dependencies.credentials.accounts()
		challengeToken = nil
		isAddingAccount = false
		activate(account)
		Task { await registerPush() }
	}

	// MARK: Notifications

	/// iOS reports the app's address at every start; the server is told once per account and address.
	func pushTokenReceived(_ token: String) async {
		pushToken = token
		await registerPush()
	}

	private func registerPush() async {
		guard let token = pushToken, let access else { return }
		for account in accounts {
			let key = "\(account.userId) \(account.sessionToken) \(token)"
			guard !pushRegistrations.contains(key) else { continue }
			// A failure is left for the next start; notifications are a courtesy, not a duty.
			if (try? await client(access, token: account.sessionToken).registerPush(token: token, environment: dependencies.pushEnvironment)) != nil {
				pushRegistrations.insert(key)
			}
		}
	}

	/// Called once the user is in their mail: the question fits there, not before the sign-in.
	func askForNotifications() async {
		await dependencies.requestNotifications()
	}

	/// A notification was tapped: show its message, in the account it belongs to.
	func openFromNotification(userId: String, messageId: String) async {
		if phase == .loading { await start() }
		guard !removingAccounts.contains(userId), let account = accounts.first(where: { $0.userId == userId }) else { return }
		if session?.account.userId != userId { activate(account) }
		messageToOpen = messageId
	}

	/// An action chosen on a notification, without opening the app on that message. Works for
	/// an account that is not the one on screen, without switching to it.
	func performFromNotification(_ action: MailAction, userId: String, messageId: String) async {
		if phase == .loading { await start() }
		guard !removingAccounts.contains(userId), let access, let account = accounts.first(where: { $0.userId == userId }) else { return }
		if let session, session.account.userId == userId {
			await Self.perform(action, messageId: messageId, store: session.store, engine: session.engine)
			updateBadge()
			return
		}
		guard let store = try? MailStore.open(userId: userId, directory: dependencies.storeDirectory) else { return }
		let engine = SyncEngine(api: client(access, token: account.sessionToken), store: store, settings: syncSettings(for: store))
		await Self.perform(action, messageId: messageId, store: store, engine: engine)
		try? store.close()
	}

	private static func perform(_ action: MailAction, messageId: String, store: MailStore, engine: SyncEngine) async {
		// The notification can be ahead of the device: fetch the message before acting on it.
		if (try? store.message(id: messageId)) == nil { await engine.syncNow() }
		await engine.perform(action, messageIds: [messageId])
		await engine.syncNow()
	}

	/// The number at the icon: unread mail in the inbox of the account on screen.
	func updateBadge() {
		guard let store = session?.store, let count = try? store.unreadInboxCount() else { return }
		dependencies.setBadge(count)
	}

	// MARK: Accounts

	func beginAddingAccount() {
		errorMessage = nil
		challengeToken = nil
		isAddingAccount = true
		phase = .needsSignIn
	}

	func cancelAddingAccount() {
		guard isAddingAccount, session != nil else { return }
		isAddingAccount = false
		errorMessage = nil
		challengeToken = nil
		phase = .ready
	}

	func switchAccount(userId: String) async {
		guard !removingAccounts.contains(userId), userId != session?.account.userId, let account = accounts.first(where: { $0.userId == userId }) else { return }
		activate(account)
	}

	/// Ends the session on the server when it can be reached, and removes the account and its mail from this device either way.
	func signOut(userId: String) async {
		guard let account = accounts.first(where: { $0.userId == userId }), let access else { return }
		try? await client(access, token: account.sessionToken).signOut()
		await remove(account)
		await dependencies.removeWebData(account.userId)
	}

	/// The server no longer accepts this account's session: its mail must not stay on the device.
	func handleSignedOut(userId: String) async {
		guard let account = accounts.first(where: { $0.userId == userId }) else { return }
		await remove(account)
		await dependencies.removeWebData(account.userId)
		notice = String(localized: "\(account.email) was signed out on the server. Its mail was removed from this device.")
	}

	private func remove(_ account: AccountCredentials) async {
		guard removingAccounts.insert(account.userId).inserted else { return }
		defer { removingAccounts.remove(account.userId) }
		// Mark the account gone before awaiting so a notification or switch during stop cannot reopen it.
		accounts.removeAll { $0.userId == account.userId }
		let active = session?.account.userId == account.userId ? session : nil
		if let active {
			statusTask?.cancel()
			if session === active { session = nil }
			// Its sync stops first: a run still under way could start parts again after they are cancelled.
			await active.engine.stop()
			await activationTask?.value
		}
		// Its parts stop before their files go; the parts directory goes with the account's folder.
		if let uploads = transfers[account.userId] {
			await uploads.coordinator?.cancelAll()
			uploads.retire()
		}
		let wasActive = active != nil
		if let active {
			try? active.store.close()
		}
		try? dependencies.credentials.removeAccount(userId: account.userId)
		try? MailStore.destroy(userId: account.userId, directory: dependencies.storeDirectory)
		accounts = ((try? dependencies.credentials.accounts()) ?? accounts).filter { !removingAccounts.contains($0.userId) }
		guard wasActive else { return }
		if let next = accounts.first {
			activate(next)
		} else {
			dependencies.defaults.removeObject(forKey: Self.activeUserKey)
			phase = .needsSignIn
		}
	}

	/// A sync started by iOS while the app is not on screen.
	func backgroundSync() async {
		if phase == .loading { await start() }
		await session?.engine.syncNow()
		updateBadge()
	}

	/// iOS woke the app for an account's background uploads and gave `completion` to call once
	/// they are handled. The handler is kept until the transfer has delivered every event of the
	/// wake; then this runs again without one: the account's events are handled, what is ready is
	/// sent (nothing is pulled: the time of a background wake is short), and only then is the
	/// handler called, since iOS may suspend the app right after it.
	func backgroundUploadsWoke(accountId: String, completion: (@Sendable () -> Void)? = nil) async {
		// A launch for the wake opens the mail without syncing it.
		if phase == .loading { await start(syncing: false) }
		// Making the transfer is what has the system deliver the wake's events to it.
		guard !removingAccounts.contains(accountId), let uploads = transfer(for: accountId) else {
			completion?()
			return
		}
		if let completion {
			// A wake whose handler is still kept is over: iOS gets every handler back once.
			let wake = UUID()
			uploadsWakeHandlers.updateValue((wake, completion), forKey: accountId)?.handler()
			uploads.transfer.backgroundEventsFinished = { [weak self] in
				Task { @MainActor in await self?.finishUploadsWake(accountId: accountId, wake: wake) }
			}
			return
		}
		await finishUploadsWake(accountId: accountId, wake: nil)
	}

	/// The account's events are handled: what is ready is sent, then the wake's own handler is
	/// called, never one a later wake left.
	private func finishUploadsWake(accountId: String, wake: UUID?) async {
		if let session, session.account.userId == accountId {
			await session.engine.sendAfterUploadEvents()
			updateBadge()
		}
		guard let kept = uploadsWakeHandlers[accountId], wake == nil || kept.wake == wake else { return }
		uploadsWakeHandlers[accountId] = nil
		kept.handler()
	}

	// MARK: Session

	private func client(_ access: ServerAccess, token: String?) -> APIClient {
		APIClient(access: access, sessionToken: token, transport: dependencies.transport)
	}

	func syncSettings(for store: MailStore) -> SyncSettings {
		var settings = SyncSettings()
		if let days = (try? store.setting(SettingKey.offlineDays)).flatMap({ $0 }).flatMap(Int.init), (7...90).contains(days) { settings.days = days }
		if (try? store.setting(SettingKey.autoAttachments)) == "0" { settings.autoAttachmentBytes = 0 }
		if (try? store.setting(SettingKey.attachmentsWiFiOnly)) == "0" { settings.attachmentsOnWiFiOnly = false }
		return settings
	}

	/// Rebuilds the sync after a setting it depends on has changed.
	func reloadSession() {
		if let account = session?.account { activate(account) }
	}

	private func activate(_ account: AccountCredentials, syncing: Bool = true) {
		guard let access else { phase = .needsServer; return }
		guard !removingAccounts.contains(account.userId) else { return }
		statusTask?.cancel()
		do {
			let previous = session
			let switchedAway = previous.map { $0.account.userId != account.userId } ?? false
			let store = try session?.account.userId == account.userId ? session!.store : MailStore.open(userId: account.userId, directory: dependencies.storeDirectory)
			let api = client(access, token: account.sessionToken)
			let cache = store.directory.map { AttachmentCache(directory: $0.appending(path: "attachments", directoryHint: .isDirectory)) }
			let (uploads, replaced) = uploadCoordinator(account: account, access: access, api: api, store: store)
			let engine = SyncEngine(
				api: api, store: store, settings: syncSettings(for: store), attachments: cache, uploads: uploads, isOnWiFi: { Connectivity.shared.isOnWiFi })
			let session = AccountSession(account: account, api: api, store: store, engine: engine, uploads: uploads)
			self.session = session
			dependencies.defaults.set(account.userId, forKey: Self.activeUserKey)
			errorMessage = nil
			phase = .ready
			statusTask = Task { [weak self] in
				for await status in await engine.statusUpdates() {
					if status == .signedOut { await self?.handleSignedOut(userId: account.userId) }
					if case .idle = status { self?.updateBadge() }
				}
			}
			let prior = activationTask
			activationTask = Task {
				// The previous engine stops first, so none of its runs starts parts again after they are cancelled.
				await previous?.engine.stop()
				await prior?.value
				if let previous, switchedAway {
					// Only the active account's uploads run; finished parts stay on the server.
					await previous.uploads?.cancelAll()
					// A composer of the previous account keeps what it holds before its mail closes,
					// without blocking the new account's startup or cutting off a slow save.
					let previousUserId = previous.account.userId
					Task { [weak self] in
						await OpenComposers.shared.allLeft(previous.store)
						try? previous.store.close()
						await self?.activationTask?.value
						if let active = self?.session, active.account.userId == previousUserId {
							await active.engine.sendOutgoingNow()
						}
					}
				}
				// A coordinator replaced for the same account stops its parts before the new one starts them again.
				await replaced?.cancelAll()
				guard self.session === session else { return }
				await engine.sendWhenUploadsFinish()
				// The ends the transfer delivered first, so a part that ended is not started again.
				await uploads?.eventsHandled()
				await uploads?.resume()
				guard syncing, self.session === session else { return }
				await engine.syncNow()
				guard self.session === session else { return }
				Task { [weak self] in
					if let allowed = try? await api.externalContentAllowed(), self?.session === session {
						try? store.setSetting(SettingKey.externalContent, allowed ? "1" : "0")
					}
				}
			}
		} catch {
			errorMessage = String(localized: "The mail on this device could not be opened.")
			phase = .needsSignIn
		}
	}

	/// The account's transfer, made the first time it is asked for.
	private func transfer(for accountId: String) -> AccountUploads? {
		if let existing = transfers[accountId] { return existing }
		guard let transfer = dependencies.makeTransfer(accountId) else { return nil }
		let uploads = AccountUploads(transfer: transfer)
		transfers[accountId] = uploads
		return uploads
	}

	/// The coordinator of the account's uploads for this store and sign-in, and the one it
	/// replaced, if any. Part files are kept next to the account's mail.
	private func uploadCoordinator(account: AccountCredentials, access: ServerAccess, api: APIClient, store: MailStore)
		-> (current: LargeUploadCoordinator?, replaced: LargeUploadCoordinator?) {
		guard let directory = store.directory, let uploads = transfer(for: account.userId) else { return (nil, nil) }
		return uploads.coordinator(for: AccountUploads.Binding(store: ObjectIdentifier(store), access: access, sessionToken: account.sessionToken)) { transfer in
			LargeUploadCoordinator(
				accountId: account.userId, api: api, store: store, transfer: transfer, partsDirectory: directory.appending(path: "parts", directoryHint: .isDirectory),
				requestForPart: { try api.partRequest(draftId: $0, uploadId: $1, part: $2) }, isForeground: { ScenePresence.isActive })
		}
	}

	private func work(_ operation: @escaping () async throws -> Void) async {
		isWorking = true
		errorMessage = nil
		defer { isWorking = false }
		do {
			try await operation()
		} catch let error as APIError {
			errorMessage = error.userMessage
			Haptics.play(.error)
		} catch {
			errorMessage = String(localized: "That did not work. Try again.")
			Haptics.play(.error)
		}
	}
}

/// The background transfer of one account and the coordinator its events go to. The transfer
/// lives as long as the process; the coordinator holds the account's store and sign-in, so it is
/// made again when one of them changes. Its events come through a relay of its own, so the
/// coordinator's `run()` stays the only reader and ends when the coordinator is replaced.
final class AccountUploads {
	struct Binding: Equatable {
		let store: ObjectIdentifier
		let access: ServerAccess
		let sessionToken: String
	}

	let transfer: BackgroundPartTransfer
	private(set) var coordinator: LargeUploadCoordinator?
	private var binding: Binding?
	private let relay = Relay()
	private var isReading = false

	init(transfer: BackgroundPartTransfer) {
		self.transfer = transfer
	}

	/// The coordinator bound to `binding`: the current one if it is, a new one otherwise, together
	/// with the one it replaced.
	func coordinator(for binding: Binding, make: (any PartTransfer) -> LargeUploadCoordinator)
		-> (current: LargeUploadCoordinator, replaced: LargeUploadCoordinator?) {
		if let coordinator, self.binding == binding { return (coordinator, nil) }
		let replaced = coordinator
		let (events, continuation) = AsyncStream.makeStream(of: PartEvent.self)
		relay.replace(with: continuation)
		let current = make(RelayedTransfer(base: transfer, events: events))
		coordinator = current
		self.binding = binding
		Task { await current.run() }
		// Read from the first coordinator on: until then the transfer keeps its events, such as
		// those of a wake that came while another account was active.
		if !isReading {
			isReading = true
			let events = transfer.events
			let relay = relay
			Task.detached {
				for await event in events { relay.yield(event) }
			}
		}
		return (current, replaced)
	}

	/// Ends the coordinator's reading after a sign-out; its store is gone. The transfer stays.
	func retire() {
		relay.replace(with: nil)
		coordinator = nil
		binding = nil
	}

	/// Hands the transfer's events to the current coordinator's stream.
	private nonisolated final class Relay: Sendable {
		private let continuation = Mutex<AsyncStream<PartEvent>.Continuation?>(nil)

		func replace(with next: AsyncStream<PartEvent>.Continuation?) {
			continuation.withLock { current in
				current?.finish()
				current = next
			}
		}

		func yield(_ event: PartEvent) {
			_ = continuation.withLock { $0?.yield(event) }
		}
	}
}

/// The account's transfer as one coordinator sees it: its parts, with events of its own.
private nonisolated struct RelayedTransfer: PartTransfer {
	let base: BackgroundPartTransfer
	let events: AsyncStream<PartEvent>

	func start(_ request: URLRequest, file: URL, ref: PartRef) async { await base.start(request, file: file, ref: ref) }
	func running() async -> Set<PartRef> { await base.running() }
	func cancel(where matches: @Sendable (PartRef) -> Bool) async { await base.cancel(where: matches) }
	// Into the transfer itself, so the marker comes behind the events it delivered before.
	func mark(_ id: UUID) { base.mark(id) }
}
