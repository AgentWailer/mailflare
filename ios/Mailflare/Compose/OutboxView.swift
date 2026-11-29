import SwiftUI
import MailflareKit

/// Messages written on this device that have not gone out: put aside, waiting, or refused.
struct OutboxView: View {
	let session: AccountSession
	@State private var messages: [OutgoingMessage] = []
	@Environment(ComposeCoordinator.self) private var composer

	var body: some View {
		List {
			ForEach(messages) { message in
				Button { composer.intent = .outgoing(id: message.id) } label: {
					VStack(alignment: .leading, spacing: 3) {
						HStack {
							Text(message.to.isEmpty ? String(localized: "No recipient") : message.to.map { MailAddress($0).label }.joined(separator: ", ")).font(.headline).lineLimit(1)
							Spacer()
							state(message.state)
						}
						Text(message.subject.isEmpty ? String(localized: "(No subject)") : message.subject).font(.subheadline).lineLimit(1)
						if case .failed(let reason) = message.state {
							Text("Not sent: \(reason)").font(.footnote).foregroundStyle(.red)
						}
					}
				}
				.buttonStyle(.plain)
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
		.background(Theme.card)
		.navigationTitle("Outbox")
		.navigationBarTitleDisplayMode(.inline)
		.task { for await messages in session.store.observeOutgoing() { self.messages = messages } }
	}

	@ViewBuilder private func state(_ state: OutgoingMessage.State) -> some View {
		switch state {
		case .draft: Text("Draft").font(.caption).foregroundStyle(.secondary)
		case .queued: Label("Waiting to send", systemImage: "arrow.up.circle").font(.caption).foregroundStyle(.secondary)
		case .failed: Label("Not sent", systemImage: "exclamationmark.circle.fill").font(.caption).foregroundStyle(.red)
		}
	}
}
