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

	/// The parts to start now: missing parts in ascending order, files in the given order,
	/// at most `maxPerFile` per file and `maxOverall` overall, both counting what is in flight.
	public static func next(states: [(messageId: String, attachmentId: String, state: UploadState)], inFlight: Set<PartRef>, accountId: String) -> [PartRef] {
		var total = inFlight.count
		var result: [PartRef] = []
		for entry in states {
			guard total < maxOverall else { break }
			guard !entry.state.isComplete, let parts = entry.state.parts, parts >= 1 else { continue }
			var running = inFlight.filter { $0.messageId == entry.messageId && $0.attachmentId == entry.attachmentId }
			var count = running.count
			for part in 1...parts where count < maxPerFile && total < maxOverall {
				let ref = PartRef(accountId: accountId, messageId: entry.messageId, attachmentId: entry.attachmentId, part: part)
				guard !entry.state.uploaded.contains(part), !running.contains(ref) else { continue }
				running.insert(ref)
				result.append(ref)
				count += 1
				total += 1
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
