import XCTest

/// Walks through the app against a local Mailflare with made-up mail and keeps a screenshot of
/// every step. Start the server first (`node ios/tools/local-server.mjs`) and pass its address:
///
///   TEST_RUNNER_MAILFLARE_UI_SERVER=http://127.0.0.1:8799 xcodebuild test -scheme MailflareUI …
///
/// Without the address the test is skipped, so the ordinary test run does not need a server.
final class WalkthroughTests: XCTestCase {
	nonisolated(unsafe) private var server = ""
	private let password = "Simulator fixture password!"

	override func setUpWithError() throws {
		continueAfterFailure = false
		guard let address = ProcessInfo.processInfo.environment["MAILFLARE_UI_SERVER"], !address.isEmpty else {
			throw XCTSkip("Set TEST_RUNNER_MAILFLARE_UI_SERVER to the address of a local Mailflare.")
		}
		server = address
		// iOS offers to save a password that was typed, some time after the sign-in and from a
		// process of its own. Until it is answered it swallows every tap.
		addUIInterruptionMonitor(withDescription: "Save password") { alert in
			for title in ["Später", "Not Now", "Jetzt nicht"] where alert.buttons[title].exists {
				alert.buttons[title].tap()
				return true
			}
			return false
		}
	}

	@MainActor private func launch(reset: Bool = false, offline: Bool = false, dark: Bool = false, generatedFiles: [Int] = []) -> XCUIApplication {
		let app = XCUIApplication()
		app.launchArguments = ["-AppleLanguages", "(de)", "-AppleLocale", "de_DE"]
		// iOS would offer to save the made-up password and cover the app until answered.
		app.launchEnvironment["MAILFLARE_UI_NO_PASSWORD_SAVING"] = "1"
		if reset { app.launchEnvironment["MAILFLARE_UI_RESET"] = "1" }
		if offline { app.launchEnvironment["MAILFLARE_UI_OFFLINE"] = "1" }
		if dark { app.launchEnvironment["MAILFLARE_UI_DARK"] = "1" }
		// The system's file importer cannot be filled from here: a tap on File attaches files of these sizes instead.
		if !generatedFiles.isEmpty { app.launchEnvironment["MAILFLARE_UI_GENERATED_FILES"] = generatedFiles.map(String.init).joined(separator: ",") }
		app.launch()
		return app
	}

	@MainActor private func capture(_ name: String) {
		let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
		attachment.name = name
		attachment.lifetime = .keepAlways
		add(attachment)
	}

