import SwiftUI
import QuickLook
import MailflareKit

struct MessageView: View {
	let session: AccountSession
	@State private var model: MessageModel
	// Starts small: the page reports its own height, and never less than the view already has.
	@State private var bodyHeight: CGFloat = 24
	@State private var showsRecipients = false
	/// The page whose own colours are shown in the dark, as on the web: a new page starts adapted.
	@State private var originalColorsOf: String?
	@Environment(\.colorScheme) private var colorScheme
	@State private var prompts = ActionPrompts()
	@State private var tree = MailboxTree()
	@Environment(\.openURL) private var openURL
	@Environment(\.dismiss) private var dismiss
	@Environment(ComposeCoordinator.self) private var composer
	@Environment(AssistantCoordinator.self) private var assistant

	/// Actions after which there is nothing left to read here.
	private static let leavesReader: Set<RowAction> = [.archive, .trash, .spam, .moveToInbox]
	/// The sender's picture. The text beside it starts `avatar + Metrics.space3` after the margin,
	/// and the names of the attachments stand on that same line.
	private static let avatar: CGFloat = 36
	/// The sender's block ends `Metrics.iconEdge` before the screen's edge, for the star. Its
	/// other lines keep this much free there, so that they end on the margin.
	private static let iconInset = Metrics.margin - Metrics.iconEdge

	private func run(_ action: RowAction) {
		let leaves = Self.leavesReader.contains(action)
		prompts.run(action, on: [model.messageId], mailboxId: model.message?.row.mailboxId) { mailAction, _ in
			await model.perform(mailAction)
		}
		if leaves { dismiss() }
	}
	private let words = Presentation.current

