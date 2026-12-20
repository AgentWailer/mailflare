import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import MailflareKit

/// Opens the composer from anywhere in the app.
@Observable
final class ComposeCoordinator {
	var intent: ComposeIntent?
}

struct ComposeView: View {
	@State private var model: ComposeModel
	@State private var showsCopies = false
	@State private var drag = RecipientDrag()
	@State private var isAskingToKeep = false
	@State private var isPickingFiles = false
	@State private var pickedPhotos: [PhotosPickerItem] = []
	@State private var isPickingPhotos = false
	/// Every batch of picked photos and videos still being copied in, each removed when it ends.
	/// Send and Save wait for them; Discard and closing stop them all.
	@State private var photoImports: [UUID: Task<Void, Never>] = [:]
	/// How many picked videos are being copied in now; a line says so, since a long one takes a while.
	@State private var preparingVideos = 0
	@State private var attachmentProblem: String?
	@State private var isRefining = false
	@FocusState private var isWritingSubject: Bool
	@Environment(\.dismiss) private var dismiss

	init(intent: ComposeIntent, session: AccountSession) {
		_model = State(initialValue: ComposeModel(intent: intent, session: session))
	}

	private var title: LocalizedStringKey {
		switch model.kind {
		case .reply: "Reply"
		case .forward: "Forward"
		default: "New message"
		}
	}

	/// Cancel. An outbox message that is still loading or was not changed only goes back to the
	/// outbox (ruling R16): nothing to keep or throw away.
	private func close() {
		if photoImports.isEmpty, model.closesUnchanged {
			Task { await model.close(); dismiss() }
		} else {
			askToDiscard()
		}
	}

	/// The bin, and Cancel for anything else: asks when there is something to keep, or a stored message.
	private func askToDiscard() {
		if model.asksBeforeDiscarding || !photoImports.isEmpty { isAskingToKeep = true } else { Task { await model.discard(); dismiss() } }
	}

	/// Stops every import of picked media; a batch stopped this way attaches nothing more and
	/// removes the copy it was making.
	private func stopImports() {
		for task in photoImports.values { task.cancel() }
		photoImports = [:]
	}

	private func discard() {
		stopImports()
		Task { await model.discard(); dismiss() }
	}

	private func send() {
		Task {
			if await model.send() {
				Haptics.play(.success)
				dismiss()
			} else {
				Haptics.play(.error)
			}
		}
	}

	private func attach(_ url: URL, type: String) {
		do {
			try model.attach(fileAt: url, type: type)
		} catch {
			attachmentProblem = error.message
		}
	}