	/// Taps a category by its place on screen. After the row of categories has been scrolled,
	/// XCUITest no longer works out a hit point for its buttons, though a finger hits them.
	@MainActor private func tapCategory(_ name: String, in app: XCUIApplication) {
		let chip = app.buttons[name]
		XCTAssertTrue(chip.waitForExistence(timeout: 10), "The category \(name)")
		sleep(1)
		chip.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.5)).tap() // near its left end: the right end may be cut off by the screen
	}

	/// Swipes a row open from its leading edge. XCUITest's swipe does not always catch the row
	/// on the first try, so it is repeated once.
	@MainActor private func revealLeadingActions(of row: XCUIElement, in app: XCUIApplication) {
		for _ in 0..<2 where !app.buttons["Archivieren"].exists {
			row.swipeRight(velocity: .slow)
			_ = app.buttons["Archivieren"].waitForExistence(timeout: 3)
		}
	}

	/// One step back: the reader's own arrow, or the system's on the screens that keep its bar.
	@MainActor private func back(_ app: XCUIApplication) {
		let own = app.buttons["Zurück"].firstMatch
		if own.exists { own.tap() } else { app.navigationBars.buttons.element(boundBy: 0).tap() }
	}

	/// The list on screen is named in the line under the header.
	@MainActor private func expectList(_ name: String, in app: XCUIApplication, _ what: String) {
		expect(app.staticTexts.matching(NSPredicate(format: "identifier == 'list.title' AND label == %@", name)).firstMatch, what)
	}

	@MainActor private func openMenu(_ app: XCUIApplication) {
		if !app.buttons["Verfassen"].exists { app.buttons["Menü"].firstMatch.tap() }
		expect(app.buttons["Verfassen"], "The sidebar")
	}

	/// An entry of the sidebar by its name; one with unread mail reads "name, n ungelesen".
	@MainActor private func entry(_ name: String, in app: XCUIApplication) -> XCUIElement {
		app.buttons.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", name, name + ",")).firstMatch
	}

	@MainActor private func openFolder(_ name: String, in app: XCUIApplication) {
		openMenu(app)
		let target = entry(name, in: app)
		if !target.waitForExistence(timeout: 2), app.buttons["Weitere Ordner"].exists { app.buttons["Weitere Ordner"].tap() }
		expect(target, "\(name) in the sidebar")
		if !target.isHittable { app.swipeUp() }
		target.tap()
	}

	@MainActor private func expect(_ element: XCUIElement, _ what: String, timeout: TimeInterval = 75) {
		// The offer to save the password can come a minute after the sign-in; until it has been
		// answered, every step first looks for it.
		if signedIn, !passwordOfferAnswered { declinePasswordOffer(in: XCUIApplication(), within: 0) }
		XCTAssertTrue(element.waitForExistence(timeout: timeout), "\(what) did not appear")
	}

	/// Starts as a fresh install and goes through server, access key and sign-in.
	/// "Gerade aktualisiert", or "Aktualisiert vor 1 Min." when the machine took its time to look.
	@MainActor private func upToDate(in app: XCUIApplication) -> XCUIElement {
		app.staticTexts.containing(NSPredicate(format: "label CONTAINS[c] 'aktualisiert'")).firstMatch
	}

	/// Taps a field and waits until it really has the keyboard; on a busy machine typing
	/// straight after the tap goes nowhere.
	@MainActor private func focus(_ field: XCUIElement, in app: XCUIApplication) {
		field.tap()
		if !app.keyboards.firstMatch.waitForExistence(timeout: 5) { field.tap() }
		_ = app.keyboards.firstMatch.waitForExistence(timeout: 5)
	}

	@MainActor private func signInFresh(capturing: Bool = true, email account: String = "anna@example.test", generatedFiles: [Int] = []) -> XCUIApplication {
		// Setup: server, access key, sign-in.
		let app = launch(reset: true, generatedFiles: generatedFiles)
		expect(app.staticTexts["Dein Mailflare"], "The server step")
		if capturing { capture("01-server") }
		let address = app.textFields["Serveradresse"]
		focus(address, in: app)
		address.typeText(server)
		app.buttons["Weiter"].tap()

		expect(app.staticTexts["Zugangsschlüssel"], "The access key step")
		let clientId = app.textFields["Client-ID"]
		focus(clientId, in: app)
		clientId.typeText("simulator.access")
		let secret = app.secureTextFields["Client-Secret"]
		focus(secret, in: app)
		secret.typeText("simulator-secret")
		if capturing { capture("02-access-key") }
		app.buttons["Schlüssel prüfen"].tap()

		expect(app.textFields["E-Mail-Adresse"], "The sign-in step")
		let email = app.textFields["E-Mail-Adresse"]
		focus(email, in: app)
		email.typeText(account)
		let passwordField = app.secureTextFields["Passwort"]
		focus(passwordField, in: app)
		passwordField.typeText(password)
		if capturing { capture("03-sign-in") }
		app.buttons["Anmelden"].firstMatch.tap()
		signedIn = true
		declinePasswordOffer(in: app, within: 8)
		// On a busy machine iOS puts its offer to save the password up before the tap on the
		// button lands and takes the tap; answering it then empties the field. Then it is typed again.
		for _ in 0..<3 where passwordField.exists && app.buttons["Anmelden"].firstMatch.exists && !app.buttons["Anmelden"].firstMatch.isEnabled {
			passwordOfferAnswered = false
			focus(passwordField, in: app)
			passwordField.typeText(password)
			app.buttons["Anmelden"].firstMatch.tap()
			declinePasswordOffer(in: app, within: 8)
		}

		return app
	}

	/// The offer to save the password comes seconds after the sign-in, over whatever is on screen by
	/// then. The interruption monitor only answers it at the next tap, which is then lost; so it is
	/// waited for here and declined before the walk-through goes on.
	@MainActor private func declinePasswordOffer(in app: XCUIApplication, within seconds: TimeInterval = 20) {
		let hosts = [XCUIApplication(bundleIdentifier: "com.apple.springboard"), XCUIApplication(bundleIdentifier: "com.apple.AuthenticationServicesUI"), app]
		let deadline = Date().addingTimeInterval(seconds)
		repeat {
			for host in hosts {
				for title in ["Später", "Not Now", "Jetzt nicht"] where host.buttons[title].exists {
					// On a busy machine a tap while the offer is still sliding in goes nowhere: it only
					// counts as answered once it is gone.
					host.buttons[title].tap()
					if host.buttons[title].waitForNonExistence(timeout: 3) {
						passwordOfferAnswered = true
						return
					}
				}
			}
			Thread.sleep(forTimeInterval: 0.5)
		} while Date() < deadline
	}

	private var passwordOfferAnswered = false
	private var signedIn = false

	@MainActor func testSetupReadingAndOffline() throws {
		var app = signInFresh()

		// The inbox fills from the first sync.
		expectList("Posteingang", in: app, "The inbox")
		let thread = app.staticTexts["Re: Termin am Donnerstag"].firstMatch
		expect(thread, "The newest message of the conversation", timeout: 40)
		expect(upToDate(in: app), "A finished first sync", timeout: 60)
		capture("04-inbox")
		XCTAssertFalse(app.staticTexts["Ihr Konto wurde gesperrt"].exists, "Spam does not belong in the inbox")
		XCTAssertFalse(app.staticTexts["Unterlagen nachreichen"].exists, "Snoozed mail does not belong in the inbox")

		// The reader: a conversation with an attachment.
		thread.tap()
		expect(app.staticTexts["Unterlagen.pdf"], "The attachment of the opened message")
		expect(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'anna.krueger@example.org'")).firstMatch, "The sender's address beside the name")
		expect(app.webViews.staticTexts["Prima, dann bis Donnerstag. Die Unterlagen hängen an."], "The text of the message")
		sleep(1)
		capture("05-reader")
		back(app)

		// Categories: the list is swapped, the row of categories stays.
		tapCategory("Rechnung", in: app)
		expect(app.staticTexts["Ihre Abrechnung für November"], "The invoice under Rechnung")
		// The invoice is also part of the general inbox; the swap shows in what is gone.
		XCTAssertTrue(app.staticTexts["Elternabend am 9. Dezember"].waitForNonExistence(timeout: 10), "Only invoices are listed")
		capture("06-invoices")

		// An HTML newsletter, reached through the list of all mail.
		openFolder("Alle E-Mails", in: app)
		let newsletter = app.staticTexts["Neu im Dezember: Lesungen und Öffnungszeiten"].firstMatch
		expect(newsletter, "The newsletter among all mail")
		newsletter.tap()
		expect(app.webViews.staticTexts["Dezember in der Bibliothek"], "The newsletter's content")
		expect(app.buttons["Bilder aus dem Internet laden"], "The offer to load remote pictures")
		sleep(1)
		capture("07-newsletter")
		back(app)

		// The sidebar.
		openMenu(app)
		XCTAssertTrue(entry("Team", in: app).waitForExistence(timeout: 5), "The shared mailbox")
		sleep(1)
		capture("08-mailboxes")
		app.swipeUp()
		XCTAssertTrue(entry("Haus", in: app).waitForExistence(timeout: 5), "The user's own folder")
		XCTAssertFalse(entry("Verwaltung", in: app).exists, "Administration is for administrators")
		sleep(1)
		capture("09-mailboxes-lower")

		// An area without a native screen opens as its web page, signed in as the same account.
		// Over the test server's plain http the page arrives without its styles and scripts:
		// Mailflare's pages tell the browser to load every part over https. What can be seen
		// here is that the page is served to a signed-in user and does not ask to sign in.
		openFolder("Kalender", in: app)
		expect(app.webViews.firstMatch, "The calendar's web page")
		sleep(4)
		capture("09b-web-calendar")
		expect(app.webViews.links.firstMatch, "Content of the page")
		XCTAssertFalse(app.webViews.secureTextFields.firstMatch.waitForExistence(timeout: 5), "The web page asks to sign in again")
		XCTAssertFalse(app.staticTexts["Diese Seite kann nicht geöffnet werden"].exists, "The page failed to load")
		back(app)

		// App settings.
		openFolder("Einstellungen", in: app)
		expect(app.staticTexts["Mails offline behalten"], "The app settings")
		capture("10-settings")
		app.swipeUp()
		expect(app.staticTexts["Angemeldete Geräte"], "The signed-in devices")
		capture("11-settings-devices")
		back(app)

		// Give the content of the window time to arrive, then cut the connection.
		openFolder("Posteingang", in: app)
		// "Gerade aktualisiert", or "Aktualisiert vor 1 Min." when the walk-through took a while.
		expect(app.staticTexts.containing(NSPredicate(format: "label CONTAINS[c] 'aktualisiert'")).firstMatch, "An up-to-date inbox", timeout: 60)
		sleep(5)
		app.terminate()

		app = launch(offline: true)
		expect(app.staticTexts["Re: Termin am Donnerstag"].firstMatch, "Stored mail without a connection")
		let offline = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH 'Offline'")).firstMatch
		expect(offline, "The offline status", timeout: 30)
		capture("12-offline-inbox")

		// Messages from five different lists open with their content, without a connection.
		app.staticTexts["Re: Termin am Donnerstag"].firstMatch.tap()
		expect(app.webViews.staticTexts["Prima, dann bis Donnerstag. Die Unterlagen hängen an."], "The conversation's text offline")
		XCTAssertFalse(app.staticTexts["Noch nicht auf diesem Gerät"].exists, "The message is on the device")
		capture("13-offline-reader")
		back(app)
		for (folder, subject, text) in [
			("Team", "Frage zur Bestellung", "Guten Tag, wann wird meine Bestellung geliefert?"),
			("Zurückgestellt", "Unterlagen nachreichen", "Bitte reichen Sie die Unterlagen bis Monatsende nach."),
			("Spam", "Ihr Konto wurde gesperrt", "Bitte bestätigen Sie Ihre Daten."),
			("Gesendet", "Re: Termin am Donnerstag", "ja, 14 Uhr passt gut."),
		] {
			openFolder(folder, in: app)
			let row = app.staticTexts[subject].firstMatch
			expect(row, "\(subject) in \(folder), offline")
			row.tap()
			expect(app.webViews.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", text)).firstMatch, "The content of \(subject), offline")
			XCTAssertFalse(app.staticTexts["Noch nicht auf diesem Gerät"].exists, "\(subject) is on the device")
			sleep(1)
			capture("14-offline-\(folder)")
			back(app)
		}

		// Dark appearance of the list and of both kinds of message, still without a connection.
		app.terminate()
		app = launch(offline: true, dark: true)
		openMenu(app)
		sleep(1)
		capture("15-dark-mailboxes")
		openFolder("Posteingang", in: app)
		expect(app.staticTexts["Re: Termin am Donnerstag"].firstMatch, "The inbox in dark")
		sleep(1)
		capture("16-dark-inbox")
		app.staticTexts["Elternabend am 9. Dezember"].firstMatch.tap()
		expect(app.webViews.staticTexts.containing(NSPredicate(format: "label CONTAINS 'Elternabend'")).firstMatch, "A plain-text message in dark")
		sleep(1)
		capture("17-dark-plain")
		back(app)
		openFolder("Alle E-Mails", in: app)
		let darkNewsletter = app.staticTexts["Neu im Dezember: Lesungen und Öffnungszeiten"].firstMatch
		expect(darkNewsletter, "The newsletter among all mail in dark")
		// The sidebar may still be closing; a tap during that is lost.
		sleep(1)
		darkNewsletter.tap()
		expect(app.webViews.staticTexts["Dezember in der Bibliothek"], "The newsletter in dark")
		sleep(1)
		capture("18-dark-newsletter")
		// A box the message paints white with its text left at the default colour stays readable,
		// and its own colours are one tap away, as on the web.
		expect(app.webViews.staticTexts.containing(NSPredicate(format: "label CONTAINS 'Öffnungszeiten ab Januar'")).firstMatch, "Text in a white box in dark")
		app.swipeUp()
		sleep(1)
		capture("18b-dark-newsletter-box")
		app.swipeDown()
		app.buttons["Originalfarben"].tap()
		expect(app.buttons["Dunkel anpassen"], "The way back to adapted colours")
		sleep(1)
		capture("19-dark-newsletter-original")
	}

	/// Reading, swiping and selecting change mail at once, reach the server, and survive a start without a connection.
	@MainActor func testActions() throws {
		var app = signInFresh(capturing: false)
		expectList("Posteingang", in: app, "The inbox")
		let invoice = app.staticTexts["Ihre Abrechnung für November"].firstMatch
		expect(invoice, "An unread message", timeout: 40)
		expect(upToDate(in: app), "A finished first sync", timeout: 60)
		// The row reads itself out as one sentence that starts with its unread state.
		let unreadRow = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Ungelesen, Stadtwerke'")).firstMatch
		expect(unreadRow, "The invoice shown as unread")

		// Opening a message marks it read.
		invoice.tap()
		expect(app.webViews.staticTexts.containing(NSPredicate(format: "label CONTAINS 'Abrechnung'")).firstMatch, "The invoice's text")
		capture("20-reader-with-actions")
		back(app)
		XCTAssertTrue(unreadRow.waitForNonExistence(timeout: 10), "The opened message is no longer shown as unread")
		capture("21-inbox-after-reading")

		// A full swipe archives.
		let kita = app.staticTexts["Elternabend am 9. Dezember"].firstMatch
		expect(kita, "The message to archive")
		revealLeadingActions(of: kita, in: app)
		expect(app.buttons["Archivieren"], "Archive in the swipe from the leading edge")
		capture("21b-swipe-leading")
		app.buttons["Archivieren"].tap()
		XCTAssertTrue(kita.waitForNonExistence(timeout: 10), "The archived message leaves the inbox")

		// The other side offers delete, snooze and move.
		let offer = app.staticTexts["Angebot Dach"].firstMatch
		offer.swipeLeft(velocity: .slow)
		expect(app.buttons["Löschen"], "Delete in the swipe")
		expect(app.buttons["Zurückstellen"], "Snooze in the swipe")
		capture("22-swipe-actions")
		app.buttons["Zurückstellen"].tap()
		expect(app.buttons.containing(NSPredicate(format: "label BEGINSWITH 'Morgen früh'")).firstMatch, "The snooze times")
		capture("23-snooze-times")
		app.buttons.containing(NSPredicate(format: "label BEGINSWITH 'Morgen früh'")).firstMatch.tap()
		XCTAssertTrue(offer.waitForNonExistence(timeout: 10), "The snoozed message leaves the inbox")

		// Several at once.
		// The tick boxes come only when asked for, and the whole list can be taken at once.
		XCTAssertFalse(app.buttons["select.m-bulk-00"].exists, "No tick boxes before selecting")
		app.buttons["select.mode"].firstMatch.tap()
		app.buttons["select.menu"].firstMatch.tap()
		app.buttons.containing(NSPredicate(format: "label BEGINSWITH 'Alle in dieser Liste'")).firstMatch.tap()
		XCTAssertFalse(app.staticTexts["0 ausgewählt"].exists, "The whole list is chosen")
		capture("24-select-all")
		app.buttons["select.menu"].firstMatch.tap()
		app.buttons["Keine"].firstMatch.tap()
		expect(app.staticTexts["0 ausgewählt"], "Nothing chosen")
		app.buttons["select.m-bulk-00"].firstMatch.tap()
		app.buttons["select.m-bulk-01"].firstMatch.tap()
		expect(app.staticTexts["2 ausgewählt"], "The count of ticked rows")
		capture("24-selection")
		app.buttons["Löschen"].firstMatch.tap()
		XCTAssertTrue(app.staticTexts["Rundschreiben Nr. 1"].firstMatch.waitForNonExistence(timeout: 10), "The deleted messages leave the inbox")
		XCTAssertTrue(app.staticTexts["Rundschreiben Nr. 3"].firstMatch.exists, "The others stay")

		// Everything went where it should.
		for (folder, subject) in [("Archiv", "Elternabend am 9. Dezember"), ("Zurückgestellt", "Angebot Dach"), ("Papierkorb", "Rundschreiben Nr. 2")] {
			openFolder(folder, in: app)
			expect(app.staticTexts[subject].firstMatch, "\(subject) under \(folder)")
		}

		// Give the server time to take the changes, then act without a connection.
		openFolder("Posteingang", in: app)
		sleep(6)
		app.terminate()
		app = launch(offline: true)
		expect(app.staticTexts["Ihre Buchung nach Hamburg"].firstMatch, "The inbox without a connection")
		XCTAssertFalse(app.staticTexts["Elternabend am 9. Dezember"].exists, "What was archived stays archived")
		revealLeadingActions(of: app.staticTexts["Ihre Buchung nach Hamburg"].firstMatch, in: app)
		expect(app.buttons["Archivieren"], "Archive in the swipe, offline")
		app.buttons["Archivieren"].tap()
		XCTAssertTrue(app.staticTexts["Ihre Buchung nach Hamburg"].firstMatch.waitForNonExistence(timeout: 10), "Archiving works offline")
		capture("25-offline-after-archiving")
		app.terminate()

		// Back online, the waiting action goes out and stays done.
		app = launch()
		expect(app.staticTexts["Ihre Abrechnung für November"].firstMatch, "The inbox online again")
		expect(upToDate(in: app), "A sync after coming back", timeout: 60)
		XCTAssertFalse(app.staticTexts["Ihre Buchung nach Hamburg"].exists, "The message archived offline is still archived after the sync")
	}

	/// The compact density of the web's lists, chosen in the app's settings.
	@MainActor func testCompactDensity() throws {
		let app = signInFresh(capturing: false)
		expectList("Posteingang", in: app, "The inbox")
		expect(upToDate(in: app), "A finished first sync", timeout: 60)
		let row = app.staticTexts["Re: Termin am Donnerstag"].firstMatch
		expect(row, "A row")
		app.buttons["Einstellungen"].firstMatch.tap()
		let density = app.buttons.containing(NSPredicate(format: "label BEGINSWITH 'Listendichte'")).firstMatch
		expect(density, "The density setting")
		density.tap()
		app.buttons["Kompakt"].firstMatch.tap()
		back(app)
		expect(app.staticTexts["Rundschreiben Nr. 3"].firstMatch, "More rows fit on the screen")
		sleep(1)
		capture("50-compact")
	}

	/// Searching: the mail on the device at once, then a message only the server still has.
	@MainActor func testSearch() throws {
		let app = signInFresh(capturing: false)
		expectList("Posteingang", in: app, "The inbox")
		expect(upToDate(in: app), "A finished first sync", timeout: 60)

		let field = app.textFields["search"]
		expect(field, "The search field")
		field.tap()
		field.typeText("unterlagen")
		expect(app.staticTexts["Auf diesem Gerät"], "Results from the device")
		expect(app.staticTexts["Unterlagen nachreichen"].firstMatch, "A snoozed message is found by its subject")
		expect(app.staticTexts["Termin am Donnerstag"].firstMatch, "A message is found by its content")
		capture("40-search-device")

		app.buttons["Suche beenden"].firstMatch.tap()
		field.tap()
		field.typeText("archivar")
		expect(app.staticTexts["Ältere Mails am Server"], "Results from the server")
		let old = app.staticTexts["Älter als das Offline-Fenster"].firstMatch
		expect(old, "A message older than the device keeps")
		capture("41-search-server")
		old.tap()
		expect(app.webViews.staticTexts.containing(NSPredicate(format: "label CONTAINS '45 Tage'")).firstMatch, "The old message opens from the server")
		capture("42-search-opened")
	}

	/// Writing a new message with a suggested recipient, and answering one: both end up waiting to be sent.
	/// The assistant and the writing help, against the stand-in the local server offers for them
	/// (its second address): the fixture has no model to ask.
	@MainActor func testAssistant() throws {
		server = ProcessInfo.processInfo.environment["MAILFLARE_UI_ASSISTANT_SERVER"] ?? server.replacingOccurrences(of: ":8799", with: ":8798")
		let app = signInFresh(capturing: false)
		expectList("Posteingang", in: app, "The inbox")
		expect(upToDate(in: app), "A finished first sync", timeout: 60)

		app.buttons["assistant.open"].firstMatch.tap()
		expect(app.staticTexts["Wie kann ich dir heute helfen?"], "The assistant's welcome")
		capture("40-assistant-welcome")
		app.buttons.containing(NSPredicate(format: "label BEGINSWITH 'Aktuelle E-Mails zusammenfassen'")).firstMatch.tap()
		let approveMove = app.buttons["Verschieben nach Archiv freigeben"].firstMatch
		expect(approveMove, "The move the assistant prepared, to approve")
		expect(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'Zwei Dinge brauchen dich'")).firstMatch, "The answer")
		capture("41-assistant-answer")
		approveMove.tap()
		XCTAssertTrue(approveMove.waitForNonExistence(timeout: 10), "An approved action needs no second approval")

		// A draft is shown exactly as it would go out before it is sent.
		let approveSend = app.buttons["Zum Senden freigeben"].firstMatch
		expect(approveSend, "The draft the assistant wrote")
		approveSend.tap()
		expect(app.buttons["Bestätigen und senden"], "The review before sending")
		expect(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'Donnerstag um 14 Uhr passt'")).firstMatch, "The text of the draft")
		capture("42-assistant-review")
		app.buttons["Bestätigen und senden"].firstMatch.tap()
		XCTAssertTrue(approveSend.waitForNonExistence(timeout: 10), "A sent draft cannot be sent again")

		// An earlier chat.
		app.buttons["assistant.chats"].firstMatch.tap()
		app.buttons["Was ist neu?"].firstMatch.tap()
		expect(app.staticTexts["Nichts Dringendes."], "The earlier conversation")
		app.buttons["Assistenten schließen"].firstMatch.tap()

		// The writing help of the composer.
		app.buttons["Neue Nachricht"].firstMatch.tap()
		expect(app.textFields["compose.to"], "The composer")
		app.buttons["compose.refine"].firstMatch.tap()
		let instruction = app.textFields["refine.instruction"].firstMatch.exists ? app.textFields["refine.instruction"].firstMatch : app.textViews["refine.instruction"].firstMatch
		expect(instruction, "The instruction for the writing help")
		instruction.tap()
		instruction.typeText("Für die Abrechnung danken")
		app.buttons["refine.start"].firstMatch.tap()
		expect(app.staticTexts["refine.suggestion"], "The suggestion")
		capture("43-refine-suggestion")
		app.buttons["Ersetzen"].firstMatch.tap()
		let body = app.textViews["compose.body"]
		expect(body, "The composer again")
		XCTAssertTrue((body.value as? String ?? "").contains("vielen Dank für die Abrechnung"), "The suggestion is the text of the message")
		capture("44-refine-applied")
	}

	@MainActor func testCompose() throws {
		let app = signInFresh(capturing: false)
		expectList("Posteingang", in: app, "The inbox")
		expect(upToDate(in: app), "A finished first sync", timeout: 60)

		// A new message.
		app.buttons["Neue Nachricht"].firstMatch.tap()
		let to = app.textFields["compose.to"]
		expect(to, "The recipient line")
		to.tap()
		to.typeText("ann")
		let suggestion = app.staticTexts["anna.krueger@example.org"].firstMatch
		expect(suggestion, "A suggestion from the address book")
		capture("30-compose-suggestion")
		suggestion.tap()

		// A recipient is dragged to another line: picking it up opens Cc and Bcc to drop on.
		let chip = app.buttons["recipient.to"].firstMatch
		expect(chip, "The chosen recipient as a chip")
		let start = chip.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
		start.press(forDuration: 1.0, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 55)), withVelocity: .slow, thenHoldForDuration: 0.5)
		expect(app.buttons["recipient.cc"].firstMatch, "The recipient on the Cc line")
		XCTAssertFalse(app.buttons["recipient.to"].exists, "It left the To line")
		capture("30b-compose-moved")
		// Back by dropping it on the field of the To line, which covers most of that line.
		app.buttons["recipient.cc"].firstMatch.press(forDuration: 1.0, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.5)
		expect(app.buttons["recipient.to"].firstMatch, "The recipient back on the To line")
		XCTAssertFalse(app.buttons["recipient.cc"].exists, "It left the Cc line")
		// And once through the chip's choices.
		app.buttons["recipient.to"].firstMatch.tap()
		expect(app.buttons["Nach „Bcc“ verschieben"], "The chip's choices")
		app.buttons["Nach „Bcc“ verschieben"].firstMatch.tap()
		expect(app.buttons["recipient.bcc"].firstMatch, "The recipient on the Bcc line")
		app.buttons["recipient.bcc"].firstMatch.tap()
		expect(app.buttons["Nach „An“ verschieben"], "The chip's choices again")
		app.buttons["Nach „An“ verschieben"].firstMatch.tap()
		expect(app.buttons["recipient.to"].firstMatch, "The recipient back on the To line")
		let subject = app.textFields["compose.subject"]
		subject.tap()
		subject.typeText("Gruß aus dem Simulator")
		let body = app.textViews["compose.body"]
		body.tap()
		body.typeText("Hallo Anna,\ndas ist ein Test.")
		capture("31-compose-written")
		app.buttons["Senden"].firstMatch.tap()
		XCTAssertTrue(to.waitForNonExistence(timeout: 10), "The composer closes after sending")

		// An answer from the reader.
		let invoice = app.staticTexts["Ihre Abrechnung für November"].firstMatch
		expect(invoice, "A message to answer")
		invoice.tap()
		app.buttons["Antworten"].firstMatch.tap()
		expect(app.textFields["compose.subject"], "The composer for the reply")
		XCTAssertEqual(app.textFields["compose.subject"].value as? String, "Re: Ihre Abrechnung für November")
		expect(app.buttons.containing(NSPredicate(format: "label BEGINSWITH 'service@stadtwerke.example'")).firstMatch, "The sender as the recipient of the reply")
		expect(app.switches.firstMatch, "The switch for the earlier message")
		capture("32-compose-reply")
		app.buttons["Abbrechen"].firstMatch.tap()
		XCTAssertTrue(app.textFields["compose.subject"].waitForNonExistence(timeout: 10), "A reply nothing was written in closes without asking")

		// The local test server cannot deliver mail. What was sent must not vanish: it waits in the outbox, or says why it was refused.
		back(app)
		openMenu(app)
		let outbox = entry("Ausgang", in: app)
		expect(outbox, "The outbox with the message that could not go out", timeout: 30)
		outbox.tap()
		expect(app.staticTexts["Gruß aus dem Simulator"].firstMatch, "The written message in the outbox")
		sleep(2)
		capture("33-outbox")
	}

	/// Signs in to the fixture as a client of its API, the way the app does, to look at what arrived.
	private func fixtureRequest(_ path: String, method: String = "GET", body: [String: Any]? = nil, session: String? = nil) throws -> (Int, Any?) {
		var request = URLRequest(url: URL(string: server + path)!)
		request.httpMethod = method
		request.setValue("simulator.access", forHTTPHeaderField: "CF-Access-Client-Id")
		request.setValue("simulator-secret", forHTTPHeaderField: "CF-Access-Client-Secret")
		request.setValue("application/json", forHTTPHeaderField: "Content-Type")
		if let session { request.setValue(session, forHTTPHeaderField: "X-Mailflare-Session") }
		if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body) }
		// Written once by the task before it signals, read only after the wait.
		final class Answer: @unchecked Sendable { var value: (Int, Data)? }
		let answer = Answer()
		let done = DispatchSemaphore(value: 0)
		URLSession.shared.dataTask(with: request) { data, response, _ in
			answer.value = ((response as? HTTPURLResponse)?.statusCode ?? 0, data ?? Data())
			done.signal()
		}.resume()
		_ = done.wait(timeout: .now() + 30)
		let (status, data) = try XCTUnwrap(answer.value, "\(path) did not answer")
		return (status, try? JSONSerialization.jsonObject(with: data))
	}

	/// Ben's domain on the fixture sends. A 20 MB file goes up in parts and out as a download link;
	/// a 300 MB file is attached through the same copy, and the app's memory is measured meanwhile.
	@MainActor func testSendsLargeFileAsLink() throws {
		let app = signInFresh(capturing: false, email: "ben@links.example.test", generatedFiles: [20_000_000, 300_000_000])
		expectList("Posteingang", in: app, "The inbox")
		expect(upToDate(in: app), "A finished first sync", timeout: 60)

		app.buttons["Neue Nachricht"].firstMatch.tap()
		let to = app.textFields["compose.to"]
		expect(to, "The recipient line")
		to.tap()
		to.typeText("kunde@example.org,")
		let subject = app.textFields["compose.subject"]
		subject.tap()
		subject.typeText("Großer Anhang")
		app.buttons["Anhängen"].firstMatch.tap()
		app.buttons["Datei"].firstMatch.tap()
		expect(app.staticTexts["Datei-20MB.bin"].firstMatch, "The 20 MB file as an attachment")
		expect(app.buttons["compose.linkExpiry"].firstMatch, "The link lifetime, offered for a large file")
		capture("40-compose-large-file")
		app.buttons["Senden"].firstMatch.tap()
		XCTAssertTrue(to.waitForNonExistence(timeout: 10), "The composer closes after sending")

		// The outbox shows in the sidebar while it holds a message, and goes when it went out.
		openMenu(app)
		let outbox = entry("Ausgang", in: app)
		XCTAssertTrue(outbox.waitForNonExistence(timeout: 180), "The message with the large file went out")
		capture("41-outbox-empty")

		// On the server the sent message carries the file as a link, and its text the link's address.
		let (status, login) = try fixtureRequest("/api/app/login", method: "POST", body: ["email": "ben@links.example.test", "password": password, "deviceName": "Walk-through"])
		XCTAssertEqual(status, 200)
		let token = try XCTUnwrap((login as? [String: Any])?["token"] as? String)
		let (_, list) = try fixtureRequest("/api/messages?status=sent", session: token)
		let sent = try XCTUnwrap(((list as? [String: Any])?["messages"] as? [[String: Any]])?.first { $0["subject"] as? String == "Großer Anhang" }, "The sent message")
		let (_, detail) = try fixtureRequest("/api/messages/\(try XCTUnwrap(sent["id"] as? String))", session: token)
		let message = try XCTUnwrap(detail as? [String: Any])
		let link = try XCTUnwrap(message["sharedLink"] as? [String: Any], "The message has a download link")
		XCTAssertEqual((link["files"] as? [[String: Any]])?.first?["filename"] as? String, "Datei-20MB.bin")
		let body = try XCTUnwrap(message["body"] as? [String: Any])
		XCTAssertTrue(((body["htmlBody"] as? String) ?? (body["textBody"] as? String) ?? "").contains("/d/"), "The text carries the link")

		// A 300 MB file goes the same way. That it is copied without being held in memory is
		// asserted by ComposeModelLargeFileTests, which can measure it.
		app.buttons["Verfassen"].firstMatch.tap()
		expect(app.textFields["compose.to"], "A new message")
		app.buttons["Anhängen"].firstMatch.tap()
		app.buttons["Datei"].firstMatch.tap()
		expect(app.staticTexts["Datei-300MB.bin"].firstMatch, "The 300 MB file as an attachment")
		capture("42-compose-300mb")
		app.buttons["Abbrechen"].firstMatch.tap()
		// The dialog's choice, not the bin in the composer's bar, which has the same name.
		let dialog = app.sheets.firstMatch
		expect(dialog, "The question whether to keep the message")
		dialog.buttons["Verwerfen"].tap()
		XCTAssertTrue(app.textFields["compose.to"].waitForNonExistence(timeout: 10), "The composer closes")
	}
}
