import Foundation

/// How a reply or a forward is put together. A port of the web's rules in
/// `src/components/message-actions/utils.ts`, so both write the same mail.
public enum ReplyBuilder {
	/// The few words a quote carries, in the user's language.
	public struct Phrases: Sendable {
		public var wrote: @Sendable (_ when: String, _ sender: String) -> String
		public var earlier: String
		public var forwarded: String
		public var from: String
		public var date: String
		public var subject: String
		public var to: String
		public var noSubject: String

		public static let english = Phrases(wrote: { "On \($0), \($1) wrote:" }, earlier: "an earlier date", forwarded: "Forwarded message",
		                                    from: "From", date: "Date", subject: "Subject", to: "To", noSubject: "(no subject)")
		public static let german = Phrases(wrote: { "Am \($0) schrieb \($1):" }, earlier: "einem früheren Datum", forwarded: "Weitergeleitete Nachricht",
		                                   from: "Von", date: "Datum", subject: "Betreff", to: "An", noSubject: "(kein Betreff)")
	}

	public static func replySubject(_ subject: String?) -> String {
		let trimmed = (subject ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
		if trimmed.isEmpty { return "Re:" }
		return trimmed.lowercased().hasPrefix("re:") ? trimmed : "Re: \(trimmed)"
	}

	public static func forwardSubject(_ subject: String?) -> String {
		let trimmed = (subject ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
		if trimmed.isEmpty { return "Fwd:" }
		let lowered = trimmed.lowercased()
		return lowered.hasPrefix("fwd:") || lowered.hasPrefix("fw:") ? trimmed : "Fwd: \(trimmed)"
	}

	/// Who a reply goes to. A plain reply answers the sender, or the Reply-To addresses when the
	/// message names any; reply-all keeps everyone else, minus the user's own addresses. A reply
	/// to a sent message goes to its original recipients.
	public static func recipients(for message: MessageRow, ownAddresses: [String], all: Bool) -> (to: [String], cc: [String]) {
		let own = Set(ownAddresses.map { $0.lowercased() })
		var seen: Set<String> = []
		func unique(_ header: String?) -> [String] {
			MailAddress.list(header ?? "").compactMap { entry in
				let key = entry.address.lowercased()
				guard !key.isEmpty, !own.contains(key), seen.insert(key).inserted else { return nil }
				return entry.name.map { "\($0) <\(entry.address)>" } ?? entry.address
			}
		}
		if message.direction == "outbound" {
			let to = unique(message.toAddr)
			return (to, all ? unique(message.ccAddr) : [])
		}
		let replyTo = unique(message.replyTo)
		let to = replyTo.isEmpty ? unique(message.fromAddr) : replyTo
		guard all else { return (to, []) }
		return (to, unique(message.toAddr) + unique(message.ccAddr))
	}

	/// Reply-all is only worth offering when it reaches someone a plain reply would not.
	public static func hasAdditionalRecipients(_ message: MessageRow, ownAddresses: [String]) -> Bool {
		let all = recipients(for: message, ownAddresses: ownAddresses, all: true)
		let single = recipients(for: message, ownAddresses: ownAddresses, all: false)
		return all.to.count + all.cc.count > single.to.count + single.cc.count
	}

	/// The headers that file a reply in the same conversation on both sides.
	public static func threading(for message: MessageRow) -> (inReplyTo: String?, references: String?, threadId: String?) {
		func bare(_ id: String) -> String { id.trimmingCharacters(in: CharacterSet(charactersIn: "<>")) }
		let parent = message.providerMessageId.map { bare($0.trimmingCharacters(in: .whitespacesAndNewlines)) }.flatMap { $0.isEmpty ? nil : $0 }
		var chain = (message.references ?? "").split(whereSeparator: \.isWhitespace).map { bare(String($0)) }.filter { !$0.isEmpty }
		if let parent, !chain.contains(parent) { chain.append(parent) }
		return (parent, chain.isEmpty ? nil : chain.joined(separator: " "), message.threadId ?? parent)
	}

	private static let quoteStyle = "margin:0 0 0 0;border-left:1px solid #ccc;padding-left:1ex;opacity:0.6"

	/// The original as it may be sent on: its HTML without anything active, or its text. Its download block is
	/// left out, so its link does not reach the new recipients and still ends when the sender ends it.
	private static func original(text: String?, html: String?) -> String? {
		if let html, !html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
			var blocked = false
			return MailHTML.sanitize(withoutLinkBlock(html: html), allowRemote: true, inlineImages: [:], blocked: &blocked)
		}
		guard let text = text.map(withoutLinkBlock(text:)), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
		return MailHTML.escape(text).replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\n", with: "<br>")
	}

	/// The download block's lines in a text body, in German and English: its marker lines, the intro around
	/// its date, and the label before its link. A port of `src/lib/email/link-block-utils.ts`, so change both together.
	private struct LinkBlockCopy {
		let start: String, end: String, introPrefix: String, introSuffix: String, action: String
	}

	private static let linkBlockCopies = [
		LinkBlockCopy(start: "---------- Download-Links ----------", end: "---------- Ende der Download-Links ----------",
		              introPrefix: "Diese Dateien können bis zum ", introSuffix: " heruntergeladen werden:", action: "Dateien herunterladen: "),
		LinkBlockCopy(start: "---------- Download links ----------", end: "---------- End of download links ----------",
		              introPrefix: "These files can be downloaded until ", introSuffix: ":", action: "Download files: "),
	]

	private static let linksAttribute = "data-mailflare-links"

	/// An HTML body without its download block: each element that carries the attribute `data-mailflare-links`
	/// itself, with everything in it. A class, a value or text naming it does not count.
	static func withoutLinkBlock(html: String) -> String {
		guard html.lowercased().contains(linksAttribute) else { return html }
		var result = ""
		var from = html.startIndex
		var searchFrom = html.startIndex
		while searchFrom < html.endIndex, let tag = html[searchFrom...].firstMatch(of: /<([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/) {
			searchFrom = tag.range.upperBound
			guard hasLinksAttribute(tag.output.2), let end = elementEnd(in: html, name: String(tag.output.1), after: tag.range.upperBound) else { continue }
			result += html[from..<tag.range.lowerBound]
			from = end
			searchFrom = end
		}
		return result + html[from...]
	}

	/// Whether the attributes of a tag name `data-mailflare-links` itself; a value never counts as a name.
	private static func hasLinksAttribute(_ attributes: Substring) -> Bool {
		attributes.matches(of: /([^\s"'>\/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/).contains { $0.output.1.lowercased() == linksAttribute }
	}

	/// Where the element opened before `start` ends, after its matching closing tag; nil when it is never closed.
	private static func elementEnd(in html: String, name: String, after start: String.Index) -> String.Index? {
		guard let tags = try? Regex("<(/?)\(name)\\b[^>]*>").ignoresCase() else { return nil }
		var depth = 1
		for match in html[start...].matches(of: tags) {
			depth += (match.output[1].substring?.isEmpty ?? true) ? 1 : -1
			if depth == 0 { return match.range.upperBound }
		}
		return nil
	}

	/// A line without the ">" of a program that quoted it, and without surrounding space.
	private static func unquoted(_ line: String) -> String {
		line.replacing(/^(?:>[ \t]?)*/, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
	}

	/// Whether `line` is one of the block's own lines in that language: its intro, a file, or its link (true).
	private static func linkBlockLine(_ line: String, _ copy: LinkBlockCopy) -> Bool? {
		if line.count > copy.introPrefix.count + copy.introSuffix.count, line.hasPrefix(copy.introPrefix), line.hasSuffix(copy.introSuffix) { return false }
		// A separator another program left in a file name (U+2028, a carriage return) does not end its line.
		if line.wholeMatch(of: /- .+ \(\d[\d.,]* MB\)/.dotMatchesNewlines()) != nil { return false }
		if line.hasPrefix(copy.action), line.count > copy.action.count, !line.dropFirst(copy.action.count).contains(where: \.isWhitespace) { return true }
		return nil
	}

	/// The index of the end marker of a block that starts at `start`: its start marker, then only its own lines
	/// (with its link among them), then its end marker. Nil when it is not such a block, also when another start
	/// marker comes first.
	private static func linkBlockEnd(_ lines: [String], from start: Int) -> Int? {
		guard let copy = linkBlockCopies.first(where: { $0.start == unquoted(lines[start]) }) else { return nil }
		var linked = false
		for index in (start + 1)..<lines.count {
			let line = unquoted(lines[index])
			if line == copy.end { return linked ? index : nil }
			guard !linkBlockCopies.contains(where: { $0.start == line }), let isLink = linkBlockLine(line, copy) else { return nil }
			if isLink { linked = true }
		}
		return nil
	}

	/// A text body without its download block. Only a whole block goes: start marker, its own lines, end marker,
	/// with the blank lines just above it; a block another program quoted with ">" goes too. When another start
	/// marker comes before the end, the block is looked for from that later one, and the lines before it stay.
	static func withoutLinkBlock(text: String) -> String {
		let lines = text.components(separatedBy: "\n")
		var kept: [String] = []
		var index = 0
		while index < lines.count {
			if let end = linkBlockEnd(lines, from: index) {
				while let last = kept.last, unquoted(last).isEmpty { kept.removeLast() }
				index = end
				// Nothing above it: the blank lines that followed it go too.
				if kept.isEmpty { while index + 1 < lines.count, unquoted(lines[index + 1]).isEmpty { index += 1 } }
			} else {
				kept.append(lines[index])
			}
			index += 1
		}
		return kept.joined(separator: "\n")
	}

	/// The folded quote under a reply: the line every mail program recognises, then the original.
	public static func replyQuoteHTML(sender: String, sentAt: String?, text: String?, html: String?, phrases: Phrases) -> String? {
		guard let original = original(text: text, html: html) else { return nil }
		let line = MailHTML.escape(phrases.wrote(sentAt ?? phrases.earlier, sender))
		return "\(QuoteSplitter.marker)<div style=\"margin-top:1.4em\">\(line)</div><blockquote style=\"\(quoteStyle)\">\(original)</blockquote></div>"
	}

	/// A forwarded message: the header block mail programs put above it, then the original, folded.
	public static func forwardHTML(for message: MessageRow, sentAt: String, text: String?, html: String?, phrases: Phrases) -> String {
		var lines = ["\(phrases.from): \(message.fromAddr)", "\(phrases.date): \(sentAt)", "\(phrases.subject): \(message.subject ?? phrases.noSubject)", "\(phrases.to): \(message.toAddr)"]
		if let cc = message.ccAddr, !cc.isEmpty { lines.append("Cc: \(cc)") }
		let header = "<div>---------- \(phrases.forwarded) ---------<br>\(lines.map(MailHTML.escape).joined(separator: "<br>"))</div><br>"
		return "\(QuoteSplitter.marker)\(header)\(original(text: text, html: html) ?? "")</div>"
	}

	/// The text/plain part that goes out beside the HTML. A quote gets "> " before each of its lines, as the web
	/// composer writes it (`htmlToPlainText` in `src/components/compose/rich-text-utils.ts`), so the server puts a
	/// download block above the quote and its "wrote:" line, and text-only readers see what is quoted.
	public static func plainText(fromHTML html: String) -> String {
		var text = html.replacing(/<(style|script)\b[^>]*>[\s\S]*?<\/(style|script)\s*>/.ignoresCase(), with: "")
		// Innermost first: a quote's text, prefixed, takes its place as escaped HTML for the steps below.
		while let quote = text.firstMatch(of: /<blockquote\b[^>]*>((?:(?!<blockquote\b)[\s\S])*?)<\/blockquote\s*>/.ignoresCase()) {
			let quoted = plainText(fromHTML: String(quote.output.1)).components(separatedBy: "\n").map { "> \($0)" }.joined(separator: "\n")
			text.replaceSubrange(quote.range, with: "<div>\(MailHTML.escape(quoted).replacingOccurrences(of: "\n", with: "<br>"))</div>")
		}
		text = text.replacing(/<br\s*\/?>/.ignoresCase(), with: "\n")
		text = text.replacing(/<li\b[^>]*>/.ignoresCase(), with: "- ")
		text = text.replacing(/<\/(p|div|ul|ol|blockquote|h[1-6]|tr)\s*>/.ignoresCase(), with: "\n\n")
		text = text.replacing(/<\/li\s*>/.ignoresCase(), with: "\n")
		text = text.replacing(/<[^>]+>/, with: "")
		text = decodeEntities(text)
		text = text.replacing(/[ \t]+\n/, with: "\n").replacing(/\n{3,}/, with: "\n\n")
		return text.trimmingCharacters(in: .whitespacesAndNewlines)
	}

	static func decodeEntities(_ text: String) -> String {
		var result = text.replacing(/&#x([0-9a-fA-F]{1,6});/) { match in
			UInt32(match.output.1, radix: 16).flatMap(Unicode.Scalar.init).map { String(Character($0)) } ?? ""
		}
		result = result.replacing(/&#([0-9]{1,7});/) { match in
			UInt32(match.output.1).flatMap(Unicode.Scalar.init).map { String(Character($0)) } ?? ""
		}
		for (entity, character) in [("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&apos;", "'"), ("&amp;", "&")] {
			result = result.replacingOccurrences(of: entity, with: character)
		}
		return result
	}
}
