import Foundation
@testable import MailflareKit

/// A `PartTransfer` a test drives by hand: started parts wait until the test completes, fails or
/// drops them. With a `FakeServer`, a completed or dropped part is handed to it as the PUT would be.
actor FakePartTransfer: PartTransfer {
	nonisolated let events: AsyncStream<PartEvent>
	private let continuation: AsyncStream<PartEvent>.Continuation
	private let server: FakeServer?
	private var requests: [PartRef: URLRequest] = [:]
	/// Every part started, in order, including restarts.
	private(set) var started: [PartRef] = []

	init(server: FakeServer? = nil) {
		self.server = server
		(events, continuation) = AsyncStream.makeStream(of: PartEvent.self)
	}

	func start(_ request: URLRequest, file: URL, ref: PartRef) async {
		requests[ref] = request
		started.append(ref)
	}

	func running() async -> Set<PartRef> {
		if let (ref, status, condition) = pendingCompletion, await condition() {
			pendingCompletion = nil
			await complete(ref, status: status)
		}
		return Set(requests.keys)
	}

	private var pendingCompletion: (PartRef, Int, @Sendable () async -> Bool)?
	/// Completes `ref` with `status` inside the first `running()` call for which `condition` holds:
	/// the part's end then arrives while whoever asked is in the middle of its work.
	func complete(_ ref: PartRef, status: Int, duringRunningOnce condition: @escaping @Sendable () async -> Bool) {
		pendingCompletion = (ref, status, condition)
	}

	nonisolated func mark(_ id: UUID) {
		continuation.yield(.marker(id))
	}

	/// Like a real session: a cancelled part ends with `URLError(.cancelled)`.
	func cancel(where matches: @Sendable (PartRef) -> Bool) async {
		for ref in requests.keys where matches(ref) {
			requests[ref] = nil
			continuation.yield(.finished(ref, status: nil, error: URLError(.cancelled)))
		}
	}

	/// The server answers `status`; a 2xx means it kept the part.
	func complete(_ ref: PartRef, status: Int) async {
		guard let request = requests.removeValue(forKey: ref) else { return }
		if (200..<300).contains(status) { await deliver(request) }
		continuation.yield(.finished(ref, status: status, error: nil))
	}

	/// The part never reached the server.
	func fail(_ ref: PartRef, _ error: URLError) {
		guard requests.removeValue(forKey: ref) != nil else { return }
		continuation.yield(.finished(ref, status: nil, error: error))
	}

	/// The server keeps the part, but its answer is lost and no event arrives.
	func dropAnswer(_ ref: PartRef) async {
		guard let request = requests.removeValue(forKey: ref) else { return }
		await deliver(request)
	}

	/// Reads `/api/drafts/{draftId}/uploads/{uploadId}?part=n` from the request and hands it to the server.
	private func deliver(_ request: URLRequest) async {
		guard let server, let url = request.url,
		      let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return }
		let path = url.pathComponents
		guard path.count >= 5, path[path.count - 4] == "drafts", path[path.count - 2] == "uploads",
		      let part = components.queryItems?.first(where: { $0.name == "part" })?.value.flatMap(Int.init) else { return }
		try? await server.receivePart(draftId: path[path.count - 3], uploadId: path[path.count - 1], part: part)
	}
}
