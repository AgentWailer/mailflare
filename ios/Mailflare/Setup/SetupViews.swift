import SwiftUI

/// The frame the setup steps share: a title, an explanation, the fields and one main button.
/// Every step is laid out on the same lines, so the title and the first field stand at the same
/// height on each of them.
struct SetupStep<Fields: View, Extras: View>: View {
	let title: LocalizedStringKey
	let explanation: LocalizedStringKey
	let actionTitle: LocalizedStringKey
	let isActionEnabled: Bool
	/// Set where the step is shown as a sheet: the sheet's own header names it, and the action
	/// stands in the bar at the bottom like on every other sheet.
	var isSheet = false
	let action: () -> Void
	@ViewBuilder var fields: Fields
	/// The quiet actions under the fields.
	@ViewBuilder var extras: Extras
	@Environment(AppModel.self) private var model

	var body: some View {
		VStack(spacing: 0) {
			ScrollView {
				VStack(alignment: .leading, spacing: 0) {
					if !isSheet {
						// The line of the lists' header with its logo and name, so they stand at the same
						// height before signing in as after.
						HStack(spacing: Metrics.space2) {
							Logo(size: 28)
							Text(verbatim: "Mailflare").font(Typo.brand).foregroundStyle(Theme.primary)
						}
						.frame(height: Metrics.bar)
						.padding(.bottom, Metrics.space4)
						Text(title)
							.font(Typo.display)
							.foregroundStyle(Theme.foreground)
							.accessibilityAddTraits(.isHeader)
							.padding(.bottom, Metrics.space2)
					}
					ZStack(alignment: .topLeading) {
						// Room for four lines on every step, so a shorter explanation does not pull the fields up.
						if !isSheet { Text(verbatim: " \n \n \n ").hidden().accessibilityHidden(true) }
						Text(explanation).foregroundStyle(Theme.secondaryText)
					}
					.font(Typo.callout)
					.frame(maxWidth: .infinity, alignment: .leading)
					.padding(.bottom, Metrics.space6)

					VStack(alignment: .leading, spacing: Metrics.space3) { fields }

					Group(subviews: extras) { rows in
						if !rows.isEmpty {
							// Each is a touch area high, which is air enough between them.
							VStack(alignment: .leading, spacing: 0) { rows }
								.padding(.top, Metrics.space1)
						}
						if let error = model.errorMessage {
							ProblemNote(text: error)
								.accessibilityElement(children: .ignore)
								.accessibilityLabel(Text("Error: \(error)"))
								.padding(.top, Metrics.space3)
						}
						if !isSheet {
							// A quiet action above is a touch area high and brings its own air; a field or a note does not.
							actionButton(fullWidth: true)
								.padding(.top, model.errorMessage != nil ? Metrics.space4 : rows.isEmpty ? Metrics.space6 : Metrics.space3)
						}
					}
				}
				.padding(.horizontal, Metrics.margin)
				.padding(.top, isSheet ? Metrics.space4 : 0)
				.padding(.bottom, Metrics.space6)
				.frame(maxWidth: 520)
				.frame(maxWidth: .infinity)
			}
			.scrollDismissesKeyboard(.interactively)
			if isSheet {
				BottomBar {
					Spacer(minLength: 0)
					actionButton(fullWidth: false)
				}
			}
		}
		.background(Theme.card.ignoresSafeArea())
	}

	private func actionButton(fullWidth: Bool) -> some View {
		Button(action: action) {
			HStack(spacing: Metrics.space2) {
				if model.isWorking { ProgressView().tint(.white) }
				Text(actionTitle)
			}
			.frame(maxWidth: fullWidth ? .infinity : nil)
		}
		.buttonStyle(.pill)
		.disabled(!isActionEnabled || model.isWorking)
	}
}

extension SetupStep where Extras == EmptyView {
	init(title: LocalizedStringKey, explanation: LocalizedStringKey, actionTitle: LocalizedStringKey, isActionEnabled: Bool, isSheet: Bool = false,
	     action: @escaping () -> Void, @ViewBuilder fields: () -> Fields) {
		self.init(title: title, explanation: explanation, actionTitle: actionTitle, isActionEnabled: isActionEnabled, isSheet: isSheet, action: action, fields: fields) { EmptyView() }
	}
}

