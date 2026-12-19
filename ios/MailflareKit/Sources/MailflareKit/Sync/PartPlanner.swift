import Foundation

/// One part of one large file being uploaded. Carried in a background task's `taskDescription`
/// so the part can be found again after the app was relaunched.
public struct PartRef: Hashable, Sendable {
	public let accountId: String
	public let messageId: String
	public let attachmentId: String
	public let part: Int

	public init(accountId: String, messageId: String, attachmentId: String, part: Int) {
		self.accountId = accountId
		self.messageId = messageId
		self.attachmentId = attachmentId
		self.part = part
	}

	public var taskDescription: String { "\(accountId)|\(messageId)|\(attachmentId)|\(part)" }

	public init?(taskDescription: String) {
		let fields = taskDescription.split(separator: "|", omittingEmptySubsequences: false)
		guard fields.count == 4, let part = Int(fields[3]), part >= 1,
		      !fields[0].isEmpty, !fields[1].isEmpty, !fields[2].isEmpty else { return nil }
		self.init(accountId: String(fields[0]), messageId: String(fields[1]), attachmentId: String(fields[2]), part: part)
	}
}

/// Decides which parts to upload next.
public enum PartPlanner {
	public static let maxPerFile = 2
	public static let maxOverall = 3

	/// How many parts may be on their way at once.
	public enum Window: Equatable, Sendable {
		/// `maxPerFile` per file and `maxOverall` overall. A part created in the background is
		/// scheduled at the system's discretion, so the background only refills this much.
		case background
		/// While the app is on screen: besides the background window, as many parts as fit in
		/// `bytes` of part files, so most are with the system before the phone is locked.
		case foreground(bytes: Int64)
	}

	/// The parts to start now: missing parts in ascending order, files in the given order, within
	/// the window, counting what is in flight. A part's bytes are its file's part size.
	public static func next(states: [(messageId: String, attachmentId: String, state: UploadState)], inFlight: Set<PartRef>, accountId: String,
	                        window: Window = .background) -> [PartRef] {
		var partSizes: [String: Int64] = [:]
		for entry in states { partSizes[entry.messageId + "|" + entry.attachmentId] = Int64(entry.state.partSize ?? 0) }
		let largest = partSizes.values.max() ?? 0
		var total = inFlight.count
		var bytes = inFlight.reduce(Int64(0)) { $0 + (partSizes[$1.messageId + "|" + $1.attachmentId] ?? largest) }
		var result: [PartRef] = []
		for entry in states {
			guard !entry.state.isComplete, let parts = entry.state.parts, parts >= 1 else { continue }
			let partSize = Int64(entry.state.partSize ?? 0)
			var running = inFlight.filter { $0.messageId == entry.messageId && $0.attachmentId == entry.attachmentId }
			var count = running.count
			for part in 1...parts {
				let ref = PartRef(accountId: accountId, messageId: entry.messageId, attachmentId: entry.attachmentId, part: part)
				guard !entry.state.uploaded.contains(part), !running.contains(ref) else { continue }
				let fitsBackground = count < maxPerFile && total < maxOverall
				let fitsForeground = if case .foreground(let budget) = window { bytes + partSize <= budget } else { false }
				guard fitsBackground || fitsForeground else { break }
				running.insert(ref)
				result.append(ref)
				count += 1
				total += 1
				bytes += partSize
			}
		}
		return result
	}
}

/// Cuts one part out of a file without reading the whole file.
public enum PartFile {
	static let chunkSize = 1_048_576

	/// Copies byte range `(part-1)*partSize ..< min(part*partSize, size)` of `source` into a new file in `directory`.
	public static func write(source: URL, part: Int, partSize: Int, into directory: URL) throws -> URL {
		let reader = try FileHandle(forReadingFrom: source)
		defer { try? reader.close() }
		let size = Int(try reader.seekToEnd())
		let start = (part - 1) * partSize
		let end = min(part * partSize, size)
		let target = directory.appendingPathComponent("\(source.lastPathComponent).part-\(part)")
		try? FileManager.default.removeItem(at: target)
		guard FileManager.default.createFile(atPath: target.path, contents: nil) else {
			throw CocoaError(.fileWriteUnknown)
		}
		let writer = try FileHandle(forWritingTo: target)
		defer { try? writer.close() }
		try reader.seek(toOffset: UInt64(max(start, 0)))
		var offset = start
		while offset < end {
			let chunk = try reader.read(upToCount: min(chunkSize, end - offset)) ?? Data()
			if chunk.isEmpty { break }
			try writer.write(contentsOf: chunk)
			offset += chunk.count
		}
		return target
	}
}
