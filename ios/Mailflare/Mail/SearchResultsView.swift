import SwiftUI
import MailflareKit

/// The results of a search in place of the list: first the mail on this device, then what only
/// the server has. It is laid out as the list under it: a line that names what follows where
/// the list's name stands, and the same rows.
struct SearchResultsView: View {
	let model: SearchModel
	let session: AccountSession
	@Environment(ComposeCoordinator.self) private var composer
	@AppStorage("list.compact") private var compact = false

	var body: some View {
		List {
			if !model.onDevice.isEmpty {
				heading("On this device")
				rows(model.onDevice)
			}
			if !model.onServer.isEmpty {
				heading("Older mail on the server")
				rows(model.onServer)
			}
			serverNote
		}
		.listStyle(.plain)
		.scrollContentBackground(.hidden)
		.overlay {
			if model.isEmpty && (model.serverState == .done || model.serverState == .failed) { ContentUnavailableView.search(text: model.text) }
		}
		.task {
			// A message read or moved from the results changes what the device holds.
			for await _ in session.store.observeList(ListScope(folder: .all), limit: 1) { model.refreshLocal() }
		}
	}

	/// What the rows under it are, as high and in the same letters as the line that names a list.
	private func heading(_ text: LocalizedStringKey) -> some View {
		Text(text)
			.font(Typo.subheadStrong)
			.foregroundStyle(Theme.secondaryText)
			.lineLimit(1)
			.accessibilityAddTraits(.isHeader)
			.padding(.horizontal, Metrics.margin)
			.frame(maxWidth: .infinity, minHeight: Metrics.bar, alignment: .leading)
			.overlay(alignment: .bottom) { Hairline() }
			.listRowInsets(EdgeInsets())
			.listRowBackground(Theme.card)
			.listRowSeparator(.hidden)
	}

	private func rows(_ items: [ListItem]) -> some View {
		ForEach(items) { item in
			let row = MessageRowView(item: item, showsThread: false, compact: compact)
			Group {
				if item.message.status == "draft" {
					Button { composer.intent = .serverDraft(id: item.id) } label: { row }
						.buttonStyle(.plain)
				} else {
					NavigationLink(value: Route.message(item.id)) { row }
						.navigationLinkIndicatorVisibility(.hidden)
				}
			}
			// As in the list: the row has its own margins, ground and line.
			.listRowInsets(EdgeInsets())
			.listRowBackground(row.background)
			.listRowSeparator(.hidden)
		}
	}

	@ViewBuilder private var serverNote: some View {
		Group {
			switch model.serverState {
			case .searching:
				HStack(spacing: Metrics.space2) {
					ProgressView().tint(Theme.secondaryText)
					Text("Searching the server…")
				}
				.font(Typo.footnote)
				.foregroundStyle(Theme.secondaryText)
				.frame(maxWidth: .infinity)
			case .needsNetwork:
				MailListNote(symbol: "wifi.slash", text: "Without a connection only the mail on this device is searched.")
			case .failed:
				MailListNote(symbol: "exclamationmark.triangle", text: "The server could not be searched.")
			case .idle, .done:
				EmptyView()
			}
		}
		.listRowInsets(EdgeInsets(top: Metrics.space4, leading: Metrics.margin, bottom: Metrics.space4, trailing: Metrics.margin))
		.listRowBackground(Theme.card)
		.listRowSeparator(.hidden)
	}
}
