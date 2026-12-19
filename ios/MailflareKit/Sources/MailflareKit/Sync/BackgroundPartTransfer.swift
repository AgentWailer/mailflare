import Foundation
import Synchronization

/// The end of a background wake's events and the handler waiting for it, in whichever order they
/// come: a session recreated for a wake can deliver its events before the app has set the handler.
/// An end kept without a handler counts only for a handler set soon after it: one left over from an
/// earlier wake must not run the next wake's handler before that wake's own events are in.
struct BackgroundEventsSignal {
	/// How long an end without a handler waits for the handler of its wake.
	static let earlyEndLifetime: TimeInterval = 30

	private var handler: (@Sendable () -> Void)?
	private var finishedWithoutHandlerAt: Date?

	/// Keeps the handler, or returns it to be run now if the events of its wake already ended.
	mutating func set(_ newHandler: (@Sendable () -> Void)?, at now: Date = Date()) -> (@Sendable () -> Void)? {
		if newHandler != nil, let ended = finishedWithoutHandlerAt {
			finishedWithoutHandlerAt = nil
			if now.timeIntervalSince(ended) <= Self.earlyEndLifetime {
				handler = nil
				return newHandler
			}
		}
		handler = newHandler
		return nil
	}

	/// Returns the handler to be run now, or remembers the end for a while until one is set.
	mutating func finished(at now: Date = Date()) -> (@Sendable () -> Void)? {
		guard let handler else {
			finishedWithoutHandlerAt = now
			return nil
		}
		self.handler = nil
		return handler
	}

	var current: (@Sendable () -> Void)? { handler }
}

/// Parts sent by a background `URLSession`, one per account, so an upload goes on while the app
/// is suspended or was ended by the system. Like `URLSessionTransport` it keeps no cookies and
/// no cache. It cannot refuse a redirect (a background session follows them), so a redirected
/// part finishes as `URLError(.userAuthenticationRequired)`.
public final class BackgroundPartTransfer: NSObject, PartTransfer, URLSessionTaskDelegate, Sendable {
	static let identifierPrefix = "de.mailflare.uploads."

	public let events: AsyncStream<PartEvent>
	private let continuation: AsyncStream<PartEvent>.Continuation
	private let state = Mutex(State())

	private struct State {
		var session: URLSession?
		var eventsSignal = BackgroundEventsSignal()
		/// The part file of each task started by this process, deleted when the task ends.
		var files: [Int: URL] = [:]
	}

	/// Called once, on the session's delegate queue, when the system has delivered every event of
	/// a background wake; the app then calls the completion handler it was given for the session.
	/// Set after the events already ended, it runs at once.
	public var backgroundEventsFinished: (@Sendable () -> Void)? {
		get { state.withLock { $0.eventsSignal.current } }
		set { state.withLock { $0.eventsSignal.set(newValue) }?() }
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

	/// The event for a task that ended, or nil for a task that is not a part. A redirected part
	/// never reached the upload route, whatever the last answer said: it needs a sign-in.
	static func finishedEvent(description: String?, status: Int?, error: (any Error)?, redirected: Bool = false) -> PartEvent? {
		guard let description, let ref = PartRef(taskDescription: description) else { return nil }
		if redirected { return .finished(ref, status: nil, error: URLError(.userAuthenticationRequired)) }
		return .finished(ref, status: status, error: error.map { ($0 as? URLError) ?? URLError(.unknown) })
	}

	/// A background session follows redirects on its own, so a redirect shows only as the task's
	/// current request or its answer having another address than the request it was given.
	static func wasRedirected(original: URL?, current: URL?, response: URL?) -> Bool {
		guard let original else { return false }
		return [current, response].contains { $0 != nil && $0 != original }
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

	public func mark(_ id: UUID) {
		continuation.yield(.marker(id))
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

	public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
		if let file = state.withLock({ $0.files.removeValue(forKey: task.taskIdentifier) }) {
			try? FileManager.default.removeItem(at: file)
		}
		let status = (task.response as? HTTPURLResponse)?.statusCode
		let redirected = Self.wasRedirected(original: task.originalRequest?.url, current: task.currentRequest?.url, response: task.response?.url)
		guard let event = Self.finishedEvent(description: task.taskDescription, status: status, error: error, redirected: redirected) else { return }
		continuation.yield(event)
	}

	public func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
		state.withLock { $0.eventsSignal.finished() }?()
	}
}
