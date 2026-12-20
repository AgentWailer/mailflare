import SwiftUI
import MailflareKit

/// Messages written on this device that have not gone out: put aside, waiting, or refused.
struct OutboxView: View {
	let session: AccountSession
	@State private var messages: [OutgoingMessage] = []
	/// How far the large files of each uploading message are, and which of them wait for a network.
	@State private var progress: [String: Double] = [:]
	@State private var waiting: Set<String> = []
	@Environment(ComposeCoordinator.self) private var composer
	@Environment(\.dismiss) private var dismiss

	var body: some View {
		VStack(spacing: 0) {
			ScreenHeader(title: "Outbox") { dismiss() }
			List {
				ForEach(messages) { message in
					row(message)
						// The row lays itself out on the margin and draws its own line from margin to margin.
						.listRowInsets(EdgeInsets())
						.listRowSeparator(.hidden)
						.listRowBackground(Theme.card)
						.swipeActions {
							Button("Delete", systemImage: "trash", role: .destructive) {
								// Stops its uploads and removes its server draft too.
								let engine = session.engine
								Task { await engine.discardOutgoing(id: message.id) }
							}
						}
				}
			}
			.overlay { if messages.isEmpty { ContentUnavailableView("Nothing waiting", systemImage: "tray") } }
			.listStyle(.plain)
			.scrollContentBackground(.hidden)
		}
		.background(Theme.card)
		.toolbar(.hidden, for: .navigationBar)
		.task { for await messages in session.store.observeOutgoing() { self.messages = messages } }
		.task(id: uploading) { await watchUploads(uploading) }
	}

	/// The messages whose large files are going up.
	private var uploading: [String] {
		messages.filter { $0.state == .queued && $0.hasUnfinishedUploads }.map(\.id)
	}

	/// Asks the coordinator how the uploads stand, twice a second while the outbox shows some.
	/// Without a network they wait for one: a background session does not say so itself.
	private func watchUploads(_ ids: [String]) async {
		guard let uploads = session.uploads, !ids.isEmpty else { return }
		while !Task.isCancelled {
			var progress: [String: Double] = [:]
			let waiting: Set<String> = Connectivity.shared.isOnline ? [] : Set(ids)
			for id in ids {
				progress[id] = await uploads.progress(messageId: id)
			}
			self.progress = progress
			self.waiting = waiting
			try? await Task.sleep(for: .milliseconds(500))
		}
	}

	/// Queues a refused message again. Its finished parts stay on the server and are not sent again.
	private func retry(_ message: OutgoingMessage) {
		// Decided on the stored row: a stale tap must not queue a message whose draft went meanwhile.
		guard (try? session.store.retryOutgoing(id: message.id)) == true else { return }
		let engine = session.engine
		Task {
			await engine.noteLocalChange()
			await engine.syncNow()
		}
	}

	/// Who it goes to and how it stands on one baseline, the subject under it, and why it was refused.
	/// The summary opens the message; "Try again" is a control of its own beside it, not inside it.
	private func row(_ message: OutgoingMessage) -> some View {
		let text = OutboxRowText.text(for: message, progress: progress[message.id] ?? 0, waiting: waiting.contains(message.id))
		let failed: Bool = if case .failed = message.state { true } else { false }
		let uncertain = OutboxRowText.isUncertain(message)
		return VStack(alignment: .leading, spacing: 0) {
			VStack(alignment: .leading, spacing: Metrics.space1) {
				summary(message, text: text, failed: failed, uncertain: uncertain)
					.contentShape(Rectangle())
					.onTapGesture { open(message) }
					.accessibilityElement(children: .combine)
					.accessibilityAddTraits(.isButton)
					.accessibilityAction { open(message) }
				// A message whose draft went may have gone out: only opening it sends it again, as a new message.
				if failed && !message.mustBeSentAsNew {
					Button("Try again") { retry(message) }
						.buttonStyle(.pill(compact: true))
						.padding(.top, Metrics.space1)
				}
			}
			.padding(.vertical, Metrics.space3)
			.frame(maxWidth: .infinity, minHeight: Metrics.row, alignment: .leading)
			Hairline()
		}
		.padding(.horizontal, Metrics.margin)
		.foregroundStyle(Theme.foreground)
	}

	private func open(_ message: OutgoingMessage) {
		composer.intent = .outgoing(id: message.id)
	}

