import SwiftUI
import UIKit

/// The text of a message. Bold, italic and underline come from the system's own text menu.
struct RichTextEditor: UIViewRepresentable {
	@Binding var text: NSAttributedString

	/// The room to write in that a message shows before it holds more than a few lines.
	static let leastHeight: CGFloat = 160

	func makeCoordinator() -> Coordinator { Coordinator(self) }

	func makeUIView(context: Context) -> UITextView {
		let view = UITextView()
		view.delegate = context.coordinator
		view.allowsEditingTextAttributes = true
		view.isScrollEnabled = false
		view.backgroundColor = .clear
		view.font = .preferredFont(forTextStyle: .body)
		view.adjustsFontForContentSizeCategory = true
		// No inset of its own at the sides, neither the container's nor the line fragment's: the
		// form around it brings the margin, so the text starts and ends exactly where the subject does.
		view.textContainerInset = UIEdgeInsets(top: Metrics.space3, left: 0, bottom: Metrics.space3, right: 0)
		view.textContainer.lineFragmentPadding = 0
		view.typingAttributes = [.font: UIFont.preferredFont(forTextStyle: .body), .foregroundColor: UIColor.label]
		view.accessibilityIdentifier = "compose.body"
		view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
		return view
	}

	func updateUIView(_ view: UITextView, context: Context) {
		context.coordinator.parent = self
		// Writing the same text back would move the cursor to the end.
		if !view.attributedText.isEqual(to: text) { view.attributedText = text }
	}

	func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
		guard let width = proposal.width else { return nil }
		return CGSize(width: width, height: max(Self.leastHeight, uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height))
	}

	final class Coordinator: NSObject, UITextViewDelegate {
		var parent: RichTextEditor

		init(_ parent: RichTextEditor) { self.parent = parent }

		func textViewDidChange(_ textView: UITextView) {
			parent.text = textView.attributedText
		}
	}
}
