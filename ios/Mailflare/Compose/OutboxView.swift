import SwiftUI
import MailflareKit

/// Messages written on this device that have not gone out: put aside, waiting, or refused.
struct OutboxView: View {
	let session: AccountSession
	@State private var messages: [OutgoingMessage] = []
	@Environment(ComposeCoordinator.self) private var composer
	@Environment(\.dismiss) private var dismiss

	var body: some View {
		VStack(spacing: 0) {
			ScreenHeader(title: "Outbox") { dismiss() }
			List {
				ForEach(messages) { message in
					Button { composer.intent = .outgoing(id: message.id) } label: { row(message) }
						.buttonStyle(.plain)
						// The row lays itself out on the margin and draws its own line from margin to margin.
						.listRowInsets(EdgeInsets())
						.listRowSeparator(.hidden)
						.listRowBackground(Theme.card)
						.swipeActions {
							Button("Delete", systemImage: "trash", role: .destructive) {
								try? session.store.deleteOutgoing(id: message.id)
								for attachment in message.attachments { try? FileManager.default.removeItem(at: attachment.file) }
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
	}

	/// Who it goes to and how it stands on one baseline, the subject under it, and why it was refused.
	private func row(_ message: OutgoingMessage) -> some View {
		VStack(alignment: .leading, spacing: 0) {
			VStack(alignment: .leading, spacing: Metrics.space1) {
				HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
					Text(message.to.isEmpty ? String(localized: "No recipient") : message.to.map { MailAddress($0).label }.joined(separator: ", ")).font(Typo.bodyStrong).lineLimit(1)
					Spacer(minLength: 0)
					state(message.state).fixedSize().layoutPriority(1)
				}
				Text(message.subject.isEmpty ? String(localized: "(No subject)") : message.subject).font(Typo.body).lineLimit(1)
				if case .failed(let reason) = message.state {
					Text("Not sent: \(reason)").font(Typo.footnote).foregroundStyle(Theme.danger)
				}
			}
			.padding(.vertical, Metrics.space3)
			.frame(maxWidth: .infinity, minHeight: Metrics.row, alignment: .leading)
			Hairline()
		}
		.padding(.horizontal, Metrics.margin)
		.foregroundStyle(Theme.foreground)
		.contentShape(Rectangle())
	}

	@ViewBuilder private func state(_ state: OutgoingMessage.State) -> some View {
		switch state {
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
