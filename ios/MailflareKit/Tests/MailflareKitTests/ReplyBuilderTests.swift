import Foundation
import Testing
@testable import MailflareKit

@Suite struct ReplyBuilderTests {
	private func message(direction: String = "inbound", from: String = "Anna Krüger <anna@example.org>", to: String = "me@example.test, Ben <ben@example.org>",
	                     cc: String? = "cleo@example.org, ME@example.test", replyTo: String? = nil, subject: String? = "Termin", messageId: String? = "<abc@example.org>",
	                     references: String? = "<first@example.org> <second@example.org>", thread: String? = "t1") -> MessageRow {
		var row = MessageRow(id: "m1", userId: "u", mailboxId: "box", direction: direction, providerMessageId: messageId, fromAddr: from, toAddr: to, ccAddr: cc,
		                     replyTo: replyTo, subject: subject, threadId: thread, createdAt: Date(timeIntervalSince1970: 1_795_000_000))
		row.references = references
		return row
	}

	private let own = ["me@example.test"]

	@Test func `subjects get their prefix once`() {
		#expect(ReplyBuilder.replySubject("Termin") == "Re: Termin")
		#expect(ReplyBuilder.replySubject("RE: Termin") == "RE: Termin")
		#expect(ReplyBuilder.replySubject("  ") == "Re:")
		#expect(ReplyBuilder.replySubject(nil) == "Re:")
		#expect(ReplyBuilder.forwardSubject("Termin") == "Fwd: Termin")
		#expect(ReplyBuilder.forwardSubject("Fw: Termin") == "Fw: Termin")
		#expect(ReplyBuilder.forwardSubject("fwd: Termin") == "fwd: Termin")
		#expect(ReplyBuilder.forwardSubject(nil) == "Fwd:")
	}

	@Test func `a reply answers the sender, reply-all keeps the others without the user's own addresses`() {
		let reply = ReplyBuilder.recipients(for: message(), ownAddresses: own, all: false)
		#expect(reply.to == ["Anna Krüger <anna@example.org>"])
		#expect(reply.cc.isEmpty)
		let all = ReplyBuilder.recipients(for: message(), ownAddresses: own, all: true)
		#expect(all.to == ["Anna Krüger <anna@example.org>"])
		#expect(all.cc == ["Ben <ben@example.org>", "cleo@example.org"])
	}

	@Test func `Reply-To wins over From, and a sent message is answered to its recipients`() {
		let list = ReplyBuilder.recipients(for: message(replyTo: "list@example.org"), ownAddresses: own, all: false)
		#expect(list.to == ["list@example.org"])
		let sent = ReplyBuilder.recipients(for: message(direction: "outbound", from: "me@example.test", to: "Ben <ben@example.org>", cc: "cleo@example.org"), ownAddresses: own, all: true)
		#expect(sent.to == ["Ben <ben@example.org>"])
		#expect(sent.cc == ["cleo@example.org"])
		#expect(ReplyBuilder.recipients(for: message(direction: "outbound", from: "me@example.test", to: "ben@example.org", cc: "cleo@example.org"), ownAddresses: own, all: false).cc.isEmpty)
	}

	@Test func `reply-all is only worth offering when it reaches someone else`() {
		#expect(ReplyBuilder.hasAdditionalRecipients(message(), ownAddresses: own))
		#expect(!ReplyBuilder.hasAdditionalRecipients(message(to: "me@example.test", cc: nil), ownAddresses: own))
	}

	@Test func `threading carries the parent and extends the chain`() {
		let threading = ReplyBuilder.threading(for: message())
		#expect(threading.inReplyTo == "abc@example.org")
		#expect(threading.references == "first@example.org second@example.org abc@example.org")
		#expect(threading.threadId == "t1")
		let bare = ReplyBuilder.threading(for: message(messageId: nil, references: nil, thread: nil))
		#expect(bare.inReplyTo == nil && bare.references == nil && bare.threadId == nil)
		#expect(ReplyBuilder.threading(for: message(references: "<abc@example.org>", thread: nil)).references == "abc@example.org", "the parent is not listed twice")
		#expect(ReplyBuilder.threading(for: message(thread: nil)).threadId == "abc@example.org")
	}

