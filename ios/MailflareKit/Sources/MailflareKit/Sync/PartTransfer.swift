import Foundation

/// What happens to a part on its way to the server.
public enum PartEvent: Sendable {
	/// Bytes of the part sent so far.
	case progress(PartRef, sent: Int64)
	/// The system holds the part until there is a connection.
	case waiting(PartRef)
	/// The transfer ended. `status` is the server's answer if one arrived. `error` is the
	/// transport's: `.cancelled` when the part was cancelled, `.userAuthenticationRequired` (with no
	/// status) when the request was redirected, which means Cloudflare Access wants a sign-in.
	case finished(PartRef, status: Int?, error: URLError?)
	/// Put behind the events delivered so far by `mark(_:)`: everything before it has been read.
	case marker(UUID)
}

/// Sends parts of large files, each from a file of its own, and reports what became of them.
public protocol PartTransfer: Sendable {
	func start(_ request: URLRequest, file: URL, ref: PartRef) async
	/// The parts still on their way, including those started before the app was relaunched.
	func running() async -> Set<PartRef>
	func cancel(where: @Sendable (PartRef) -> Bool) async
	/// Adds `.marker(id)` to `events`, behind every event delivered so far.
	func mark(_ id: UUID)
	var events: AsyncStream<PartEvent> { get }
}