	private func summary(_ message: OutgoingMessage, text: String?, failed: Bool, uncertain: Bool) -> some View {
		VStack(alignment: .leading, spacing: Metrics.space1) {
			HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
				Text(message.to.isEmpty ? String(localized: "No recipient") : message.to.map { MailAddress($0).label }.joined(separator: ", ")).font(Typo.bodyStrong).lineLimit(1)
				Spacer(minLength: 0)
				state(message.state, uncertain: uncertain).fixedSize().layoutPriority(1)
			}
			Text(message.subject.isEmpty ? String(localized: "(No subject)") : message.subject).font(Typo.body).lineLimit(1)
			if let text {
				if uncertain {
					// It may have gone: not "Not sent", but what to check.
					Text(text).font(Typo.footnote).foregroundStyle(Theme.warning)
				} else if failed {
					Text("Not sent: \(text)").font(Typo.footnote).foregroundStyle(Theme.danger)
				} else {
					Text(text).font(Typo.footnote).foregroundStyle(Theme.secondaryText).monospacedDigit()
				}
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
	}

	@ViewBuilder private func state(_ state: OutgoingMessage.State, uncertain: Bool) -> some View {
		switch state {
		case .failed where uncertain: stateMark("Delivery unclear", symbol: "questionmark.circle.fill").foregroundStyle(Theme.warning)
		case .draft: Text("Draft").font(Typo.footnote).foregroundStyle(Theme.secondaryText)
		case .queued: stateMark("Waiting to send", symbol: "arrow.up.circle").foregroundStyle(Theme.secondaryText)
		case .failed: stateMark("Not sent", symbol: "exclamationmark.circle.fill").foregroundStyle(Theme.danger)
		}
	}

	private func stateMark(_ title: LocalizedStringKey, symbol: String) -> some View {
		HStack(alignment: .firstTextBaseline, spacing: Metrics.space1) {
			Image(systemName: symbol).accessibilityHidden(true)
			Text(title)
		}
		.font(Typo.footnote)
	}
}

/// The line under a message in the outbox that says how it stands: its uploads, or why it was refused.
enum OutboxRowText {
	/// True when the message may have gone out (an unclear delivery, or its draft gone after a
	/// send): the row says "Delivery unclear" and what to check, never "Not sent".
	static func isUncertain(_ message: OutgoingMessage) -> Bool {
		guard case .failed(let reason) = message.state else { return false }
		return reason == SyncEngine.deliveryUnclearReason || reason == SyncEngine.maybeSentReason
	}

	/// Nil when there is nothing to say beyond the message's state.
	static func text(for message: OutgoingMessage, progress: Double, waiting: Bool, words: Presentation = .current) -> String? {
		switch message.state {
		case .failed(let reason):
			// The engine's own wordings: a vanished draft, files that kept failing, a send that may have gone. Other reasons are the server's.
			if reason == SyncEngine.draftGoneReason {
				return String(localized: "The draft was deleted or sent on another device.", bundle: words.bundle, locale: words.locale)
			}
			if reason == SyncEngine.uploadFailedReason {
				return String(localized: "The files could not be uploaded. Try again.", bundle: words.bundle, locale: words.locale)
			}
			if reason == SyncEngine.maybeSentReason {
				return String(localized: "It may already have gone out – check Sent.", bundle: words.bundle, locale: words.locale)
			}
			if reason == SyncEngine.deliveryUnclearReason {
				return String(localized: "Delivery is unclear – check Sent before sending again.", bundle: words.bundle, locale: words.locale)
			}
			if reason == SyncEngine.fileMissingOnDraftReason {
				return String(localized: "A file is missing from the draft. Try again to upload it again.", bundle: words.bundle, locale: words.locale)
			}
			if reason == SyncEngine.emptyFileReason {
				return String(localized: "A file is empty. Remove it and try again.", bundle: words.bundle, locale: words.locale)
			}
			if reason == SyncEngine.notEnoughSpaceReason {
				return String(localized: "There is not enough free space on this iPhone to send this file.", bundle: words.bundle, locale: words.locale)
			}
			return reason
		case .queued where message.hasUnfinishedUploads:
			if waiting { return String(localized: "Waiting for a connection", bundle: words.bundle, locale: words.locale) }
			let percent = Int((min(max(progress, 0), 1) * 100).rounded(.down))
			return String(localized: "Uploading … \(percent) %", bundle: words.bundle, locale: words.locale)
		case .draft, .queued:
			return nil
		}
	}
}
