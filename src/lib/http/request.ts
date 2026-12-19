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

type Unescape = { transform(chunk: Uint8Array): Uint8Array; flush(): Uint8Array };

/**
 * Writes each "\/" of a JSON byte stream as "/", which means the same, one chunk at a time. A backslash
 * that ends a chunk is held back until the next byte shows what it escapes, so the count does not
 * depend on where the stream was split. The result may be a view of the chunk it was read from.
 */
function unescapeSlashes(): Unescape {
	let pending = false;
	return {
		transform(chunk) {
			let length = 0, index = 0;
			if (pending) {
				pending = false;
				if (chunk[0] === SLASH) { chunk[length++] = SLASH; index = 1; }
				else if (chunk.length) return concat(Uint8Array.of(BACKSLASH, chunk[0]), this.transform(chunk.subarray(1)));
				else { pending = true; return chunk; }
			}
			for (; index < chunk.length; index += 1) {
				const byte = chunk[index];
				if (byte === BACKSLASH) {
					if (index + 1 === chunk.length) { pending = true; break; }
					const next = chunk[index + 1];
					if (next !== SLASH) chunk[length++] = byte;
					chunk[length++] = next;
					index += 1;
					continue;
				}
				chunk[length++] = byte;
			}
			return chunk.subarray(0, length);
		},
		flush() {
			const rest = pending ? Uint8Array.of(BACKSLASH) : new Uint8Array(0);
			pending = false;
			return rest;
		},
	};
}

function concat(first: Uint8Array, second: Uint8Array): Uint8Array {
	const joined = new Uint8Array(first.length + second.length);
	joined.set(first);
	joined.set(second, first.length);
	return joined;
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
async function consumeBody<T>(request: Request | Response, maxBytes: number, consume: (response: Response) => Promise<T>, unescape?: Unescape): Promise<T> {
	// Each "\/" is two bytes on the way for one that is held, so such a body may be twice the limit.
	assertRequestSize(request, unescape ? 2 * maxBytes : maxBytes);
	const reader = request.body?.getReader();
	let bytes = 0, exceeded = false;
	const body = reader ? new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const part = await reader.read();
				const read = part.done ? unescape?.flush() : unescape ? unescape.transform(part.value) : part.value;
				if (part.done && !read?.byteLength) { controller.close(); return; }
				const chunk = read ?? new Uint8Array(0);
				bytes += chunk.byteLength;
				if (bytes > maxBytes) {
					exceeded = true;
					void reader.cancel().catch(() => {});
					controller.error(new RequestBodyTooLargeError("Request body is too large"));
					return;
				}
				// An unescaped chunk is a view of a longer one; copy it once it is known to fit, so the longer one can go.
				controller.enqueue(unescape && chunk.byteLength !== chunk.buffer.byteLength ? Uint8Array.from(chunk) : chunk);
				if (part.done) controller.close();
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
