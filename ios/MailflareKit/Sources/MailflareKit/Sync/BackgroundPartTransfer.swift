import Foundation
import Synchronization

/// Parts sent by a background `URLSession`, one per account, so an upload goes on while the app
/// is suspended or was ended by the system. Like `URLSessionTransport` it keeps no cookies and
/// no cache and follows no redirect.
public final class BackgroundPartTransfer: NSObject, PartTransfer, URLSessionTaskDelegate, Sendable {
	static let identifierPrefix = "de.mailflare.uploads."

	public let events: AsyncStream<PartEvent>
	private let continuation: AsyncStream<PartEvent>.Continuation
	private let state = Mutex(State())

	private struct State {
		var session: URLSession?
		var finishedEvents: (@Sendable () -> Void)?
		/// The part file of each task started by this process, deleted when the task ends.
		var files: [Int: URL] = [:]
	}

	/// Called once the system has delivered every event of a background wake; the app then
	/// calls the completion handler it was given for the session.
	public var backgroundEventsFinished: (@Sendable () -> Void)? {
		get { state.withLock { $0.finishedEvents } }
		set { state.withLock { $0.finishedEvents = newValue } }
	}

	public init(accountId: String) {
		(events, continuation) = AsyncStream.makeStream(of: PartEvent.self)
		super.init()
		let configuration = URLSessionConfiguration.background(withIdentifier: Self.identifierPrefix + accountId)
		configuration.isDiscretionary = false
		configuration.allowsCellularAccess = true
		configuration.sessionSendsLaunchEvents = true
		configuration.httpCookieStorage = nil
		configuration.httpShouldSetCookies = false
		configuration.urlCache = nil
		configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
		let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
		state.withLock { $0.session = session }
	}

	/// The account a background session identifier belongs to, or nil if it is not one of ours.
	public static func identifierBelongs(_ identifier: String) -> String? {
		guard identifier.hasPrefix(identifierPrefix) else { return nil }
		let accountId = String(identifier.dropFirst(identifierPrefix.count))
		return accountId.isEmpty ? nil : accountId
	}

	/// The event for a task that ended, or nil for a task that is not a part.
	static func finishedEvent(description: String?, status: Int?, error: (any Error)?) -> PartEvent? {
		guard let description, let ref = PartRef(taskDescription: description) else { return nil }
		return .finished(ref, status: status, error: error.map { ($0 as? URLError) ?? URLError(.unknown) })
	}

	private var session: URLSession { state.withLock { $0.session! } }

	public func start(_ request: URLRequest, file: URL, ref: PartRef) async {
		let task = session.uploadTask(with: request, fromFile: file)
		task.taskDescription = ref.taskDescription
		state.withLock { $0.files[task.taskIdentifier] = file }
		task.resume()
	}

	public func running() async -> Set<PartRef> {
		Set(await session.allTasks.compactMap { $0.taskDescription.flatMap(PartRef.init(taskDescription:)) })
	}

	public func cancel(where matches: @Sendable (PartRef) -> Bool) async {
		for task in await session.allTasks {
			guard let ref = task.taskDescription.flatMap(PartRef.init(taskDescription:)), matches(ref) else { continue }
			task.cancel()
		}
	}

	// MARK: URLSessionTaskDelegate, on the session's delegate queue

	public func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
		guard let ref = task.taskDescription.flatMap(PartRef.init(taskDescription:)) else { return }
		continuation.yield(.progress(ref, sent: totalBytesSent))
	}

	public func urlSession(_ session: URLSession, taskIsWaitingForConnectivity task: URLSessionTask) {
		guard let ref = task.taskDescription.flatMap(PartRef.init(taskDescription:)) else { return }
		continuation.yield(.waiting(ref))
	}

	/// A redirect means Cloudflare Access wants an interactive sign-in: the task ends with the 3xx.
	public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? {
		nil
	}

	public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
		if let file = state.withLock({ $0.files.removeValue(forKey: task.taskIdentifier) }) {
			try? FileManager.default.removeItem(at: file)
		}
		let status = (task.response as? HTTPURLResponse)?.statusCode
		guard let event = Self.finishedEvent(description: task.taskDescription, status: status, error: error) else { return }
		continuation.yield(event)
	}

	public func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
		backgroundEventsFinished?()
	}
}
