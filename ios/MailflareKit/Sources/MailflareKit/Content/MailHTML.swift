import Foundation

/// Turns the body of a message into a page the reader can show safely.
///
/// The reader's web view runs no JavaScript and cancels every navigation, and the page carries a
/// policy that loads nothing but inline styles and permitted images. Removing active content
/// here as well means the page is harmless even where one of those layers is missing.
public enum MailHTML {
	public struct Document: Equatable, Sendable {
		public var html: String
		/// True when the mail refers to pictures on the internet that were not loaded.
		public var blockedRemoteContent: Bool
		/// True when the message brings its own design, which the reader may show in its original colours.
		public var isHTML: Bool
	}

	/// - Parameter inlineImages: embedded pictures by content id, as `data:` URLs.
	public static func document(html: String?, text: String?, snippet: String?, allowRemoteContent: Bool, inlineImages: [String: String] = [:]) -> Document {
		var blocked = false
		var isHTML = false
		let body: String
		if let html, !html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
			isHTML = true
			// Wrapped in elements of the app's own that the message cannot close: a stray `</div>` would end a `div`.
			// They stand for the message's own `html` and `body`, which its style sheets are pointed at instead of the page's.
			var bodyAttributes: [String]? = []
			let content = sanitize(html, allowRemote: allowRemoteContent, inlineImages: inlineImages, blocked: &blocked, body: &bodyAttributes)
			body = "<\(wrapper) data-email-layout><\(([bodyWrapper] + (bodyAttributes ?? [])).joined(separator: " "))>\(content)</\(bodyWrapper)></\(wrapper)>"
		} else if let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
			body = "<div class=\"plain\">\(linkify(escape(text)))</div>"
		} else {
			body = "<div class=\"plain\">\(escape(snippet ?? ""))</div>"
		}
		return Document(html: page(body, allowRemote: allowRemoteContent), blockedRemoteContent: blocked, isHTML: isHTML)
	}

	/// The element that holds a message's own markup, so the page and `MailColors` can tell it apart.
	/// It stands for the message's `html` element.
	static let wrapper = "mailflare-message"
	/// The element that stands for the message's `body`, with the attributes the message gave it.
	static let bodyWrapper = "mailflare-body"

	public static func escape(_ text: String) -> String {
		text.replacingOccurrences(of: "&", with: "&amp;")
			.replacingOccurrences(of: "<", with: "&lt;")
			.replacingOccurrences(of: ">", with: "&gt;")
			.replacingOccurrences(of: "\"", with: "&quot;")
	}

	/// Makes web addresses in already escaped text tappable. A full stop or bracket that ends the sentence stays outside.
	static func linkify(_ escaped: String) -> String {
		escaped.replacing(/https?:\/\/[^\s<>"]+/) { match in
			var url = String(match.output)
			var tail = ""
			while let last = url.last, ".,;:!?)]".contains(last) {
				tail = String(last) + tail
				url.removeLast()
			}
			return "<a href=\"\(url)\">\(url)</a>\(tail)"
		}
	}

	private static func page(_ body: String, allowRemote: Bool) -> String {
		let images = allowRemote ? "data: https: http:" : "data:"
		return """
			<!DOCTYPE html>
			<html><head><meta charset="utf-8">
			<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src \(images); style-src 'unsafe-inline'; font-src 'none'; script-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'">
			<meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no">
			<style>
			:root { color-scheme: light dark; }
			html, body { margin: 0; padding: 0; }
			/* The page itself stays clear whatever a message's style sheet says about every element. */
			html:root, html:root > body { background: none !important; }
			/* The app's own text and link colours (`Theme.foreground`, `Theme.primary`), so a plain message reads like the screen around it. */
			body { font: -apple-system-body; font-family: -apple-system, system-ui, sans-serif; line-height: 1.4; padding: 0 16px 16px; color: #202124; overflow-wrap: break-word; -webkit-text-size-adjust: 100%; }
			img, video { max-width: 100%; height: auto; }
			table { max-width: 100%; }
			pre { white-space: pre-wrap; }
			blockquote { margin: 0 0 0 4px; padding-left: 12px; border-left: 3px solid color-mix(in srgb, currentColor 30%, transparent); }
			a { color: #0B57D0; }
			@media (prefers-color-scheme: dark) {
				body { color: #E8EAED; padding-top: 8px; }
				a { color: #8AB4F8; }
				/* A message is designed for white paper and often paints white boxes of its own while it leaves
				   their text at the default colour, which light text would make invisible. In the dark it stands
				   on white paper, readable as sent, until the app's script (`MailColors`) has adapted its colours
				   and marked the page; then the paper goes. The paper reaches 8px beyond the text, drawn as a
				   shadow so that the text keeps its place. */
				mailflare-message { color: #202124; background: #fff; color-scheme: light; box-shadow: 0 0 0 8px #fff; border-radius: 1px; }
				:where(mailflare-message) a { color: #0B57D0; }
				html.adapted mailflare-message { color: #E8EAED; background: transparent; color-scheme: dark; box-shadow: none; }
			}
			.plain { white-space: pre-wrap; }
			mailflare-message, mailflare-body { display: block; }
			</style></head><body>\(body)</body></html>
			"""
	}

	/// Elements dropped together with what they contain. Drawings and formulas are among them:
	/// a browser reads what is inside them by rules of their own.
	private static let removedWithContent: Set<String> = ["script", "iframe", "object", "noscript", "title", "applet", "frameset", "audio", "video", "textarea", "select", "button", "svg", "math", "template", "xmp", "plaintext", "noembed", "noframes"]
	/// Elements whose tags are dropped while their content stays.
	private static let removedTags: Set<String> = ["form", "input", "meta", "link", "base", "html", "head", "body", "option", "source", "track", "embed", "frame", "param"]
	/// The only elements whose `href` leads somewhere when tapped. Anywhere else it would load something.
	private static let linkElements: Set<String> = ["a", "area"]

	private typealias Scalar = Unicode.Scalar

	private static func isSpace(_ scalar: Scalar) -> Bool {
		scalar == " " || scalar == "\t" || scalar == "\n" || scalar == "\r" || scalar == "\u{0C}"
	}

	private static func isASCIILetter(_ scalar: Scalar) -> Bool {
		(scalar >= "a" && scalar <= "z") || (scalar >= "A" && scalar <= "Z")
	}

	private static func text(_ scalars: ArraySlice<Scalar>) -> String {
		String(String.UnicodeScalarView(scalars))
	}

	/// Walks the markup tag by tag and writes back only what is harmless. It reads code points,
	/// as a browser's tokenizer does, so an accent placed after a quote or a bracket cannot hide
	/// it. Text between tags is never touched.
	/// The message's markup without anything active, as it may be sent on in a quote.
	static func sanitize(_ source: String, allowRemote: Bool, inlineImages: [String: String], blocked: inout Bool) -> String {
		var reader: [String]?
		return sanitize(source, allowRemote: allowRemote, inlineImages: inlineImages, blocked: &blocked, body: &reader)
	}

	/// - Parameter body: for the reader, receives the attributes of the message's own `body`, to be put
	///   on the page's stand-in for it, and its style sheets are pointed at that stand-in. Nil for a quote.
	static func sanitize(_ source: String, allowRemote: Bool, inlineImages: [String: String], blocked: inout Bool, body: inout [String]?) -> String {
		let scalars = Array(source.unicodeScalars)
		var output = ""
		var index = 0
		var skipping: String?

		// Pictures: embedded ones are shown, pictures from the internet only when allowed.
		func resource(_ value: String) -> String? {
			let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
			let lowered = trimmed.lowercased()
			if lowered.hasPrefix("data:image/") && !lowered.hasPrefix("data:image/svg") { return trimmed }
			if lowered.hasPrefix("cid:") { return inlineImages[String(trimmed.dropFirst(4))] }
			if lowered.hasPrefix("https://") || lowered.hasPrefix("http://") || lowered.hasPrefix("//") {
				if allowRemote { return lowered.hasPrefix("//") ? "https:\(trimmed)" : trimmed }
				blocked = true
			}
			return nil
		}

		// Style sheets may not pull in others, their pictures follow the same rule as any picture,
		// and whatever they contain cannot be read as markup.
		func css(_ text: String, sheet: Bool = false) -> String {
			var css = text.replacing(/@import[^;]*;?/.ignoresCase(), with: "")
			css = css.replacing(/url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\)/.ignoresCase()) { match in
				let inner = unquote(String(match.output.dropFirst(4).dropLast()).trimmingCharacters(in: .whitespaces))
				guard let allowed = resource(inner) else { return "none" }
				return "url(\"\(allowed.replacingOccurrences(of: "\"", with: "%22"))\")"
			}
			// In a sheet only `<` could end the element early; `>` is a child selector there and stays.
			css = css.replacing(/expression\s*\(/.ignoresCase(), with: "(").replacingOccurrences(of: "<", with: "\\3C ")
			return sheet ? css : css.replacingOccurrences(of: ">", with: "\\3E ")
		}

		func filtered(_ element: String, _ name: String, _ value: String?) -> String? {
			guard name.wholeMatch(of: /[a-z_:][a-z0-9_:.\-]*/) != nil, !name.hasPrefix("on") else { return nil }
			// The mark of the page's own wrapper, which the colours script looks for.
			guard name != "data-email-layout" else { return nil }
			guard let value else { return name }
			switch name {
			case "srcset", "ping", "data-src", "action", "formaction", "srcdoc", "http-equiv":
				if name == "srcset" || name == "data-src", value.lowercased().contains("http"), !allowRemote { blocked = true }
				return nil
			case "href", "xlink:href":
				// Links may lead to web pages, mail addresses, phone numbers and places in the mail itself.
				guard linkElements.contains(element) else { return nil }
				let scheme = String(String.UnicodeScalarView(value.lowercased().unicodeScalars.filter { $0.value > 32 && $0.properties.generalCategory != .format }))
				let allowed = ["https://", "http://", "mailto:", "tel:", "#"].contains { scheme.hasPrefix($0) }
				return "\(name)=\"\(allowed ? attribute(value) : "#")\""
			case "src", "background", "poster":
				return resource(value).map { "\(name)=\"\(attribute($0))\"" }
			case "style":
				return "style=\"\(attribute(css(value)))\""
			default:
				return "\(name)=\"\(attribute(value))\""
			}
		}

		// The body's old presentational attributes only work on a real `body`, so they become its style.
		var bodyFound = false
		func bodyAttributes(_ attributes: [(name: String, value: String?)]) -> [String] {
			var style: [String] = []
			var kept: [String] = []
			for (name, value) in attributes {
				guard let value else { continue }
				let plain = value.trimmingCharacters(in: .whitespaces)
				let color = plain.wholeMatch(of: /#?[0-9a-zA-Z]{3,20}/) != nil
				switch name {
				case "bgcolor" where color: style.append("background-color:\(plain)")
				case "text" where color: style.append("color:\(plain)")
				case "background":
					if let image = resource(value) { style.append("background-image:url(\"\(image.replacingOccurrences(of: "\"", with: "%22"))\")") }
				case "topmargin", "bottommargin", "leftmargin", "rightmargin":
					if plain.wholeMatch(of: /[0-9]{1,4}/) != nil { style.append("margin-\(name.dropLast(6)):\(plain)px") }
				case "style": style.insert(css(value), at: 0)
				case "class", "id", "dir", "lang":
					if let attribute = filtered("div", name, value) { kept.append(attribute) }
				default: continue
				}
			}
			let joined = style.filter { !$0.isEmpty }.joined(separator: ";")
			return kept + (joined.isEmpty ? [] : ["style=\"\(attribute(joined))\""])
		}

		while index < scalars.count {
			guard scalars[index] == "<" else {
				let start = index
				while index < scalars.count, scalars[index] != "<" { index += 1 }
				if skipping == nil { output.append(text(scalars[start..<index])) }
				continue
			}
			// A comment is dropped whole; one that never ends takes the rest with it.
			if scalars[index...].starts(with: Array("<!--".unicodeScalars)) {
				index = end(of: "-->", in: scalars, from: index + 4) ?? scalars.count
				continue
			}
			guard index + 1 < scalars.count, isASCIILetter(scalars[index + 1]) || scalars[index + 1] == "/" || scalars[index + 1] == "!" || scalars[index + 1] == "?" else {
				if skipping == nil { output.append("&lt;") }
				index += 1
				continue
			}
			// Read the tag as a browser does: a name, then attributes whose values may be quoted.
			var cursor = index + 1
			let closing = scalars[cursor] == "/"
			if closing { cursor += 1 }
			let nameStart = cursor
			while cursor < scalars.count, !isSpace(scalars[cursor]), scalars[cursor] != ">", scalars[cursor] != "/" { cursor += 1 }
			let name = text(scalars[nameStart..<cursor]).lowercased()
			var attributes: [(name: String, value: String?)] = []
			var terminated = false
			while cursor < scalars.count {
				let scalar = scalars[cursor]
				if scalar == ">" { terminated = true; cursor += 1; break }
				if isSpace(scalar) || scalar == "/" { cursor += 1; continue }
				let attributeStart = cursor
				while cursor < scalars.count, !isSpace(scalars[cursor]), scalars[cursor] != "=", scalars[cursor] != ">", scalars[cursor] != "/" { cursor += 1 }
				// A stray "=" would otherwise never be consumed.
				if cursor == attributeStart { cursor += 1; continue }
				let attributeName = text(scalars[attributeStart..<cursor]).lowercased()
				var lookahead = cursor
				while lookahead < scalars.count, isSpace(scalars[lookahead]) { lookahead += 1 }
				var value: String?
				if lookahead < scalars.count, scalars[lookahead] == "=" {
					cursor = lookahead + 1
					while cursor < scalars.count, isSpace(scalars[cursor]) { cursor += 1 }
					if cursor < scalars.count, scalars[cursor] == "\"" || scalars[cursor] == "'" {
						let quote = scalars[cursor]
						let valueStart = cursor + 1
						cursor = valueStart
						while cursor < scalars.count, scalars[cursor] != quote { cursor += 1 }
						value = text(scalars[valueStart..<min(cursor, scalars.count)])
						cursor = min(cursor + 1, scalars.count)
					} else {
						let valueStart = cursor
						while cursor < scalars.count, !isSpace(scalars[cursor]), scalars[cursor] != ">" { cursor += 1 }
						value = text(scalars[valueStart..<cursor])
					}
				}
				attributes.append((attributeName, value))
			}
			index = cursor
			// A tag that never closes is not markup a mail client should guess at.
			guard terminated else { break }

			if let waiting = skipping {
				if closing, name == waiting { skipping = nil }
				continue
			}
			guard name.wholeMatch(of: /[a-z][a-z0-9:\-]*/) != nil else { continue }
			if removedWithContent.contains(name) {
				if !closing { skipping = name }
				continue
			}
			if body != nil, name == "body", !closing, !bodyFound {
				bodyFound = true
				body = bodyAttributes(attributes)
				if let link = attributes.first(where: { $0.name == "link" })?.value, link.wholeMatch(of: /#[0-9a-fA-F]{3,8}/) != nil {
					output.append("<style>\(bodyWrapper) a:link{color:\(link)}</style>")
				}
				continue
			}
			if removedTags.contains(name) || name == wrapper || name == bodyWrapper { continue }
			if name == "style", !closing {
				// The sheet is text up to its closing tag, not markup.
				let close = start(of: "</style", in: scalars, from: index) ?? scalars.count
				let sheet = text(scalars[index..<close])
				output.append("<style>\(css(body != nil ? scopeSelectors(sheet) : sheet, sheet: true))</style>")
				index = end(of: ">", in: scalars, from: close) ?? scalars.count
				continue
			}
			let kept = attributes.compactMap { filtered(name, $0.name, $0.value) }
			output.append(closing ? "</\(name)>" : "<\(([name] + kept).joined(separator: " "))>")
		}
		return output
	}

	/// At-rules whose block holds rules again, rather than declarations.
	private static let groupingRules: Set<String> = ["media", "supports", "container", "layer", "document", "-moz-document", "scope", "starting-style"]

	/// Points a message's style sheet at the page's stand-ins for its own `html` and `body`, as the web's
	/// reader does (`transformCss` in `src/lib/email/html.ts`). Left alone, `body { background: #fff }`
	/// would paint the whole page, also under the text the dark adaptation has made light.
	static func scopeSelectors(_ sheet: String) -> String {
		let scalars = Array(sheet.unicodeScalars)
		var output = String.UnicodeScalarView()
		var prelude = String.UnicodeScalarView()
		// One entry per open block: true where the block holds rules, false where it holds declarations.
		var blocks: [Bool] = []
		var index = 0
		func holdsRules() -> Bool { blocks.last ?? true }
		func append(_ scalar: Scalar) { if holdsRules() { prelude.append(scalar) } else { output.append(scalar) } }
		func atRule(_ text: String) -> String? {
			let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
			guard trimmed.hasPrefix("@") else { return nil }
			return String(trimmed.dropFirst().prefix { !isSpace($0.unicodeScalars.first!) && $0 != "(" && $0 != "{" }).lowercased()
		}
		while index < scalars.count {
			let scalar = scalars[index]
			if scalar == "/", index + 1 < scalars.count, scalars[index + 1] == "*" {
				let close = end(of: "*/", in: scalars, from: index + 2) ?? scalars.count
				scalars[index..<close].forEach(append)
				index = close
				continue
			}
			if scalar == "\\" {
				scalars[index..<min(index + 2, scalars.count)].forEach(append)
				index += 2
				continue
			}
			if scalar == "\"" || scalar == "'" {
				var close = index + 1
				while close < scalars.count, scalars[close] != scalar, scalars[close] != "\n" { close += scalars[close] == "\\" ? 2 : 1 }
				close = min(close + 1, scalars.count)
				scalars[index..<close].forEach(append)
				index = close
				continue
			}
			index += 1
			switch scalar {
			case "{" where holdsRules():
				let text = String(prelude)
				let name = atRule(text)
				output.append(contentsOf: (name == nil ? scopedSelector(text) : text).unicodeScalars)
				output.append(scalar)
				prelude = String.UnicodeScalarView()
				blocks.append(name.map { groupingRules.contains($0) } ?? false)
			case "{":
				output.append(scalar)
				blocks.append(false)
			case "}":
				output.append(contentsOf: prelude)
				prelude = String.UnicodeScalarView()
				output.append(scalar)
				if !blocks.isEmpty { blocks.removeLast() }
			case ";" where holdsRules():
				output.append(contentsOf: prelude)
				prelude = String.UnicodeScalarView()
				output.append(scalar)
			default:
				append(scalar)
			}
		}
		output.append(contentsOf: prelude)
		return String(output)
	}

	/// Replaces `html`, `:root` and `body` where they name an element in a selector list,
	/// not where they are part of a class, an id, an attribute or a string.
	private static func scopedSelector(_ selector: String) -> String {
		let scalars = Array(selector.unicodeScalars)
		var output = String.UnicodeScalarView()
		var index = 0
		var bracket = 0
		func isName(_ scalar: Scalar) -> Bool { isASCIILetter(scalar) || (scalar >= "0" && scalar <= "9") || scalar == "-" || scalar == "_" || scalar.value > 0x7F || scalar == "\\" }
		while index < scalars.count {
			let scalar = scalars[index]
			if scalar == "\"" || scalar == "'" {
				var close = index + 1
				while close < scalars.count, scalars[close] != scalar { close += scalars[close] == "\\" ? 2 : 1 }
				close = min(close + 1, scalars.count)
				output.append(contentsOf: scalars[index..<close])
				index = close
				continue
			}
			if scalar == "[" { bracket += 1 } else if scalar == "]" { bracket = max(0, bracket - 1) }
			guard bracket == 0, isASCIILetter(scalar) else {
				output.append(scalar)
				index += 1
				if scalar == "\\", index < scalars.count { output.append(scalars[index]); index += 1 }
				continue
			}
			var stop = index
			while stop < scalars.count, isName(scalars[stop]) { stop += 1 }
			let name = text(scalars[index..<stop])
			let before = index > 0 ? scalars[index - 1] : " "
			let pseudo = before == ":" && !(index > 1 && scalars[index - 2] == ":")
			let lowered = name.lowercased()
			if pseudo, lowered == "root" {
				output.removeLast()
				output.append(contentsOf: wrapper.unicodeScalars)
			} else if !isName(before), before != ".", before != "#", before != ":", before != "@", lowered == "html" || lowered == "body" {
				output.append(contentsOf: (lowered == "html" ? wrapper : bodyWrapper).unicodeScalars)
			} else {
				output.append(contentsOf: scalars[index..<stop])
			}
			index = stop
		}
		return String(output)
	}

	/// Where `needle` (ASCII) begins at or after `from`, compared without regard to case.
	private static func start(of needle: String, in scalars: [Scalar], from: Int) -> Int? {
		let wanted = Array(needle.lowercased().unicodeScalars)
		guard !wanted.isEmpty, scalars.count >= wanted.count, from <= scalars.count - wanted.count else { return nil }
		var index = from
		while index <= scalars.count - wanted.count {
			var matches = true
			for offset in 0..<wanted.count {
				let scalar = scalars[index + offset]
				let lowered = (scalar >= "A" && scalar <= "Z") ? Scalar(scalar.value + 32)! : scalar
				if lowered != wanted[offset] { matches = false; break }
			}
			if matches { return index }
			index += 1
		}
		return nil
	}

	private static func end(of needle: String, in scalars: [Scalar], from: Int) -> Int? {
		start(of: needle, in: scalars, from: from).map { $0 + needle.unicodeScalars.count }
	}

	private static func unquote(_ value: String) -> String {
		guard value.count >= 2, let first = value.first, first == "\"" || first == "'", value.last == first else { return value }
		return String(value.dropFirst().dropLast())
	}

	/// For putting a value back between double quotes. Entities the sender wrote stay as they are.
	private static func attribute(_ value: String) -> String {
		value.replacingOccurrences(of: "\"", with: "&quot;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
	}
}
