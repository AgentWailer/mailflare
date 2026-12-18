import { RequestBodyTooLargeError } from "./errors";

export async function readJsonBody<T>(request: Request, maxBytes: number): Promise<T> {
	return consumeBody(request, maxBytes, parseJson<T>);
}

/**
 * JSON as Apple's JSONSerialization writes it, with every "/" as "\/": the base64 of a file can be
 * twice as long on the way as once read. Each "\/" is read as the "/" it stands for and counts as one
 * byte, so `maxBytes` bounds what the server holds whatever the file contains.
 */
export async function readJsonBodyUnescapingSlashes<T>(request: Request, maxBytes: number): Promise<T> {
	return consumeBody(request, maxBytes, parseJson<T>, unescapeSlashes());
}

async function parseJson<T>(response: Response): Promise<T> {
	const text = await response.text();
	return text ? JSON.parse(text) as T : {} as T;
}

const BACKSLASH = 0x5c, SLASH = 0x2f;

/** Writes each "\/" of a JSON byte stream as "/", which means the same, one chunk at a time. */
function unescapeSlashes(): (chunk: Uint8Array) => Uint8Array {
	// The byte after a backslash is escaped, also when the backslash ended the previous chunk.
	let escaping = false;
	return chunk => {
		let length = 0;
		for (let index = 0; index < chunk.length; index += 1) {
			const byte = chunk[index];
			if (escaping) escaping = false;
			else if (byte === BACKSLASH) {
				if (chunk[index + 1] === SLASH) continue;
				escaping = true;
			}
			chunk[length++] = byte;
		}
		// A copy, so that what reads the stream does not keep the longer chunk alive.
		return length === chunk.length ? chunk : chunk.slice(0, length);
	};
}

/** Text of a request or a fetched response, refused once it passes `maxBytes`, before it is buffered whole. */
export async function readTextBody(source: Request | Response, maxBytes: number): Promise<string> {
	return consumeBody(source, maxBytes, response => response.text());
}

export function assertRequestSize(request: Request | Response, maxBytes: number): void {
	const contentLength = Number(request.headers.get("content-length") ?? 0);
	if (contentLength > maxBytes) {
		void request.body?.cancel().catch(() => {});
		throw new RequestBodyTooLargeError("Request body is too large");
	}
}

export async function readFormDataBody(request: Request, maxBytes: number): Promise<FormData> {
	return consumeBody(request, maxBytes, response => response.formData());
}

export async function readArrayBufferBody(request: Request | Response, maxBytes: number): Promise<ArrayBuffer> {
	return consumeBody(request, maxBytes, response => response.arrayBuffer());
}

/** Count bytes before buffering/decoding, even without an honest Content-Length.
 * Multipart parsing consumes the stream directly instead of retaining a second
 * full request ArrayBuffer alongside the parsed files.
 */
async function consumeBody<T>(request: Request | Response, maxBytes: number, consume: (response: Response) => Promise<T>, unescape?: (chunk: Uint8Array) => Uint8Array): Promise<T> {
	// Each "\/" is two bytes on the way for one that is held, so such a body may be twice the limit.
	assertRequestSize(request, unescape ? 2 * maxBytes : maxBytes);
	const reader = request.body?.getReader();
	let bytes = 0, exceeded = false;
	const body = reader ? new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const part = await reader.read();
				if (part.done) { controller.close(); return; }
				const chunk = unescape ? unescape(part.value) : part.value;
				bytes += chunk.byteLength;
				if (bytes > maxBytes) {
					exceeded = true;
					void reader.cancel().catch(() => {});
					controller.error(new RequestBodyTooLargeError("Request body is too large"));
					return;
				}
				controller.enqueue(chunk);
			} catch (error) { controller.error(error); }
		},
		cancel(reason) { return reader.cancel(reason); },
	}, { highWaterMark: 0 }) : null;
	try { return await consume(new Response(body, { headers: request.headers })); }
	catch (error) {
		// Some multipart runtimes wrap the stream error in a parser TypeError.
		if (exceeded) throw new RequestBodyTooLargeError("Request body is too large");
		throw error;
	} finally { void reader?.cancel().catch(() => {}); }
}
