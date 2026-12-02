import assert from "node:assert/strict";
import test from "node:test";

import { analyzeUrls } from "../src/lib/spam/analyzers/urls.ts";

const prepared = { urlDomains: [] };
const time = (fn) => {
	const started = Date.now();
	fn();
	return Date.now() - started;
};

test("many unclosed anchors do not make the spam link check quadratic", () => {
	const html = "<a ".repeat(80_000);
	assert.ok(time(() => analyzeUrls({ html }, prepared)) < 1500);
	const withHref = '<a href="http://x.example/'.repeat(8_000);
	assert.ok(time(() => analyzeUrls({ html: withHref }, prepared)) < 1500);
});

test("a mismatched displayed link is still flagged", () => {
	const mismatch = '<a href="https://evil.example/x">https://bank.example/login</a>';
	assert.equal(analyzeUrls({ html: mismatch }, prepared).some((s) => s.id === "displayed_link_mismatch"), true);
});