	/// Files from the file importer, or the files a walk-through has made in its place.
	private func attachPicked(_ urls: [URL]) {
		for url in urls {
			let scoped = url.startAccessingSecurityScopedResource()
			attach(url, type: UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream")
			if scoped { url.stopAccessingSecurityScopedResource() }
		}
	}

	private func pickFiles() {
		#if DEBUG
		if let generated = GeneratedFiles.next() {
			attachPicked([generated])
			try? FileManager.default.removeItem(at: generated.deletingLastPathComponent())
			return
		}
		#endif
		isPickingFiles = true
	}

	var body: some View {
		NavigationStack {
			ScrollView {
				// Everything in the form starts and ends on the margin: the labels, the subject, the
				// text, the hairlines between the lines. The values share the column after the labels.
				VStack(alignment: .leading, spacing: 0) {
					if let error = model.loadError {
						ProblemNote(text: error).padding(.vertical, Metrics.space3)
						Hairline()
					}
					fromLine
					Hairline()
					HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
						RecipientField(title: "To", identifier: "compose.to", entries: $model.to, suggest: model.suggestions(for:), entry: model.entry(for:), line: .to, move: { [model] in model.move($0, to: $1) }, onDragStart: { withAnimation { showsCopies = true } }, drag: drag)
						if !showsCopies && model.cc.isEmpty && model.bcc.isEmpty { copiesButton }
					}
					Hairline()
					if showsCopies || !model.cc.isEmpty || !model.bcc.isEmpty {
						RecipientField(title: "Cc", identifier: "compose.cc", entries: $model.cc, suggest: model.suggestions(for:), entry: model.entry(for:), line: .cc, move: { [model] in model.move($0, to: $1) }, onDragStart: { withAnimation { showsCopies = true } }, drag: drag)
						Hairline()
						RecipientField(title: "Bcc", identifier: "compose.bcc", entries: $model.bcc, suggest: model.suggestions(for:), entry: model.entry(for:), line: .bcc, move: { [model] in model.move($0, to: $1) }, onDragStart: { withAnimation { showsCopies = true } }, drag: drag)
						Hairline()
					}
					// No label: the subject starts on the margin, and says what it is while it is empty.
					TextField("Subject", text: $model.subject, prompt: Text("Subject").foregroundStyle(Theme.secondaryText))
						.font(Typo.body)
						.foregroundStyle(Theme.foreground)
						.focused($isWritingSubject)
						.frame(maxWidth: .infinity, minHeight: Metrics.row, alignment: .leading)
						// All of the line starts the writing, not only the field's own line of text.
						.contentShape(Rectangle())
						.onTapGesture { isWritingSubject = true }
						.accessibilityIdentifier("compose.subject")
					Hairline()
					RichTextEditor(text: $model.body)
						.frame(minHeight: RichTextEditor.leastHeight)
					if !model.attachments.isEmpty || model.forwardsAttachments || preparingVideos > 0 { attachments }
					if model.hasLargeAttachment { linkLifetime }
					if model.hasQuote {
						Hairline()
						Toggle(isOn: $model.includesQuote) {
							HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
								Image(systemName: "text.quote").accessibilityHidden(true)
								Text("Include the earlier message")
							}
							.font(Typo.body)
							.foregroundStyle(Theme.foreground)
						}
						.padding(.vertical, Metrics.space2)
						.frame(minHeight: Metrics.row)
					}
				}
				.padding(.horizontal, Metrics.margin)
				// The recipient in hand, a little above the finger so it is not hidden by it.
				.overlay(alignment: .topLeading) {
					if let item = drag.item, let location = drag.location {
						Text(MailAddress(item).label)
							.font(Typo.subhead)
							.lineLimit(1)
							.padding(.horizontal, Metrics.space3)
							.frame(height: Metrics.token)
							.background(Theme.muted, in: Capsule())
							.shadow(color: .black.opacity(0.25), radius: 6, y: 3)
							.fixedSize()
							.position(x: location.x, y: location.y - Metrics.touch)
							.allowsHitTesting(false)
							.accessibilityHidden(true)
					}
				}
				.coordinateSpace(.named(RecipientDrag.space))
			}
			// A chip in hand moves, not the page under it.
			.scrollDisabled(drag.item != nil)
			.scrollDismissesKeyboard(.interactively)
			.background(Theme.card)
			.safeAreaInset(edge: .top, spacing: 0) {
				// The strip that names the window, as on the web.
				SheetHeader(title: title, closeLabel: "Cancel", onClose: close)
			}
			.safeAreaInset(edge: .bottom, spacing: 0) {
				// Send stands at the margin; the bin's mark ends on it at the other side.
				BottomBar(trailing: Metrics.iconEdge) {
					Button("Send", action: send)
						.buttonStyle(.pill)
						.disabled(!model.canSend || model.isSaving || !photoImports.isEmpty)
					HStack(spacing: 0) {
						Menu {
							Button("Photo or video", systemImage: "photo") { isPickingPhotos = true }
							Button("File", systemImage: "doc", action: pickFiles)
						} label: {
							IconGlyph(symbol: "paperclip")
						}
						.accessibilityLabel(Text("Attach"))
						// While the message is being kept, a file picked now would be left out.
						.disabled(model.isSaving)
						IconButton(symbol: "sparkles", label: "Writing help") { isRefining = true }
							.accessibilityIdentifier("compose.refine")
						if model.canUndoSuggestion {
							IconButton(symbol: "arrow.uturn.backward", label: "Undo the suggestion") { model.undoSuggestion(); Haptics.play(.selection) }
						}
					}
					Spacer(minLength: 0)
					IconButton(symbol: "trash", label: "Discard", edge: .trailing, action: askToDiscard)
						// While a message is taken from the outbox there is nothing here to throw away yet.
						.disabled(model.isLoading)
				}
				.foregroundStyle(Theme.foreground)
			}
			.toolbar(.hidden, for: .navigationBar)
			.overlay { if model.isLoading { ProgressView() } }
			.sheet(isPresented: $isRefining) { RefineSheet(model: model) }
			.task { await model.load() }
			// However the composer goes, the outbox gets its message back; changed work it was not told
			// what to do with (another message opened from a notification, say) is kept as a draft first.
			.onDisappear {
				stopImports()
				Task { await model.leave() }
			}
			.confirmationDialog("Keep this message?", isPresented: $isAskingToKeep, titleVisibility: .visible) {
				Button("Save as draft") { Task { if await model.saveDraft() { dismiss() } } }
					.disabled(model.isSaving || !photoImports.isEmpty)
				Button("Discard", role: .destructive, action: discard)
					.disabled(model.isSaving)
			}
			.alert("Not saved", isPresented: Binding(get: { model.saveProblem != nil }, set: { if !$0 { model.saveProblem = nil } })) {
				Button("OK", role: .cancel) {}
			} message: {
				Text(model.saveProblem ?? "")
			}
			.alert("Attachment", isPresented: Binding(get: { attachmentProblem != nil }, set: { if !$0 { attachmentProblem = nil } })) {
				Button("OK", role: .cancel) {}
			} message: {
				Text(attachmentProblem ?? "")
			}
			.fileImporter(isPresented: $isPickingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
				guard case .success(let urls) = result else { return }
				attachPicked(urls)
			}
			.photosPicker(isPresented: $isPickingPhotos, selection: $pickedPhotos, maxSelectionCount: ComposeModel.maxAttachments, matching: .any(of: [.images, .videos]))
			.onChange(of: pickedPhotos) { _, items in
				guard !items.isEmpty else { return }
				pickedPhotos = []
				// Batches go one after the other, in the order they were picked.
				let earlier = Array(photoImports.values)
				let importId = UUID()
				photoImports[importId] = Task {
					for batch in earlier { await batch.value }
					for item in items {
						guard !Task.isCancelled else { break }
						// A video comes as a file: as data a long one would be held in memory whole.
						if item.supportedContentTypes.contains(where: { $0.conforms(to: .movie) }) {
							preparingVideos += 1
							let movie = try? await item.loadTransferable(type: MovieFile.self)
							preparingVideos -= 1
							defer { if let movie { try? FileManager.default.removeItem(at: movie.url.deletingLastPathComponent()) } }
							// Discarded meanwhile: its copy goes, nothing is attached.
							guard !Task.isCancelled else { break }
							guard let movie else {
								attachmentProblem = String(localized: "This file could not be read.")
								continue
							}
							attach(movie.url, type: UTType(filenameExtension: movie.url.pathExtension)?.preferredMIMEType ?? "video/quicktime")
							continue
						}
						let data = try? await item.loadTransferable(type: Data.self)
						guard !Task.isCancelled else { break }
						guard let data else {
							attachmentProblem = String(localized: "This file could not be read.")
							continue
						}
						let type = item.supportedContentTypes.first ?? .jpeg
						let file = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString)/\(String(localized: "Photo")).\(type.preferredFilenameExtension ?? "jpg")")
						try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
						guard (try? data.write(to: file)) != nil else { continue }
						attach(file, type: type.preferredMIMEType ?? "image/jpeg")
						try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
					}
					photoImports[importId] = nil
				}
			}
		}
		// Not while picked media is copied in, nor with anything to keep: closing then would lose it without asking.
		.interactiveDismissDisabled(model.asksBeforeDiscarding || !photoImports.isEmpty)
	}

	/// The line that says which of the user's addresses the message is written from. With several
	/// to choose from the address opens a menu; it stands in the column of the values either way.
	@ViewBuilder private var fromLine: some View {
		if model.senders.count > 1 {
			// Centred on the line instead of set on the baseline: the label and the address are one
			// size, so it is the same place, and it does not rest on what a menu reports as its baseline.
			HStack(spacing: Metrics.space2) {
				FormLabel(title: "From")
				Menu {
					Picker("From", selection: $model.from) {
						ForEach(model.senders) { Text($0.address).tag($0.address) }
					}
					.labelsHidden()
				} label: {
					HStack(spacing: Metrics.space1) {
						Text(model.from).font(Typo.body).lineLimit(1).truncationMode(.middle)
						Image(systemName: "chevron.up.chevron.down")
							.font(.system(size: 12, weight: .medium))
							.foregroundStyle(Theme.secondaryText)
					}
					.foregroundStyle(Theme.foreground)
					// As high as the line, so a finger finds it.
					.frame(minHeight: Metrics.row)
					.contentShape(Rectangle())
				}
				.accessibilityLabel(Text("From"))
				.accessibilityValue(Text(model.from))
				Spacer(minLength: 0)
			}
		} else {
			HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
				FormLabel(title: "From")
				Text(model.from).font(Typo.body).foregroundStyle(Theme.foreground)
				Spacer(minLength: 0)
			}
			.padding(.vertical, Metrics.space3)
			.frame(minHeight: Metrics.row)
		}
	}

	/// Opens the lines for copies. It stands in the To line as the labels of those lines do, in
	/// their size and colour, and ends on the margin.
	private var copiesButton: some View {
		Button { withAnimation { showsCopies = true } } label: {
			Text("Cc/Bcc")
				.font(Typo.body)
				.foregroundStyle(Theme.secondaryText)
				.frame(minWidth: Metrics.touch, minHeight: Metrics.touch, alignment: .trailing)
				.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
	}

	private var attachments: some View {
		VStack(alignment: .leading, spacing: Metrics.space2) {
			ForEach(model.attachments, id: \.self) { attachment in
				// A card from margin to margin; what it holds is inset by the same distance at both ends.
				// The name of a file is written as the reader writes it, and both marks are one size.
				// A file that goes as a download link says so with its mark, and how large it is.
				HStack(spacing: Metrics.space2) {
					Image(systemName: attachment.large ? "link" : "paperclip").font(.system(size: Metrics.icon)).foregroundStyle(Theme.secondaryText)
						.accessibilityLabel(attachment.large ? Text("Download link") : Text("Attachment"))
					Text(attachment.filename).font(Typo.body).foregroundStyle(Theme.foreground).lineLimit(1).truncationMode(.middle)
					Spacer(minLength: 0)
					if attachment.large {
						Text(Int64(attachment.size), format: .byteCount(style: .file)).font(Typo.caption).foregroundStyle(Theme.secondaryText)
					}
					IconButton(symbol: "xmark.circle.fill", label: "Remove \(attachment.filename)", edge: .trailing) { model.removeAttachment(attachment) }
						.disabled(model.isSaving)
						.foregroundStyle(Theme.secondaryText)
				}
				.padding(.leading, Metrics.space3)
				.frame(minHeight: Metrics.touch)
				.background(Theme.chip, in: RoundedRectangle(cornerRadius: Metrics.radiusField))
			}
			if preparingVideos > 0 {
				// A long video takes a while to be copied in; Send and Save wait for it.
				HStack(spacing: Metrics.space2) {
					ProgressView()
					Text("Preparing video …")
					Spacer(minLength: 0)
				}
				.font(Typo.body)
				.foregroundStyle(Theme.secondaryText)
				.padding(.leading, Metrics.space3)
				.frame(minHeight: Metrics.touch)
				.background(Theme.chip, in: RoundedRectangle(cornerRadius: Metrics.radiusField))
			}
			if model.forwardsAttachments {
				HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
					Image(systemName: "paperclip").accessibilityHidden(true)
					Text("The attachments of the original are sent along.")
				}
				.font(Typo.footnote)
				.foregroundStyle(Theme.secondaryText)
			}
		}
		// The text ends with its own air below; together with this the attachments stand a group's distance from it.
		.padding(.top, Metrics.space1)
		.padding(.bottom, Metrics.space4)
	}

	/// How long the download links stay valid. Shown only while a file goes as a link.
	private var linkLifetime: some View {
		VStack(spacing: 0) {
			Hairline()
			HStack(spacing: Metrics.space2) {
				Image(systemName: "link").font(.system(size: Metrics.icon)).accessibilityHidden(true)
				Text("Link valid")
				Spacer(minLength: 0)
				Picker("Link valid", selection: $model.linkExpiryDays) {
					ForEach(LargeFilePolicy.linkExpiryChoices, id: \.self) { Text("\($0) days").tag($0) }
				}
				.labelsHidden()
				.tint(Theme.foreground)
				.accessibilityIdentifier("compose.linkExpiry")
			}
			.font(Typo.body)
			.foregroundStyle(Theme.foreground)
			.frame(minHeight: Metrics.row)
		}
	}
}