	@Test func `the quote under a reply is folded, names its author and is harmless`() throws {
		let quote = try #require(ReplyBuilder.replyQuoteHTML(sender: "Anna <anna@example.org>", sentAt: "Mi., 25. Nov. 2026, 10:00", text: nil,
		                                                     html: "<p onclick=\"x()\">Hallo</p><script>alert(1)</script>", phrases: .german))
		#expect(quote.hasPrefix(QuoteSplitter.marker))
		#expect(quote.contains("Am Mi., 25. Nov. 2026, 10:00 schrieb Anna &lt;anna@example.org&gt;:"))
		#expect(quote.contains("<blockquote"))
		#expect(quote.contains("<p>Hallo</p>"))
		#expect(!quote.contains("script") && !quote.contains("onclick"))
		#expect(QuoteSplitter.split(html: "<p>Antwort</p>" + quote).visible == "<p>Antwort</p>")
		let text = try #require(ReplyBuilder.replyQuoteHTML(sender: "anna@example.org", sentAt: nil, text: "Zeile 1\n<b>Zeile 2</b>", html: nil, phrases: .english))
		#expect(text.contains("On an earlier date, anna@example.org wrote:"))
		#expect(text.contains("Zeile 1<br>&lt;b&gt;Zeile 2&lt;/b&gt;"))
		#expect(ReplyBuilder.replyQuoteHTML(sender: "a@b.test", sentAt: nil, text: " ", html: nil, phrases: .english) == nil)
	}

	@Test func `a forward carries the header block of the original above it`() {
		let html = ReplyBuilder.forwardHTML(for: message(cc: "cleo@example.org"), sentAt: "25.11.2026", text: "Text", html: nil, phrases: .german)
		#expect(html.hasPrefix(QuoteSplitter.marker))
		#expect(html.contains("---------- Weitergeleitete Nachricht ---------"))
		#expect(html.contains("Von: Anna Krüger &lt;anna@example.org&gt;"))
		#expect(html.contains("Datum: 25.11.2026"))
		#expect(html.contains("Betreff: Termin"))
		#expect(html.contains("Cc: cleo@example.org"))
		#expect(html.contains("Text"))
	}

	@Test func `a reply or forward leaves the original's download block out of the quote`() throws {
		let url = "https://files.example.test/d/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
		let html = "<p>Hier ist das Video.</p><div data-mailflare-links=\"\"><p>Diese Dateien können bis zum 19. Januar 2027 heruntergeladen werden:</p><ul><li>Video.mp4 (60,0 MB)</li></ul><p><a href=\"\(url)\">Dateien herunterladen</a><br>\(url)</p></div>"
		let text = "Hier ist das Video.\n\n---------- Download links ----------\nThese files can be downloaded until January 19, 2027:\n- Video.mp4 (60.0 MB)\nDownload files: \(url)\n---------- End of download links ----------"
		let quotes = [
			try #require(ReplyBuilder.replyQuoteHTML(sender: "me@example.test", sentAt: nil, text: text, html: html, phrases: .german)),
			try #require(ReplyBuilder.replyQuoteHTML(sender: "me@example.test", sentAt: nil, text: text, html: nil, phrases: .english)),
			ReplyBuilder.forwardHTML(for: message(), sentAt: "25.11.2026", text: text, html: html, phrases: .german),
			ReplyBuilder.forwardHTML(for: message(), sentAt: "25.11.2026", text: text, html: nil, phrases: .english),
		]
		for quote in quotes {
			#expect(quote.contains("Hier ist das Video."))
			#expect(!quote.contains("files.example.test"), "the original's link is not quoted")
			#expect(!quote.contains("Video.mp4"))
		}
		let quoted = "Antwort\n\n> Vorher\n>\n> " + text.components(separatedBy: "\n").dropFirst(2).joined(separator: "\n> ") + "\n> Gruss"
		#expect(ReplyBuilder.withoutLinkBlock(text: quoted) == "Antwort\n\n> Vorher\n> Gruss")
		#expect(ReplyBuilder.withoutLinkBlock(text: "Download files: nothing to strip") == "Download files: nothing to strip")
	}

	@Test func `only an element carrying the exact attribute is the download block in HTML`() {
		let lookalikes = [
			"<div class=\"data-mailflare-links\">Keep 1</div>",
			"<div title=\"data-mailflare-links\">Keep 2</div>",
			"<div data-mailflare-links-extra=\"\">Keep 3</div>",
			"<div title=\"x data-mailflare-links=1\">Keep 4</div>",
			"<div class=data-mailflare-links>Keep 5</div>",
			"<p>data-mailflare-links</p>",
		]
		for html in lookalikes {
			#expect(ReplyBuilder.withoutLinkBlock(html: "<p>A</p>\(html)<p>B</p>") == "<p>A</p>\(html)<p>B</p>", "\(html)")
		}
		#expect(ReplyBuilder.withoutLinkBlock(html: "<p>A</p><DIV class=\"x\" DATA-MAILFLARE-LINKS><p>Alt</p></DIV><p>B</p>") == "<p>A</p><p>B</p>")
		#expect(ReplyBuilder.withoutLinkBlock(html: "<div title='a > b' data-mailflare-links=''><div>x</div><p>y</p></div><p>B</p>") == "<p>B</p>")
	}

	@Test func `only a whole download block goes from text, and a later start line begins it anew`() {
		let url = "https://files.example.test/d/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
		let en = "---------- Download links ----------\nThese files can be downloaded until January 19, 2027:\n- Video.mp4 (60.0 MB)\nDownload files: \(url)\n---------- End of download links ----------"
		let de = "---------- Download-Links ----------\nDiese Dateien können bis zum 19. Januar 2027 heruntergeladen werden:\n- Video.mp4 (60,0 MB)\nDateien herunterladen: \(url)\n---------- Ende der Download-Links ----------"
		let own = "Mein Text\n---------- Download links ----------\nIch schreibe hier selbst etwas.\n---------- End of download links ----------\nEnde"
		#expect(ReplyBuilder.withoutLinkBlock(text: own) == own, "words of the writer between marker lines stay")
		#expect(ReplyBuilder.withoutLinkBlock(text: "Hallo\n---------- Download links ----------\nmeine Zeile\n\(en)\nGruss") == "Hallo\n---------- Download links ----------\nmeine Zeile\nGruss")
		#expect(ReplyBuilder.withoutLinkBlock(text: "Hallo\n---------- Download-Links ----------\n\(en)") == "Hallo\n---------- Download-Links ----------")
		let noLink = en.components(separatedBy: "\n").filter { !$0.hasPrefix("Download files:") }.joined(separator: "\n")
		#expect(ReplyBuilder.withoutLinkBlock(text: noLink) == noLink, "a block without its link line is not a block")
		#expect(ReplyBuilder.withoutLinkBlock(text: "Vorher\n\n\(de)") == "Vorher")
		let wrongLanguage = "Vorher\n\n" + de.replacingOccurrences(of: "Dateien herunterladen:", with: "Download files:")
		#expect(ReplyBuilder.withoutLinkBlock(text: wrongLanguage) == wrongLanguage, "the lines belong to the language of the start line")
	}

	/// The server writes a separator or control character in a file name as a space (`tests/link-block.test.mjs`);
	/// a file line that still carries one, as another program may write it, belongs to the block too.
	@Test func `a file name with a line or paragraph separator does not keep the download block in a reply`() {
		let url = "https://files.example.test/d/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
		for name in ["Roh schnitt.mov", "Roh\u{2028}schnitt.mov", "Roh\u{2029}schnitt.mov", "Roh\rschnitt.mov", "Roh\u{85}schnitt.mov"] {
			let block = "---------- Download links ----------\nThese files can be downloaded until January 19, 2027:\n- \(name) (60.0 MB)\nDownload files: \(url)\n---------- End of download links ----------"
			#expect(ReplyBuilder.withoutLinkBlock(text: "Vorher\n\n\(block)") == "Vorher", "\(name.unicodeScalars.map { String($0.value, radix: 16) })")
		}
	}

	/// The text part of a reply written in the app, as it goes to the server. `tests/link-block.test.mjs` feeds this
	/// exact string to the server's link block placement; change both together.
	@Test func `a reply's text part quotes the original with ">" under its "wrote:" line`() throws {
		let quote = try #require(ReplyBuilder.replyQuoteHTML(sender: "Maya <maya@partner.test>", sentAt: "Fr., 18. Dez. 2026, 09:30", text: nil,
		                                                     html: "<p>Schickst du mir das Video?</p><blockquote><p>Frühere Frage</p></blockquote>", phrases: .german))
		let text = ReplyBuilder.plainText(fromHTML: "<p>Danke, hier ist es.</p>" + quote)
		#expect(text == "Danke, hier ist es.\n\nAm Fr., 18. Dez. 2026, 09:30 schrieb Maya <maya@partner.test>:\n\n> Schickst du mir das Video?\n>\n> > Frühere Frage")
		#expect(ReplyBuilder.plainText(fromHTML: "<blockquote>a &lt;b&gt;<br>c</blockquote>") == "> a <b>\n> c")
	}

	@Test func `plain text is derived from the HTML that is sent`() {
		#expect(ReplyBuilder.plainText(fromHTML: "<p>Hallo <b>Anna</b>,</p><p>Zeile&nbsp;2 &amp; mehr<br>Zeile 3</p><ul><li>eins</li><li>zwei</li></ul>") == "Hallo Anna,\n\nZeile 2 & mehr\nZeile 3\n\n- eins\n- zwei")
		#expect(ReplyBuilder.plainText(fromHTML: "<style>p{}</style><p>x</p><script>y</script>") == "x")
		#expect(ReplyBuilder.plainText(fromHTML: "<a href=\"https://example.org\">Link</a> &lt;tag&gt; &#228;&#x20AC;") == "Link <tag> ä€")
	}
}
