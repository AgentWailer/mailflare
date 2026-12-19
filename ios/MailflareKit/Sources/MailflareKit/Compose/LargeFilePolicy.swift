import Foundation

/// Why a file cannot be attached. Copied from the server's `src/lib/email/large-file-policy.ts`.
public enum AttachLimit: Error, Equatable, Sendable {
	case fileTooLarge
	case tooManyLarge
	case messageTooLarge
}

/// Which attached files travel in the message and which as download links.
public enum LargeFilePolicy {
	/// A file over this many bytes is sent as a link.
	public static let largeThreshold = 8_000_000
	public static let maxFileSize = 5_000_000_000
	public static let maxLargeTotal = 10_000_000_000
	public static let maxLargeCount = 20
	public static let maxInlineCount = 10
	public static let maxInlineTotal = 25_000_000
	public static let linkExpiryChoices = [7, 30, 90]
	public static let defaultLinkExpiryDays = 30

	/// Whether a new file of `size` bytes goes as a link. A small file also goes as a link
	/// when the inline files would otherwise pass their count or byte limit.
	/// An empty file is always inline (ruling R18): the server stores it at once, so an answer lost
	/// on the way would leave a file on the draft the phone cannot name, and cannot remove.
	public static func classify(size: Int, existing: [OutgoingAttachment]) throws(AttachLimit) -> Bool {
		if size > maxFileSize { throw .fileTooLarge }
		if size == 0 { return false }
		let inline = existing.filter { !$0.large }
		let large = size > largeThreshold
			|| inline.count + 1 > maxInlineCount
			|| inline.reduce(0, { $0 + $1.size }) + size > maxInlineTotal
		guard large else { return false }
		let links = existing.filter(\.large)
		if links.count + 1 > maxLargeCount { throw .tooManyLarge }
		if links.reduce(0, { $0 + $1.size }) + size > maxLargeTotal { throw .messageTooLarge }
		return true
	}
}

/// How far the upload of one large file has come, kept so it can resume after an interruption.
public struct UploadState: Codable, Equatable, Sendable {
	public var serverUploadId: String?
	public var partSize: Int?
	public var parts: Int?
	public var uploaded: Set<Int>
	public var completedAttachmentId: String?

	public init(serverUploadId: String? = nil, partSize: Int? = nil, parts: Int? = nil, uploaded: Set<Int> = [], completedAttachmentId: String? = nil) {
		self.serverUploadId = serverUploadId
		self.partSize = partSize
		self.parts = parts
		self.uploaded = uploaded
		self.completedAttachmentId = completedAttachmentId
	}

	public var isComplete: Bool { completedAttachmentId != nil }
}
