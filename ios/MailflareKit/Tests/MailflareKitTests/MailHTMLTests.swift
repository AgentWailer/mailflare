import Foundation
import Testing
@testable import MailflareKit

@Suite struct MailHTMLTests {
	private func render(_ html: String?, text: String? = nil, remote: Bool = false, inline: [String: String] = [:]) -> MailHTML.Document {
		MailHTML.document(html: html, text: text, snippet: "Snippet", allowRemoteContent: remote, inlineImages: inline)
	}

	@Test func `scripts, frames, forms and other active content are removed`() {
		let page = render("""
			<p onclick="steal()" ONMOUSEOVER = 'x()'>Hello</p><script>alert(1)</script><SCRIPT src="https://evil.example/x.js"></SCRIPT>
			<iframe src="https://evil.example"></iframe><object data="x"></object><embed src="x">
			<form action="https://evil.example"><input name="password"><button>Send</button></form>
			<meta http-equiv="refresh" content="0;url=https://evil.example"><link rel="stylesheet" href="https://evil.example/a.css"><base href="https://evil.example/">
			<scr<script>ipt>alert(2)</scr</script>ipt>
			""").html
		let lowered = page.lowercased()
		for forbidden in ["<script", "<iframe", "<object", "<embed", "<form", "<input", "<button", "http-equiv=\"refresh\"", "<link", "<base", "onclick", "onmouseover", "alert(1)"] {
			#expect(!lowered.contains(forbidden), "\(forbidden) survived")
		}
		#expect(page.contains("Hello"))
	}