private extension View {
	/// A field of the setup: from margin to margin, a line of a form high, in the colour of the
	/// app's other fields. A tap anywhere in it starts typing, not only one on the text itself.
	func setupField(focus: @escaping () -> Void) -> some View {
		font(Typo.body)
			.foregroundStyle(Theme.foreground)
			.padding(.horizontal, Metrics.space3)
			.frame(height: Metrics.row)
			.background(Theme.muted, in: RoundedRectangle(cornerRadius: Metrics.radiusField))
			.contentShape(Rectangle())
			.onTapGesture(perform: focus)
	}
}

/// A quiet action under the fields of a step: words in the accent colour that start on the
/// margin, with a mark before them where there is one.
private struct QuietAction: View {
	let title: LocalizedStringKey
	var symbol: String?
	let action: () -> Void

	var body: some View {
		Button(action: action) {
			HStack(spacing: Metrics.space1) {
				if let symbol { Image(systemName: symbol).accessibilityHidden(true) }
				Text(title)
			}
		}
		.buttonStyle(.pill(prominent: false))
	}
}

struct ServerSetupView: View {
	@Environment(AppModel.self) private var model
	@State private var address = ""
	@FocusState private var isFocused: Bool

	var body: some View {
		SetupStep(
			title: "Your Mailflare",
			explanation: "Enter the address of your Mailflare installation, the one you open in the browser.",
			actionTitle: "Continue",
			isActionEnabled: !address.trimmingCharacters(in: .whitespaces).isEmpty,
			action: { model.submitServer(address) }
		) {
			TextField("mail.example.com", text: $address)
				.textContentType(.URL)
				.keyboardType(.URL)
				.textInputAutocapitalization(.never)
				.autocorrectionDisabled()
				.submitLabel(.continue)
				.onSubmit { model.submitServer(address) }
				.focused($isFocused)
				.accessibilityLabel("Server address")
				.setupField { isFocused = true }
		}
		.onAppear { if address.isEmpty, let known = model.serverAddress?.host() { address = known } }
	}
}

struct AccessKeyView: View {
	@Environment(AppModel.self) private var model
	@State private var clientId = ""
	@State private var clientSecret = ""
	@State private var isScanning = false
	@FocusState private var focus: Field?
	/// Set when the view replaces the key of an installation that is already set up.
	var isReplacing = false
	var onDone: () -> Void = {}

	private enum Field { case clientId, clientSecret }

	private var key: AccessKey? {
		parseAccessKey("mailflare-access:\(clientId.trimmingCharacters(in: .whitespacesAndNewlines)):\(clientSecret.trimmingCharacters(in: .whitespacesAndNewlines))")
	}

	private func submit() {
		guard let key else { return }
		Task {
			if isReplacing { await model.replaceAccessKey(key) } else { await model.submitAccessKey(key) }
			if model.errorMessage == nil { onDone() }
		}
	}

	/// A pasted or scanned text that holds the whole key fills both fields.
	private func fill(from text: String) -> Bool {
		guard let parsed = parseAccessKey(text) else { return false }
		clientId = parsed.clientId
		clientSecret = parsed.clientSecret
		Haptics.play(.success)
		return true
	}

