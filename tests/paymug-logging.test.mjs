import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-paymug-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({ entryPoints: [join(root, "src/lib/licenses/paymug.ts")], outfile: join(outDir, "paymug.mjs"), bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent" });
const app = await import(pathToFileURL(join(outDir, "paymug.mjs")).href);
const input = { licenseKey: "LICENSE-SECRET-KEY-123", productId: "p", instanceId: "i", instanceUrl: "https://mail.example.com", appVersion: "0.5.5" };

function capture(t, response) {
	const logged = [];
	const realFetch = globalThis.fetch;
	const originals = {};
	for (const level of ["log", "info", "warn", "error", "debug"]) {
		originals[level] = console[level];
		console[level] = (...args) => logged.push(args.map(String).join(" ") + JSON.stringify(args));
	}
	globalThis.fetch = async () => response;
	t.after(() => {
		globalThis.fetch = realFetch;
		Object.assign(console, originals);
	});
	return logged;
}

test("the license key and the response are never logged", async (t) => {
	const logged = capture(t, Response.json({ valid: true, secret: "RESPONSE-BODY-MARKER" }, { status: 200 }));
	await app.callPaymugLicenseApi("activate", input).catch(() => undefined);
	assert.deepEqual(logged.filter((line) => /LICENSE-SECRET-KEY-123|RESPONSE-BODY-MARKER/.test(line)), []);
});

test("a non-JSON 502 reports Paymug as unavailable instead of a SyntaxError", async (t) => {
	capture(t, new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
	await assert.rejects(app.callPaymugLicenseApi("validate", input), /Paymug is temporarily unavailable/);
});

test("a non-JSON 200 is an invalid license response", async (t) => {
	capture(t, new Response("not json", { status: 200 }));
	await assert.rejects(app.callPaymugLicenseApi("validate", input), /invalid license response/);
});