	init(messageId: String, session: AccountSession) {
		self.session = session
		_model = State(initialValue: MessageModel(messageId: messageId, session: session))
	}

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: 0) {
				if let row = model.message?.row {
					Group {
						if !model.earlier.isEmpty { earlier }
						header(row)
						content
						if case .failed(let message) = model.state { failure(message) }
						if !model.attachments.isEmpty { attachments }
					}
					.foregroundStyle(Theme.foreground)
				} else if model.state == .loading {
					waiting
				} else if case .failed(let message) = model.state {
					// Nothing of the message is on screen: the system's own empty screen says why.
					ContentUnavailableView { Label("Cannot show this message", systemImage: "exclamationmark.triangle") } description: { Text(message) }
				}
			}
			.frame(maxWidth: .infinity, alignment: .leading)
		}
		.background(Theme.card)
		.safeAreaInset(edge: .top, spacing: 0) { bar }
		.toolbar(.hidden, for: .navigationBar)
		.actionPrompts(prompts, tree: tree, onDone: { dismiss() }) { action, _ in await model.perform(action) }
		.task {
			for await tree in session.store.observeMailboxes() { self.tree = tree }
		}
		.quickLookPreview($model.previewFile)
		.alert("Attachment", isPresented: Binding(get: { model.attachmentError != nil }, set: { if !$0 { model.attachmentError = nil } })) {
			Button("OK", role: .cancel) {}
		} message: {
			Text(model.attachmentError ?? "")
		}
		.onAppear { model.start() }
		.onDisappear { model.stop() }
	}

	/// The line above a message as on the web: back, answer, archive, delete, and the rest in a menu.
	/// Its first and its last mark stand on the margin, in line with the subject below.
	private var bar: some View {
		VStack(spacing: 0) {
			HStack(spacing: 0) {
				IconButton(symbol: "arrow.left", label: "Back", edge: .leading) { dismiss() }
				Spacer(minLength: 0)
				if let row = model.message?.row {
					let offer = MailActions.offered(for: row, canManage: MailActions.canManage(mailboxId: row.mailboxId, in: tree))
					// The two things done most are one tap away; everything else is in the menu.
					let quick = Array((offer.leading.filter { $0 != .markRead && $0 != .markUnread } + offer.trailing).prefix(2))
					if row.status != "draft" {
						Menu {
							Button("Reply", systemImage: "arrowshape.turn.up.left") { composer.intent = .reply(messageId: row.id, all: false) }
							if ReplyBuilder.hasAdditionalRecipients(row, ownAddresses: ownAddresses(for: row)) {
								Button("Reply all", systemImage: "arrowshape.turn.up.left.2") { composer.intent = .reply(messageId: row.id, all: true) }
							}
							Button("Forward", systemImage: "arrowshape.turn.up.right") { composer.intent = .forward(messageId: row.id) }
						} label: {
							IconGlyph(symbol: "arrowshape.turn.up.left")
						} primaryAction: {
							composer.intent = .reply(messageId: row.id, all: false)
						}
						.accessibilityLabel(Text("Reply"))
					}
					ForEach(quick, id: \.self) { action in
						IconButton(symbol: action.symbol, label: action.title) { run(action) }
					}
					Menu {
						if let mailboxId = row.mailboxId {
							Button("Ask the assistant", systemImage: "sparkles") { assistant.request = AssistantRequest(mailboxId: mailboxId, messageId: row.id) }
						}
						ForEach(offer.menu.filter { !quick.contains($0) }, id: \.self) { action in
							RowActionButton(action: action) { run(action) }
						}
					} label: {
						UprightEllipsisGlyph()
					}
					.accessibilityLabel(Text("More"))
				}
			}
			.foregroundStyle(Theme.foreground)
			.padding(.horizontal, Metrics.iconEdge)
			.frame(height: Metrics.bar)
			Hairline()
		}
		.background(Theme.card)
	}

	/// Where the message lies, as the chips under its subject say it on the web.
	private func places(_ row: MessageRow) -> [String] {
		var names: [String] = []
		switch row.status {
		case "received": names.append(words.name(of: .inbox))
		case "archived": names.append(words.name(of: .archived))
		case "spam": names.append(words.name(of: .spam))
		case "trash": names.append(words.name(of: .trash))
		case "sent": names.append(words.name(of: .sent))
		case "draft": names.append(words.name(of: .drafts))
		default: break
		}
		if row.direction == "inbound", let category = SystemFolder(rawValue: row.category), category != .inbox, category.isCategory { names.append(words.name(of: category)) }
		return names + row.labels.map(\.name)
	}

	private func ownAddresses(for row: MessageRow) -> [String] {
		tree.mailboxes.first { $0.id == row.mailboxId }.flatMap { $0.senderAddresses ?? [$0.address] } ?? [session.account.email]
	}

	/// What a `mailto:` link asks for. Only addresses, subject and text are taken from it.
	static func compose(fromMailLink url: URL) -> ComposeIntent {
		let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
		let query = Dictionary((components?.queryItems ?? []).map { ($0.name.lowercased(), $0.value ?? "") }, uniquingKeysWith: { first, _ in first })
		let addresses = MailAddress.list((components?.path ?? "") + (query["to"].map { ",\($0)" } ?? "")).map(\.address).filter(ComposeModel.isValid)
		return .new(to: addresses, subject: query["subject"] ?? "", body: query["body"] ?? "")
	}

	// MARK: Head

	/// The subject, where the message lies, and who sent it when. The subject and its chips are
	/// one group, the sender's block the next; each starts on the margin.
	private func header(_ row: MessageRow) -> some View {
		let tags = places(row)
		return VStack(alignment: .leading, spacing: 0) {
			Text(words.subject(of: row))
				.font(Typo.display)
				.accessibilityAddTraits(.isHeader)
				.padding(.horizontal, Metrics.margin)
			if !tags.isEmpty {
				// The row reaches both edges of the screen: at rest its first chip stands on the
				// margin and its last one ends on it, and chips that are moved leave under the edge.
				ScrollView(.horizontal, showsIndicators: false) {
					HStack(spacing: Metrics.space2) {
						ForEach(tags, id: \.self) { tag in
							Text(tag)
								.font(Typo.caption)
								.foregroundStyle(Theme.onSelected)
								.padding(.horizontal, Metrics.space2)
								.padding(.vertical, Metrics.space1)
								.background(Theme.chip, in: RoundedRectangle(cornerRadius: Metrics.radiusChip))
						}
					}
					.padding(.horizontal, Metrics.margin)
				}
				.horizontalOnly()
				.padding(.top, Metrics.space2)
			}
			sender(row)
				.padding(.top, Metrics.space4)
		}
		.padding(.top, Metrics.space4)
	}

	/// The sender's block: the picture on the margin, and beside it one column of text whose
	/// lines all start at the same place. The star ends the first line and the date the second,
	/// both on the margin.
	private func sender(_ row: MessageRow) -> some View {
		let sender = MailAddress(row.fromAddr)
		let name = row.fromContactName ?? sender.label
		return HStack(alignment: .top, spacing: Metrics.space3) {
			Avatar(name: name, key: sender.address, size: Self.avatar)
			VStack(alignment: .leading, spacing: 0) {
				HStack(alignment: .top, spacing: 0) {
					// The address the mail really came from is always shown: a name alone can be anything.
					(Text(name).font(Typo.bodyStrong) + Text(verbatim: " <\(sender.address)>").font(Typo.footnote).foregroundStyle(Theme.secondaryText))
						.textSelection(.enabled)
						.frame(maxWidth: .infinity, alignment: .leading)
					star(row)
				}
				VStack(alignment: .leading, spacing: 0) {
					HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
						Button {
							withAnimation { showsRecipients.toggle() }
						} label: {
							HStack(spacing: Metrics.space1) {
								Text(recipientSummary(row)).lineLimit(1)
								Image(systemName: showsRecipients ? "chevron.up" : "chevron.down").imageScale(.small)
							}
							.font(Typo.footnote)
							.foregroundStyle(Theme.secondaryText)
							// The air above and below the words takes the tap too. More than that this
							// line cannot give: right above it lies the name, which a long press copies.
							.padding(.top, Metrics.space1)
							.padding(.bottom, Metrics.space2)
							.contentShape(Rectangle())
						}
						.buttonStyle(.plain)
						Spacer(minLength: 0)
						Text(words.fullDate(row.createdAt))
							.font(Typo.caption)
							.fixedSize()
							// The star's 44 point area reaches down over the end of this line.
							.allowsHitTesting(false)
					}
					if showsRecipients {
						recipients(row)
							.padding(.bottom, Metrics.space2)
					}
				}
				.padding(.trailing, Self.iconInset)
			}
		}
		.padding(.leading, Metrics.margin)
		.padding(.trailing, Metrics.iconEdge)
	}

	/// The star at the end of the name's line: on the middle of that line, its 44 point area
	/// reaching past the line without making it taller.
	private func star(_ row: MessageRow) -> some View {
		OnFirstLine(font: Typo.bodyStrong, width: Metrics.touch) {
			IconButton(symbol: row.starred ? "star.fill" : "star", label: row.starred ? "Remove star" : "Star", edge: .trailing) {
				run(row.starred ? .unstar : .star)
			}
			.foregroundStyle(row.starred ? Theme.star : Theme.foreground)
		}
	}

	private func recipientSummary(_ row: MessageRow) -> String {
		let names = MailAddress.list(row.toAddr).map(\.label)
		let others = MailAddress.list(row.ccAddr ?? "").count
		let first = names.prefix(2).joined(separator: ", ")
		let more = names.count - min(names.count, 2) + others
		return more > 0 ? words.text("to %@ and %lld more", first, more) : words.text("to %@", first)
	}

	private func recipients(_ row: MessageRow) -> some View {
		VStack(alignment: .leading, spacing: Metrics.space1) {
			// One column for the titles, as wide as the longest of them in the language shown,
			// so every address starts at the same place.
			Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: Metrics.space2, verticalSpacing: Metrics.space1) {
				addressLine("From", [MailAddress(row.fromAddr)])
				addressLine("To", MailAddress.list(row.toAddr))
				if let cc = row.ccAddr, !cc.isEmpty { addressLine("Cc", MailAddress.list(cc)) }
				if let replyTo = row.replyTo, !replyTo.isEmpty { addressLine("Reply to", MailAddress.list(replyTo)) }
			}
			Text(words.fullDate(row.createdAt))
		}
		.font(Typo.footnote)
		.foregroundStyle(Theme.secondaryText)
	}

	private func addressLine(_ title: LocalizedStringKey, _ addresses: [MailAddress]) -> some View {
		GridRow {
			Text(title).fixedSize()
			VStack(alignment: .leading, spacing: Metrics.space1) {
				ForEach(Array(addresses.enumerated()), id: \.offset) { _, address in
					Text(address.name.map { "\($0) <\(address.address)>" } ?? address.address).textSelection(.enabled)
				}
			}
		}
	}

	// MARK: Content

	/// What stands between the sender and the attachments. The sender's block ends
	/// `Metrics.space2` under its last line; a notice follows at once, because a quiet button
	/// has that much air around its words, and the message's text after as much again.
	@ViewBuilder private var content: some View {
		switch model.state {
		case .needsNetwork:
			offline
		case .loading where model.document == nil:
			waiting
		default:
			if let document = model.document {
				if document.blockedRemoteContent {
					Button {
						Haptics.play(.selection)
						model.allowsRemoteContent = true
					} label: {
						Label("Load pictures from the internet", systemImage: "photo")
					}
					.buttonStyle(.pill(prominent: false, compact: true))
					.labelStyle(MarkedLabelStyle())
					.padding(.horizontal, Metrics.margin)
				}
				if document.isHTML && colorScheme == .dark {
					let original = originalColorsOf == document.html
					Button {
						Haptics.play(.selection)
						originalColorsOf = original ? nil : document.html
					} label: {
						Label(original ? "Adapt to dark mode" : "Original colors", systemImage: original ? "moon" : "paintpalette")
					}
					.buttonStyle(.pill(prominent: false, compact: true))
					.labelStyle(MarkedLabelStyle())
					.padding(.horizontal, Metrics.margin)
					.accessibilityIdentifier("reader.colors")
				}
				// The page brings its own margin left and right, so its text starts where the subject does.
				MailBodyView(html: document.html, originalColors: originalColorsOf == document.html, height: $bodyHeight) { url in
					let scheme = url.scheme?.lowercased() ?? ""
					if ["https", "http", "tel"].contains(scheme) { openURL(url) }
					// A mail link starts a message here instead of leaving for another app.
					if scheme == "mailto" { composer.intent = Self.compose(fromMailLink: url) }
				}
				.frame(height: bodyHeight)
				.padding(.top, Metrics.space2)
				if model.hasQuote {
					Button {
						model.showsQuote.toggle()
					} label: {
						Label(model.showsQuote ? "Hide quoted text" : "Show quoted text", systemImage: "ellipsis.bubble")
					}
					.buttonStyle(.pill(prominent: false, compact: true))
					.labelStyle(MarkedLabelStyle())
					.padding(.horizontal, Metrics.margin)
					.padding(.bottom, Metrics.space2)
				}
			}
		}
	}

	/// The wheel that stands for content on its way.
	private var waiting: some View {
		ProgressView()
			.tint(Theme.secondaryText)
			.frame(maxWidth: .infinity)
			.padding(.vertical, Metrics.space6)
	}

	/// The message is not on the device and there is no connection: said where its text would
	/// stand, the mark on the margin and the words in one column beside it.
	private var offline: some View {
		HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
			Image(systemName: "wifi.slash")
				.font(Typo.body)
				.foregroundStyle(Theme.secondaryText)
				.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: 0) {
				Text("Not on this device yet")
					.font(Typo.bodyStrong)
				Text("This message loads as soon as you are online again.")
					.font(Typo.subhead)
					.foregroundStyle(Theme.secondaryText)
					.padding(.top, Metrics.space1)
				Button("Try again") { Task { await model.retry() } }
					.buttonStyle(.pill(prominent: false))
			}
			.frame(maxWidth: .infinity, alignment: .leading)
		}
		.padding(.horizontal, Metrics.margin)
		.padding(.top, Metrics.space2)
	}

	/// The message's text could not be fetched: said where it would stand.
	private func failure(_ message: String) -> some View {
		ProblemNote(text: words.text("Cannot show this message") + "\n" + message)
			.padding(.horizontal, Metrics.margin)
			.padding(.top, Metrics.space2)
			.padding(.bottom, Metrics.space4)
	}

	// MARK: Conversation and attachments

	/// The conversation's other messages, folded: who and when on one line, the beginning of the
	/// text below. Every row is `Metrics.row` high, with or without a second line.
	private var earlier: some View {
		VStack(spacing: 0) {
			ForEach(model.earlier) { row in
				NavigationLink(value: Route.message(row.id)) {
					VStack(alignment: .leading, spacing: Metrics.space1) {
						HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
							Text(words.correspondent(of: row))
								.font(row.read ? Typo.subhead : Typo.subheadStrong)
								.lineLimit(1)
							Spacer(minLength: 0)
							Text(words.rowDate(row.createdAt))
								.font(Typo.caption)
								.foregroundStyle(Theme.secondaryText)
								.fixedSize()
							Image(systemName: "chevron.right")
								.font(Typo.footnote)
								.foregroundStyle(Theme.secondaryText)
						}
						if let snippet = row.snippet, !snippet.isEmpty {
							Text(snippet)
								.font(Typo.footnote)
								.foregroundStyle(Theme.secondaryText)
								.lineLimit(1)
						}
					}
					.padding(.horizontal, Metrics.margin)
					.padding(.vertical, Metrics.space1)
					.frame(maxWidth: .infinity, minHeight: Metrics.row, alignment: .leading)
					.contentShape(Rectangle())
				}
				.buttonStyle(.plain)
				if row.id != model.earlier.last?.id { Hairline().padding(.horizontal, Metrics.margin) }
			}
			// Where the folded messages end and the opened one begins.
			Hairline()
		}
		.background(Theme.rowRead)
		.accessibilityElement(children: .contain)
		.accessibilityLabel(Text("Other messages of this conversation"))
	}

	private var attachments: some View {
		VStack(alignment: .leading, spacing: Metrics.space2) {
			Text("Attachments").font(Typo.subheadStrong).foregroundStyle(Theme.secondaryText)
			ForEach(model.attachments) { attachment in
				Button {
					Task { await model.open(attachment) }
				} label: {
					HStack(spacing: Metrics.space2) {
						HStack(alignment: .top, spacing: Metrics.space3) {
							// As wide as the sender's picture less the card's own inset: the names of
							// the files then start where the sender's name does. Every card is as
							// high as its two lines, whatever the height of its mark.
							OnFirstLine(font: Typo.body, width: Self.avatar - Metrics.space3) {
								Image(systemName: symbol(for: attachment.type)).font(.system(size: Metrics.icon))
							}
							VStack(alignment: .leading, spacing: Metrics.space1) {
								Text(attachment.filename).font(Typo.body).lineLimit(1)
								Text(Int64(attachment.size), format: .byteCount(style: .file)).font(Typo.caption).foregroundStyle(Theme.secondaryText)
							}
						}
						Spacer(minLength: 0)
						if model.loadingAttachmentId == attachment.id { ProgressView().tint(Theme.secondaryText) }
					}
					.padding(Metrics.space3)
					.frame(minHeight: Metrics.row)
					.background(Theme.chip, in: RoundedRectangle(cornerRadius: Metrics.radiusField))
				}
				.buttonStyle(.plain)
				.disabled(model.loadingAttachmentId != nil)
			}
		}
		.padding(.horizontal, Metrics.margin)
		// The page above ends with a margin of its own; with this it is a section's distance.
		.padding(.top, Metrics.space2)
		.padding(.bottom, Metrics.space4)
	}

	private func symbol(for type: String) -> String {
		if type.hasPrefix("image/") { return "photo" }
		if type == "application/pdf" { return "doc.richtext" }
		if type.hasPrefix("audio/") { return "waveform" }
		if type.hasPrefix("video/") { return "film" }
		if type.contains("zip") || type.contains("compressed") { return "doc.zipper" }
		if type.contains("calendar") { return "calendar" }
		return "doc"
	}
}