	@Test func `a message's own markup stands in one wrapper that the message cannot close or imitate`() {
		let document = render(#"<div>Before</div></div></mailflare-message><mailflare-message data-email-layout><p data-email-layout style="color:red">After</p>"#)
		#expect(document.isHTML)
		let page = document.html
		#expect(page.components(separatedBy: "<mailflare-message").count == 2, "only the page's own wrapper opens")
		#expect(page.components(separatedBy: "</mailflare-message>").count == 2, "only the page's own wrapper closes")
		#expect(page.components(separatedBy: "data-email-layout").count == 2, "only the wrapper is marked")
		let wrapper = page.range(of: "<mailflare-message data-email-layout>")!
		let after = page.range(of: "After")!
		let close = page.range(of: "</mailflare-message>")!
		#expect(wrapper.upperBound < after.lowerBound && after.upperBound < close.lowerBound)
		// Text alone is not a design of its own: it follows the screen and offers no original colours.
		let plain = render(nil, text: "Hello")
		#expect(!plain.isHTML)
		#expect(!plain.html.contains("<mailflare-message"))
	}

	@Test func `attributes are found however they are separated, as a browser finds them`() {
		let page = render("""
			<img/onerror=alert(1) src=x><svg/onload=alert(2)><p title="a"onclick="alert(3)">x</p><p title='b'onmouseover=alert(4)>y</p>
			<a/href="javascript:alert(5)">z</a><a title="t"href='javascript:alert(6)'>w</a><img alt="i"src="https://track.example/p.gif">
			<img/src="https://track.example/q.gif"><div\nonclick=alert(7)>n</div><div\tONCLICK\t=\t"alert(8)">t</div>
			""").html.lowercased()
		for forbidden in ["onerror", "onload", "onclick", "onmouseover", "javascript:", "track.example"] {
			#expect(!page.contains(forbidden), "\(forbidden) survived")
		}
	}

	@Test func `drawings and formulas, whose content a browser reads by other rules, are dropped whole`() {
		let page = render("""
			<p>Before</p><svg><style><img src=x onerror=alert(1)></style><image href="https://track.example/p.gif"/><use xlink:href="https://track.example/s.svg#a"/></svg>
			<math><style><img src=https://track.example/m.gif></style></math><p>After</p>
			""").html.lowercased()
		for forbidden in ["<svg", "<math", "<img", "<image", "<use", "onerror", "track.example"] {
			#expect(!page.contains(forbidden), "\(forbidden) survived")
		}
		#expect(page.contains("before") && page.contains("after"))
	}

	@Test func `a style sheet cannot carry markup and only links may point somewhere`() {
		let sheet = render("<style>a{content:\"<img src=https://track.example/a.gif onerror=alert(1)>\"}</style><p>x</p>").html
		#expect(!sheet.contains("<img"))
		let pointers = render("<img href=\"https://track.example/a\" src=\"data:image/png;base64,AAAA\"><div href=\"https://track.example/b\">d</div><a href=\"https://example.org/\">ok</a><area href=\"https://example.org/map\">").html
		#expect(!pointers.contains("track.example"))
		#expect(pointers.contains("<a href=\"https://example.org/\">"))
		#expect(pointers.contains("https://example.org/map"))
	}

	@Test func `marks that attach to the character before them do not hide where a value ends`() {
		// A browser ends the title at the quote; the accent that follows starts a new attribute.
		let page = render("<p title=\"safe\"\u{0301} onclick=\"alert(1)\">x</p><p title='a'\u{0338}onmouseover='alert(2)'>y</p><b\u{0301}>z</b>").html.lowercased()
		#expect(!page.contains("onclick"))
		#expect(!page.contains("onmouseover"))
		#expect(!page.contains("alert("))
		#expect(page.contains("title=\"safe\""))
	}

	@Test func `text that only mentions an event handler is left alone`() {
		let page = render("<p>Set font=bold and price on sale=yes, see online=1</p>").html
		#expect(page.contains("price on sale=yes, see online=1"))
	}

	@Test func `dangerous link targets are neutralised and ordinary ones survive`() {
		let page = render("""
			<a href="javascript:alert(1)">a</a><a href=" JaVaScRiPt:alert(1)">b</a><a href='data:text/html,<script>1</script>'>c</a><a href="vbscript:x">d</a>
			<a href="https://example.org/path?a=1&amp;b=2">ok</a><a href="mailto:anna@example.org">mail</a><a href="tel:+491234">tel</a>
			""").html
		let lowered = page.lowercased()
		#expect(!lowered.contains("javascript:"))
		#expect(!lowered.contains("vbscript:"))
		#expect(!lowered.contains("data:text/html"))
		#expect(page.contains("href=\"https://example.org/path?a=1&amp;b=2\""))
		#expect(page.contains("mailto:anna@example.org"))
		#expect(page.contains("tel:+491234"))
	}

	@Test func `remote images are held back until allowed and embedded ones always show`() {
		let source = """
			<img src="https://track.example/pixel.gif" width="1"><img src='http://cdn.example/logo.png' alt="Logo" srcset="https://cdn.example/a.png 2x">
			<img src="data:image/png;base64,AAAA"><img src="cid:logo@mail"><td background="https://cdn.example/bg.png" style="background:url(https://cdn.example/bg2.png)">x</td>
			"""
		let blocked = render(source, inline: ["logo@mail": "data:image/png;base64,BBBB"])
		#expect(blocked.blockedRemoteContent == true)
		#expect(!blocked.html.contains("track.example"))
		#expect(!blocked.html.contains("cdn.example"))
		#expect(blocked.html.contains("data:image/png;base64,AAAA"))
		#expect(blocked.html.contains("data:image/png;base64,BBBB"))
		#expect(!blocked.html.contains("cid:"))
		#expect(blocked.html.contains("alt=\"Logo\""))

		let allowed = render(source, remote: true)
		#expect(allowed.blockedRemoteContent == false)
		#expect(allowed.html.contains("https://track.example/pixel.gif"))
		#expect(allowed.html.contains("http://cdn.example/logo.png"))
	}

	@Test func `a mail without remote content reports nothing held back`() {
		#expect(render("<p>Hello <a href=\"https://example.org\">link</a></p>").blockedRemoteContent == false)
	}

	@Test func `the page forbids everything except styles and the images it may show`() throws {
		let blocked = render("<p>x</p>").html
		let policy = try #require(blocked.firstMatch(of: /Content-Security-Policy" content="([^"]+)"/)?.1)
		#expect(policy.contains("default-src 'none'"))
		#expect(policy.contains("img-src data:;"))
		#expect(policy.contains("style-src 'unsafe-inline'"))
		#expect(policy.contains("form-action 'none'"))
		#expect(!policy.contains("script-src") || policy.contains("script-src 'none'"))
		let allowed = render("<p>x</p>", remote: true).html
		#expect(allowed.contains("img-src data: https: http:;"))
		#expect(blocked.contains("<meta name=\"viewport\""))
	}

	@Test func `the sender's own page skeleton and styles do not break out of ours`() {
		let page = render("<html><head><title>T</title><style>p{color:red} @import url(https://evil.example/a.css);</style></head><body bgcolor=\"#fff\"><p>Body</p></body></html>").html
		#expect(page.components(separatedBy: "<body").count == 2, "exactly one body")
		#expect(page.components(separatedBy: "<html").count == 2)
		#expect(page.contains("p{color:red}"))
		#expect(!page.contains("@import"))
		#expect(!page.contains("<title>T"))
	}

	@Test func `a style sheet's html, root and body mean the message's own, as on the web`() {
		let page = render("""
			<html><head><style>body, html { background: #FFF } :root { --x: 1 } .body p, #body, [title="body"], tbody > td { color: red }
			@media (prefers-color-scheme: dark) { BODY { background: #000 } .x { content: "} body {" } } @font-face { font-family: x; src: local(body) }</style></head>
			<body bgcolor="#f4f4f4" text="#333" link="#0066cc" class="main" onload="steal()" style="margin:0"><p>Hi</p></body></html>
			""").html
		#expect(page.contains("mailflare-body, mailflare-message { background: #FFF }"))
		#expect(page.contains("mailflare-message { --x: 1 }"))
		#expect(page.contains(".body p, #body, [title=\"body\"], tbody > td { color: red }"), "classes, ids, attributes and child selectors stay")
		#expect(page.contains("mailflare-body { background: #000 }"), "rules inside a media query are pointed at the message too")
		#expect(page.contains("content: \"} body {\""), "strings stay as written")
		#expect(page.contains("src: local(body)"), "declarations stay as written")
		// The body's own attributes go to its stand-in, the old presentational ones as style.
		#expect(page.contains("<mailflare-message data-email-layout><mailflare-body class=\"main\" style=\"margin:0;background-color:#f4f4f4;color:#333\">"))
		#expect(page.contains("<style>mailflare-body a:link{color:#0066cc}</style><p>Hi</p></mailflare-body></mailflare-message>"))
		#expect(!page.lowercased().contains("onload"))
		// Without a body of its own the message still stands in one, so `body` rules reach it.
		#expect(render("<style>body{color:red}</style><p>x</p>").html.contains("<mailflare-message data-email-layout><mailflare-body><style>mailflare-body{color:red}</style><p>x</p></mailflare-body></mailflare-message>"))
		// The message cannot open or close the stand-in itself.
		let imitation = render("<p>a</p></mailflare-body><mailflare-body style=\"x\"><p>b</p>").html
		#expect(imitation.components(separatedBy: "<mailflare-body").count == 2)
		#expect(imitation.components(separatedBy: "</mailflare-body>").count == 2)
	}

	@Test func `plain text is escaped, keeps its lines and turns addresses of pages into links`() {
		let page = render(nil, text: "Hello <b>Anna</b> & co\nSecond line\nSee https://example.org/a?b=1&c=2.").html
		#expect(page.contains("Hello &lt;b&gt;Anna&lt;/b&gt; &amp; co"))
		#expect(page.contains("white-space: pre-wrap") || page.contains("white-space:pre-wrap"))
		#expect(page.contains("<a href=\"https://example.org/a?b=1&amp;c=2\">https://example.org/a?b=1&amp;c=2</a>."))
	}

	@Test func `a mail without any body shows its snippet`() {
		#expect(render(nil, text: nil).html.contains("Snippet"))
		#expect(render("   ", text: "").html.contains("Snippet"))
	}

	@Test func `our own quote marker is folded and other mail stays whole`() {
		let own = "<p>Reply</p><div class=\"mailflare-quote\" data-mailflare-quote=\"1\"><p>On Monday Anna wrote:</p><blockquote>Original</blockquote></div>"
		let split = QuoteSplitter.split(html: own)
		#expect(split.visible == "<p>Reply</p>")
		#expect(split.quoted == "<p>On Monday Anna wrote:</p><blockquote>Original</blockquote>")
		let foreign = "<p>Reply</p><blockquote type=\"cite\">Original</blockquote>"
		#expect(QuoteSplitter.split(html: foreign).visible == foreign)
		#expect(QuoteSplitter.split(html: foreign).quoted == nil)
		#expect(QuoteSplitter.split(html: "").quoted == nil)
	}
}