	var body: some View {
		SetupStep(
			title: "Access key",
			explanation: "This device needs its own Cloudflare Access service token. Create one in Cloudflare Zero Trust and enter its two parts here. They are kept in the keychain of this device only.",
			actionTitle: isReplacing ? "Replace key" : "Check key",
			isActionEnabled: key != nil,
			isSheet: isReplacing,
			action: submit
		) {
			TextField("Client ID", text: $clientId)
				.textInputAutocapitalization(.never)
				.autocorrectionDisabled()
				.focused($focus, equals: .clientId)
				.onChange(of: clientId) { _, value in _ = fill(from: value) }
				.setupField { focus = .clientId }
			SecureField("Client Secret", text: $clientSecret)
				.focused($focus, equals: .clientSecret)
				.onChange(of: clientSecret) { _, value in _ = fill(from: value) }
				.setupField { focus = .clientSecret }
		} extras: {
			// Pasting on the one margin, scanning on the other.
			HStack(spacing: Metrics.space3) {
				QuietAction(title: "Paste", symbol: "doc.on.clipboard") {
					if let text = UIPasteboard.general.string, !fill(from: text) { clientSecret = text.trimmingCharacters(in: .whitespacesAndNewlines) }
				}
				Spacer(minLength: 0)
				if AccessKeyScanner.isAvailable {
					QuietAction(title: "Scan QR code", symbol: "qrcode.viewfinder") { isScanning = true }
				}
			}
			if !isReplacing {
				QuietAction(title: "Change server address") { model.backToServer() }
			}
		}
		.sheet(isPresented: $isScanning) {
			VStack(spacing: 0) {
				SheetHeader(title: "Scan QR code", closeLabel: "Cancel") { isScanning = false }
				AccessKeyScanner { text in
					if fill(from: text) { isScanning = false }
				}
				.ignoresSafeArea(edges: .bottom)
			}
			.background(Theme.rowRead.ignoresSafeArea())
		}
	}
}

struct SignInView: View {
	@Environment(AppModel.self) private var model
	@State private var email = ""
	@State private var password = ""
	@State private var code = ""
	@FocusState private var focus: Field?

	private enum Field { case email, password, code }

	/// The UI walk-through types a made-up password; the system's offer to save it would cover the app.
	/// Fields marked as one-time codes are never offered for saving.
	private static var offersPasswordSaving: Bool {
		#if DEBUG
		ProcessInfo.processInfo.environment["MAILFLARE_UI_NO_PASSWORD_SAVING"] != "1"
		#else
		true
		#endif
	}

	var body: some View {
		Group {
			if model.needsSecondFactor {
				SetupStep(
					title: "Second factor",
					explanation: "Enter the code from your authenticator app, or one of your recovery codes.",
					actionTitle: "Sign in",
					isActionEnabled: code.trimmingCharacters(in: .whitespaces).count >= 6,
					action: { Task { await model.submitSecondFactor(code: code) } }
				) {
					TextField("Code", text: $code)
						.textContentType(.oneTimeCode)
						.keyboardType(.asciiCapable)
						.textInputAutocapitalization(.never)
						.autocorrectionDisabled()
						.focused($focus, equals: .code)
						.onSubmit { Task { await model.submitSecondFactor(code: code) } }
						.setupField { focus = .code }
						.monospacedDigit()
				} extras: {
					QuietAction(title: "Back") { code = ""; model.cancelSecondFactor() }
				}
				.onAppear { focus = .code }
			} else {
				SetupStep(
					title: model.isAddingAccount ? "Add account" : "Sign in",
					explanation: "Sign in with your Mailflare account. You stay signed in on this device while you use it.",
					actionTitle: "Sign in",
					isActionEnabled: email.contains("@") && !password.isEmpty,
					action: { Task { await model.signIn(email: email, password: password) } }
				) {
					TextField("E-mail address", text: $email)
						.textContentType(Self.offersPasswordSaving ? .username : .oneTimeCode)
						.keyboardType(.emailAddress)
						.textInputAutocapitalization(.never)
						.autocorrectionDisabled()
						.focused($focus, equals: .email)
						.submitLabel(.next)
						.onSubmit { focus = .password }
						.setupField { focus = .email }
					SecureField("Password", text: $password)
						.textContentType(Self.offersPasswordSaving ? .password : .oneTimeCode)
						.focused($focus, equals: .password)
						.submitLabel(.go)
						.onSubmit { Task { await model.signIn(email: email, password: password) } }
						.setupField { focus = .password }
				} extras: {
					if model.isAddingAccount {
						QuietAction(title: "Cancel") { model.cancelAddingAccount() }
					}
				}
			}
		}
		.onChange(of: model.phase) { _, _ in password = ""; code = "" }
	}
}
