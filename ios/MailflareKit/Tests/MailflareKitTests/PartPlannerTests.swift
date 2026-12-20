import Foundation
import Testing
@testable import MailflareKit

@Suite struct PartPlannerTests {
	func state(parts: Int = 5, uploaded: Set<Int> = [], complete: Bool = false) -> UploadState {
		UploadState(serverUploadId: "up", partSize: 4, parts: parts, uploaded: uploaded, completedAttachmentId: complete ? "up" : nil)
	}
	func ref(_ m: String, _ a: String, _ p: Int) -> PartRef { PartRef(accountId: "acc", messageId: m, attachmentId: a, part: p) }

	@Test func `missing parts start in ascending order, two per file`() {
		let next = PartPlanner.next(states: [(messageId: "m", attachmentId: "a", state: state(uploaded: [1, 2]))], inFlight: [], accountId: "acc")
		#expect(next == [ref("m", "a", 3), ref("m", "a", 4)])
	}

	@Test func `files are taken in message order within three overall`() {
		let next = PartPlanner.next(states: [
			(messageId: "m", attachmentId: "f1", state: state()),
			(messageId: "m", attachmentId: "f2", state: state()),
		], inFlight: [], accountId: "acc")
		#expect(next == [ref("m", "f1", 1), ref("m", "f1", 2), ref("m", "f2", 1)])
	}

	@Test func `parts in flight count against both caps and are not started again`() {
		let full: Set<PartRef> = [ref("m", "a", 1), ref("m", "a", 2), ref("m", "b", 1)]
		#expect(PartPlanner.next(states: [(messageId: "m", attachmentId: "a", state: state())], inFlight: full, accountId: "acc").isEmpty)
		let one = PartPlanner.next(states: [(messageId: "m", attachmentId: "a", state: state())], inFlight: [ref("m", "a", 1)], accountId: "acc")
		#expect(one == [ref("m", "a", 2)])
	}

	@Test func `on screen, parts are prepared up to the disk budget and never beyond it`() {
		let files = [
			(messageId: "m", attachmentId: "f1", state: state(parts: 6)),
			(messageId: "m", attachmentId: "f2", state: state(parts: 6)),
		]
		// Parts of 4 bytes, 24 bytes of room, one part of f1 already on its way: five more fit.
		let next = PartPlanner.next(states: files, inFlight: [ref("m", "f1", 1)], accountId: "acc", window: .foreground(bytes: 24))
		#expect(next == [2, 3, 4, 5, 6].map { ref("m", "f1", $0) })
		let more = PartPlanner.next(states: files, inFlight: [], accountId: "acc", window: .foreground(bytes: 40))
		#expect(more == (1...6).map { ref("m", "f1", $0) } + (1...4).map { ref("m", "f2", $0) })
		// The budget wins over the background window: room for less than a part prepares none.
		#expect(PartPlanner.next(states: files, inFlight: [], accountId: "acc", window: .foreground(bytes: 3)).isEmpty)
		#expect(PartPlanner.next(states: files, inFlight: [], accountId: "acc", window: .foreground(bytes: 0)).isEmpty)
		// 50 MB of room and parts of 64 MiB, as on a phone: none.
		let real = [(messageId: "m", attachmentId: "f1", state: UploadState(serverUploadId: "up", partSize: 67_108_864, parts: 4, uploaded: []))]
		#expect(PartPlanner.next(states: real, inFlight: [], accountId: "acc", window: .foreground(bytes: 50_000_000)).isEmpty)
	}

	@Test func `complete, unstarted and finished states yield nothing`() {
		#expect(PartPlanner.next(states: [(messageId: "m", attachmentId: "a", state: state(complete: true))], inFlight: [], accountId: "acc").isEmpty)
		#expect(PartPlanner.next(states: [(messageId: "m", attachmentId: "a", state: UploadState())], inFlight: [], accountId: "acc").isEmpty)
		#expect(PartPlanner.next(states: [(messageId: "m", attachmentId: "a", state: state(parts: 2, uploaded: [1, 2]))], inFlight: [], accountId: "acc").isEmpty)
	}

	@Test func `a task description round-trips and junk does not parse`() {
		let r = ref("m1", "a1", 7)
		#expect(r.taskDescription == "acc|m1|a1|7")
		#expect(PartRef(taskDescription: r.taskDescription) == r)
		#expect(PartRef(taskDescription: "nonsense") == nil)
		#expect(PartRef(taskDescription: "a|b|c|x") == nil)
		#expect(PartRef(taskDescription: "a|b|c|0") == nil)
		#expect(PartRef(taskDescription: "a|b|c|1|d") == nil)
	}

	@Test func `a part file holds exactly its byte range`() throws {
		let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
		try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
		defer { try? FileManager.default.removeItem(at: dir) }
		let mb = 1_048_576
		var bytes = Data(count: 10 * mb)
		for i in 0..<bytes.count { bytes[i] = UInt8(truncatingIfNeeded: i &* 31 &+ (i >> 8)) }
		let source = dir.appendingPathComponent("source.bin")
		try bytes.write(to: source)
		let out = try PartFile.write(source: source, part: 3, partSize: 4 * mb, into: dir)
		let part = try Data(contentsOf: out)
		#expect(part.count == 2 * mb)
		#expect(part == bytes.suffix(2 * mb))
		let first = try Data(contentsOf: PartFile.write(source: source, part: 1, partSize: 4 * mb, into: dir))
		#expect(first == bytes.prefix(4 * mb))
	}
}
