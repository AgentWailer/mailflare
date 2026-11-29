import Foundation

/// The network, reduced to what the client needs, so tests can stand in for it.
public protocol HTTPTransport: Sendable {
	func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
	/// An answer that arrives line by line while the server is still writing it.
	func lines(_ request: URLRequest) async throws -> (AsyncThrowingStream<String, any Error>, HTTPURLResponse)
}

public extension HTTPTransport {
	/// For a transport that cannot stream: the whole answer, then its lines.
	func lines(_ request: URLRequest) async throws -> (AsyncThrowingStream<String, any Error>, HTTPURLResponse) {
		let (data, response) = try await send(request)
		let lines = String(decoding: data, as: UTF8.self).split(separator: "\n", omittingEmptySubsequences: true).map(String.init)
		return (AsyncThrowingStream { continuation in
			for line in lines { continuation.yield(line) }
			continuation.finish()
		}, response)
	}
}

/// `URLSession` without cookies, without a cache and without following redirects: a redirect
/// here means Cloudflare Access wants an interactive sign-in, which the caller must see.
public struct URLSessionTransport: HTTPTransport {
	private let session: URLSession
	/// For requests that say they may be silent for long, as a model writing an answer is.
	private let patient: URLSession

	public init() {
		func make(timeout: TimeInterval) -> URLSession {
			let configuration = URLSessionConfiguration.ephemeral
			configuration.httpCookieStorage = nil
			configuration.httpShouldSetCookies = false
			configuration.urlCache = nil
			configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
			configuration.timeoutIntervalForRequest = timeout
			configuration.waitsForConnectivity = false
			return URLSession(configuration: configuration, delegate: RedirectRefuser(), delegateQueue: nil)
		}
		session = make(timeout: 30)
		patient = make(timeout: 180)
	}

	private func session(for request: URLRequest) -> URLSession {
		request.timeoutInterval > 60 ? patient : session
	}

	public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
		let (data, response) = try await session(for: request).data(for: request)
		guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
		return (data, http)
	}

	public func lines(_ request: URLRequest) async throws -> (AsyncThrowingStream<String, any Error>, HTTPURLResponse) {
		let (bytes, response) = try await session(for: request).bytes(for: request)
		guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
		let stream = AsyncThrowingStream<String, any Error> { continuation in
			let task = Task {
				do {
					for try await line in bytes.lines { continuation.yield(line) }
					continuation.finish()
				} catch {
					continuation.finish(throwing: error)
				}
			}
			// Ending the stream ends the request, which is how a running answer is stopped.
			continuation.onTermination = { _ in task.cancel() }
		}
		return (stream, http)
	}
}

private final class RedirectRefuser: NSObject, URLSessionTaskDelegate {
	func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? {
		nil
	}
}