#if DEBUG
/// Files a walk-through attaches in place of the system's file importer, which it cannot fill:
/// `MAILFLARE_UI_GENERATED_FILES=20000000,300000000` makes a file of each size, one per tap on File.
/// They are written a megabyte at a time, as large as they are, and go the importer's way from there.
private enum GeneratedFiles {
	static var sizes = (ProcessInfo.processInfo.environment["MAILFLARE_UI_GENERATED_FILES"] ?? "").split(separator: ",").compactMap { Int($0) }

	static func next() -> URL? {
		guard !sizes.isEmpty else { return nil }
		let size = sizes.removeFirst()
		let file = URL.temporaryDirectory.appending(path: "\(UUID().uuidString)/Datei-\(size / 1_000_000)MB.bin", directoryHint: .notDirectory)
		do {
			try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
			guard FileManager.default.createFile(atPath: file.path, contents: nil) else { return nil }
			let handle = try FileHandle(forWritingTo: file)
			defer { try? handle.close() }
			let piece = Data(repeating: 0x6D, count: 1_000_000)
			var written = 0
			while written < size {
				let count = min(piece.count, size - written)
				try handle.write(contentsOf: count == piece.count ? piece : piece.prefix(count))
				written += count
			}
		} catch {
			return nil
		}
		return file
	}
}
#endif
