import Foundation
import Testing
@testable import MailflareKit

private func file(_ size: Int, large: Bool = false) -> OutgoingAttachment {
	OutgoingAttachment(filename: "f", type: "application/octet-stream", file: URL(fileURLWithPath: "/tmp/f"), size: size, large: large)
}

@Suite struct LargeFilePolicyTests {
	@Test func `a file goes as a link only above 8 MB`() throws {
		#expect(try LargeFilePolicy.classify(size: 8_000_000, existing: []) == false)
		#expect(try LargeFilePolicy.classify(size: 8_000_001, existing: []) == true)
	}

	@Test func `a file over 5 GB is refused`() {
		#expect(throws: AttachLimit.fileTooLarge) { try LargeFilePolicy.classify(size: 5_000_000_001, existing: []) }
	}

	@Test func `a small file goes as a link when the inline bytes would pass 25 MB`() throws {
		let existing = [file(8_000_000), file(8_000_000), file(8_000_000)]
		#expect(try LargeFilePolicy.classify(size: 1_000_000, existing: existing) == false)
		#expect(try LargeFilePolicy.classify(size: 2_000_000, existing: existing) == true)
	}

	@Test func `an eleventh small file goes as a link instead of failing`() throws {
		let existing = Array(repeating: file(1_000), count: 10)
		#expect(try LargeFilePolicy.classify(size: 1_000, existing: existing) == true)
	}

	@Test func `a twenty-first link is refused`() throws {
		let existing = Array(repeating: file(9_000_000, large: true), count: 20)
		#expect(throws: AttachLimit.tooManyLarge) { try LargeFilePolicy.classify(size: 9_000_000, existing: existing) }
		#expect(throws: AttachLimit.tooManyLarge) { try LargeFilePolicy.classify(size: 1_000, existing: existing + Array(repeating: file(1_000), count: 10)) }
	}

	@Test func `links over 10 GB in total are refused`() {
		let existing = [file(4_950_000_000, large: true), file(4_950_000_000, large: true)]
		#expect(throws: AttachLimit.messageTooLarge) { try LargeFilePolicy.classify(size: 200_000_000, existing: existing) }
	}

	@Test func `the link lifetimes match the server`() {
		#expect(LargeFilePolicy.linkExpiryChoices == [7, 30, 90])
		#expect(LargeFilePolicy.defaultLinkExpiryDays == 30)
	}
}