/// A mark beside a text, on the middle of the text's first line. An empty line of the text's
/// size carries it, so the mark adds no height of its own, however tall it or its touch area is.
private struct OnFirstLine<Mark: View>: View {
	let font: Font
	let width: CGFloat
	@ViewBuilder var mark: Mark

	var body: some View {
		Text(verbatim: " ")
			.font(font)
			.hidden()
			.frame(width: width)
			.overlay { mark }
	}
}

/// The upright ellipsis in the 44 point area of an `IconGlyph` that ends a bar. The symbol
/// exists only lying down, so it is turned; `QuarterTurn` gives it the box of what is seen.
private struct UprightEllipsisGlyph: View {
	var body: some View {
		QuarterTurn {
			Image(systemName: "ellipsis")
				.font(.system(size: Metrics.icon))
				.rotationEffect(.degrees(90))
		}
		.padding(.trailing, Metrics.margin - Metrics.iconEdge)
		.frame(width: Metrics.touch, height: Metrics.touch, alignment: .trailing)
		.contentShape(Rectangle())
	}
}

/// The box of a mark after a quarter turn. `rotationEffect` turns what is drawn and leaves the
/// layout with the box the mark had before, so the upright dots would stand several points
/// inside the margin, in the middle of a box that is as wide as the ellipsis is long. This
/// reports the turned box, and the dots themselves stand on the margin.
nonisolated private struct QuarterTurn: Layout {
	func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
		guard let mark = subviews.first else { return .zero }
		let size = mark.sizeThatFits(.unspecified)
		return CGSize(width: size.height, height: size.width)
	}

	func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
		subviews.first?.place(at: CGPoint(x: bounds.midX, y: bounds.midY), anchor: .center, proposal: .unspecified)
	}
}

/// A mark and its words at the scale's distance, for the quiet buttons that stand in a message.
/// The mark is an ornament: only the words are read out.
private struct MarkedLabelStyle: LabelStyle {
	func makeBody(configuration: Configuration) -> some View {
		HStack(spacing: Metrics.space2) {
			configuration.icon.accessibilityHidden(true)
			configuration.title
		}
	}
}
