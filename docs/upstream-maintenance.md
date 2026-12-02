# Reviewed upstream maintenance

## Review 2026-12-02, second round — performance and remaining hardening

Items 6 and 7 of the first round below, except the API-key changes (adopted in the authentication round below, migration 0088) and realtime/push after logout (still open). No migration, no new binding.

### Adopted

| Original commit(s) | Behaviour in this fork |
|---|---|
| `12f7e9d` | The 02:00 cron (and the Node scheduler) runs `PRAGMA optimize=0x10002`. The live D1 database had never been analysed (no `sqlite_stat1`, 73,759 messages, almost all in one mailbox), so every index starting with `mailbox_id` looked equally selective. Measured on a 73,700-message fixture shaped like the live data (105k labels, 18k attachments), over the 276 statements the real list, count, reader, sync and inbound paths send: none slower, 36–51 clearly faster, 1052 ms → 639 ms in total (711 ms with `sqlite_stat1` alone, in case D1 lacks STAT4). Examples: the inbound "Message-ID already names a thread" check, run per message, walked the mailbox (2.3 ms → 0.01 ms); archive conversation labels 104 ms → 0.08 ms; label view 147 ms → 0.05 ms; app sync page 4.4 ms → 0.02 ms. The only plan that gains a table scan is the unthreaded starred list, which before walked an index on `mailbox_id` alone, i.e. the same rows (6.3 → 4.4 ms). `tests/planner-statistics.test.mjs` pins that no hot plan gains a scan and every `indexed by` hint keeps its index. Rollback: remove the job; statistics stay until the next `ANALYZE` replaces them. |
| `55d0f2f` | Orphaned raw MIME under `inbound/` is swept daily at 14:00 UTC (five-minute cron), never while a backup is queued or running (a rescue backup lists every live object and fails when one vanishes) and never younger than 15 days (longer than Cloudflare Queues keep any message, dead-letter queue included). Keys carry their arrival time, so a run continues after the last key it examined (cursor object `maintenance/raw-sweep-cursor`), lists at most 10 pages of 1000 and looks keys up in batches of 90 through `messages_raw_r2_key_idx`; after the backlog that is one list operation a day. A run that finds more than 50 unreferenced objects making up over 10 % of what it examined deletes nothing and warns. B2/S3 and the file bucket gained `list()`. |
| `9e156ee` | Risky attachments (programs and scripts, macro Office files, disguised double extensions, hidden characters; HTML/SVG/disk images/OneNote and archives as warnings; a ZIP's central directory read with two bounded range requests) are flagged in the reader card, the viewer loads the warning lazily with localized reasons (en, de) and keeps Download disabled until agreed. The server answers 409 to a browser download without `acknowledge=1`, also for Wallet opens and for email attachments in Drive (which asks in a confirmation dialog). The installed app authenticates with its own header, which a link cannot supply, and is not held; it shows no warning yet. |
| `28ba951`, `cc78f14`, `12a2afb`, `7b6530a` | Public inbound routes cap bodies while they stream: relay 25 MiB (unsigned requests refused before reading), Resend event 256 KiB before the Svix check and the downloaded raw message 25 MiB, SNS envelope 1 MiB. `/api/inbound/ses` verifies the SNS signature (Amazon certificate from `sns.*.amazonaws.com`, 24 h freshness, SHA-1/SHA-256, bounded certificate cache). Replays need no marker store: the S3 object is deleted once stored, so a repeated notification is answered "already processed". Resend mail gets a bounded header map from the message (200 entries, 2000 characters); authentication results, ARC and trace headers are dropped from it and from SES's header list, because in provider mail they are the sender's claim. The fork has no provider-event routes. |
| `79517c0`, `0f40e2e`, `763a186` | Webhook URLs must be https, without credentials, a host name rather than an IP literal, and not a wildcard-DNS service (nip.io, sslip.io, localtest.me …) or private suffix; checked when saved and again before each delivery. The self-hosted runtime also resolves the host over DoH and requires every address to be public, judged by bytes (hex IPv6 forms such as `::ffff:7f00:1`). Known limit there: the check and the connection resolve separately (DNS rebinding); the target is set by the signed-in owner, and Workers' egress refuses private addresses regardless. The fork has no remote-image proxy, unsubscribe POST or RDAP/URLhaus lookup (`a45ea0a` not applicable). |
| `b8ac37d` | `Cross-Origin-Opener-Policy: same-origin`. The production CSP already had no `unsafe-eval` (only `wasm-unsafe-eval` for the PDF decoder). |
| `f26f53d`, `ba6414d`, `6bced1c` | JMAP Mailbox/get keeps its two grouped count scans in memory per isolate, keyed by the JMAP revision plus the `mail_changes` sequence (labels move only the latter), one hour at most; raw rows are cached and folded per request, so snoozes still end on time. Email/get reads by primary key and applies the scope afterwards; revision chunks run concurrently. D1 Insights show no JMAP statement among the 60 most expensive of the last 7 days, so this guards a future client. Not adopted: the database-backed cache (`93c26ae`, migration), cached Email/query pages (inbox filters depend on the clock), the auto-update part (no auto-update in this fork). |

### Evaluated, not adopted: D1 read replicas (`c78922f`)

Read replication is disabled on the live database (`wrangler d1 info`: `read_replication.mode = disabled`) and the primary runs in EEUR, close to its one user, so a replica would save little latency. Replicas also do not reduce rows read, which is what D1 bills and what dominates here. Correctness would need more than upstream's cookie: inbound mail is written by the queue consumer, so a realtime "new mail" refresh carrying the browser's bookmark can read a replica that does not have it yet; the iOS app sends no cookies and would need the bookmark in a header of its own; Access and the early-request bootstrap would work with the cookie. Revisit if the database moves away from the user or a second region matters.

### Found while measuring

D1 Insights (2026-12-02, SQL text and counts only): 302 M rows read in 24 h for 34.5 k read queries. One statement, the label counts of `/api/messages/counts` (`label-counts.ts`, `indexed by messages_counts_cover_idx` followed by `message_labels` and `folders`), reads about 526 k rows per call and accounts for 255 M of them (84 %); planner statistics do not change it because its join order is forced. Next step: answer it from `message_labels` grouped by folder, or keep it per isolate keyed by the `mail_changes` sequence like the JMAP counts; both need no migration.

### Checks

`node --test tests/planner-statistics.test.mjs tests/raw-sweeper.test.mjs tests/b2-bucket.test.mjs tests/attachment-risk.test.mjs tests/request-body-cap.test.mjs tests/sns-signature.test.mjs tests/ssrf-ipv6-forms.test.mjs tests/app-security-regressions.test.mjs tests/jmap-row-reads.test.mjs tests/jmap-batch-limit.test.mjs` (upstream's tests adapted to the fork, against the real migrations where a database is involved).

## Review 2026-12-02 — security and inbound hardening

Original reviewed from `f9839770` through `4bfd81436d2c5ef647ab6160c5ce85db63239376` (2026-11-30): 268 non-merge commits, about 60 of them security fixes, and the published advisories GHSA-f3p5, -j9c2, -8q9w, -2pwc, -866v, -5whm and -p29w plus the not yet published GHSA-xmp2, -rg7w, -wq38, -xm6f, -cjvr, -8xf8, -5xx6, -fpmw and -p42f.

The live installation runs on Workers with R2 behind Cloudflare Access, so the exposure that does not need a session is inbound mail. This round adopts everything a stranger can trigger by sending a message; the rest is recorded below with its priority.

### Adopted

| Original commit(s) | Behaviour in this fork |
|---|---|
| `15281e6`, `8377967`, `ac1deac1`, `6cca4b3` (preflight part) | postal-mime 4.2.1 (2.x parsed a crafted address header in seconds, 24 s nested). `parseRawMime` runs the linear `mimePreflightReason` scan first and passes nesting and header caps; parser limit errors become `MimeLimitError`. The email handler rejects such mail at SMTP time; the queue drops it instead of retrying. |
| `edbb39c` | Reply splitting is capped at 8 quote levels and "On … wrote:" candidates at 400 characters; the snippet falls back to the raw head if splitting fails, so ">" × 8000 no longer fails intake forever. |
| `7bb9cd4` | The spam link-mismatch regex has bounded quantifiers (was quadratic on unclosed `<a` tags). The fork's unsubscribe reader has no body anchor scan. |
| `a0a6f3d`, `a72b7b5` | `boundParsedEmail` keeps subject, bodies, addresses and Message-IDs inside D1 limits, so an odd message is stored instead of failing the insert. |
| `79d0667`, `6cca4b3` (threading), exact-match follow-up | `resolveThreadId` with a sender: a message only joins a thread its sender already takes part in (exact address match, LIKE wildcards escaped), and its own Message-ID cannot pull it into an existing thread. Imports and JMAP pass no sender and keep their behaviour. |
| `3d7b4e0` | Raw MIME is deleted on queue paths that store nothing. |
| `79ce190` | A forward that failed in the email handler is stored in the rule's mailbox instead of being dropped by the queue. |
| `f070a70`, `59a81fa`, `6cca4b3` (loop marker) | `X-Mailflare-Forwarded` is an HMAC over Message-ID and From, keyed with `CF_TOKEN`/`CF_API_KEY`/`INBOUND_WEBHOOK_SECRET` (unsigned `1` only without any secret). A sender can no longer switch forwarding off with the header, and domain forward rules honour the marker too, so two forwards cannot loop. Account forwarding and the owner's own mailbox forward rules stop for disabled accounts; the mail is still stored. |
| `0001b7b`, `7f5057e` | Inbound mail cannot rename an existing contact; Gravatar is not asked about spam/trash senders; a contact that cannot be stored no longer loses the mail; concurrent first messages of a sender no longer collide on insert. |
| `3227ae4`, `43d656a` | Authentication-Results: only clauses from `mx.cloudflare.net` count, a fail in any clause wins and a pass needs all to agree. DMARC fail, or SPF and DKIM fail, files the message as spam regardless of score, and a known contact no longer offsets the failure. |
| `7a0ac0c` (dispatch part) | No `message.inbound` webhook for spam or trash. |
| `02d56ef`, `5f153ab`, `9285642` | Mail HTML loses popover/invoker attributes; `<area>` gets the link policy and `no-referrer`; frameset documents no longer throw; Insert Link builds the anchor with DOM APIs. |
| `ea68b2c`, `aeb9ff8`, `2ab6f0d` (partly) | Attachment names lose control/bidi characters, dot-only names and are capped at 180 bytes; Content-Disposition carries an ASCII fallback plus RFC 5987 `filename*` (a name above U+00FF made the download answer 500); JMAP downloads send `nosniff`. Public shared-file links die with the message going to trash/spam or the mailbox being disabled and are served as octet-stream. Signed-in downloads keep their type because Wallet and previews rely on it. |
| `9fcd9c8`, `9647c17` | Auto-draft context and the assistant's thread tool leave out spam, trash and other users' drafts; JMAP `EmailSubmission/set` refuses AI drafts that have not been reviewed; MCP results carry `contentTrust: untrusted_third_party_content` and each MCP tool call is logged. |
| `6cca4b3` (rules, auto-reply) | Routing rule patterns that can backtrack catastrophically are refused when saved and skipped when matching; beyond upstream's heuristic, repeats above 32 count as unbounded and more than two repeated wildcards in one sequence are refused (the live installation had no regex rules on 2026-12-02). Matched text is capped at 10,000 characters. Auto-replies no longer make their recipient a "previously emailed" contact. |
| `b960a5b` | The Paymug client no longer logs the license key or the response. |
| `d4b68f4` | The inbound queue consumer waits at most 1 s for a batch (was 5 s). |

No migration. No new binding. postal-mime is the only dependency change.

### Adopted in the authentication round (migration 0088)

| Original commit(s) | Behaviour in this fork |
|---|---|
| `420142f` (GHSA-866v) | Wrong TOTP or recovery codes count per account across all challenges, addresses, the web (`/api/auth/mfa/verify`) and the app (`/api/app/login/mfa`): five per 15 minutes, then `429` with `Retry-After` until the window ends. The attempt is counted before the code is checked, in one conditional update on `users.mfa_failed_attempts`/`mfa_failure_window_started_at` instead of upstream's audit-log rows, so parallel guesses count too; a right code gives its attempt back. Beyond upstream, a login challenge is burnt after five codes (`login_challenges.failed_attempts`), and only one request can consume it. Re-authentication in settings (MFA off, new recovery codes, new API key) goes through the same limit. |
| `a761449` | A TOTP code is accepted once: `users.totp_last_step` is claimed with `UPDATE … WHERE totp_last_step IS NULL OR totp_last_step < step` on every path (web and app sign-in, MFA off, new recovery codes, new API keys); the enrolment code is recorded as used; enrolment and turning MFA off reset it. Recovery codes are consumed by one conditional update as well. New recovery codes now need a current code. |
| `d8ff1a7` | API keys are verified by SHA-256 (`api_keys.key_sha256`, unique index) with a constant-time comparison, for JMAP, `/api/v1` and MCP alike. Unlike upstream, no key has to be issued again: a key with only a bcrypt hash is checked once with bcrypt and its SHA-256 is then stored on the row. New keys still get a bcrypt `key_hash` once at creation, and upgraded keys keep theirs, so a rollback to the previous release accepts every key. Measured in `tests/auth-hardening.test.mjs`: about 56 ms CPU per request with bcrypt cost 10 against about 0.35 ms with SHA-256, database work included. No in-isolate verification cache. |
| `587f362` (GHSA-rg7w) | A password change, a password reset, an administrator setting the password, and turning MFA off revoke every API key of the account (JMAP app passwords, `/api/v1` keys, MCP keys; the ChatGPT OAuth grant in `mcp_oauth_grants` goes with its MCP key) and end the other sessions, including the iPhone app's `dev_` device sessions. Creating an API key needs the current password and, with MFA on, a code (upstream uses a passkey step-up grant, which the fork does not have). |
| `a45ce50` (its `ipBucket`) | The login limiter counts IPv6 clients per /64 (IPv4-mapped addresses as IPv4), so a client cannot take a fresh address from its prefix for every attempt. Upstream applies it to its app-password limiter; here it is the key of `LOGIN_RATE_LIMIT`, which every sign-in, code and re-authentication step uses. |

Backups: the new columns are part of the `users`, `login_challenges` and `api_keys` rows, which backups already copy column by column; backups made before 0088 restore with the defaults (`null`, `0`). No table was added or removed.

Checks: `node --test tests/auth-hardening.test.mjs` (challenge burn, per-account lock including parallel guesses, TOTP and recovery-code reuse across the web, the app and settings, SHA-256 keys and the bcrypt upgrade through JMAP/v1 and MCP, the CPU comparison, revocation on password change/reset/MFA off, re-authentication for new keys, IPv6 /64 keys, backups with and without the columns).

### Not adopted yet, by priority

1. **Account takeover with a stolen session** (GHSA-j9c2 §3, -p29w §3, -8xf8): recovery and forwarding address, forward rules to outside addresses and webhooks change without re-authentication; mutation origin is checked on 68 routes but not centrally in the session resolver (`7652ac2`, `61b3a07`). Needs the fork's own step-up flow; upstream builds it on passkeys (migration 0080).
2. **Aliases** (GHSA-8q9w, `5b7f5d0`): any mailbox owner can create an alias on another domain of the domain owner and take over an address a colleague receives through "Use all domains". Relevant once there is more than one account.
3. **JMAP** (GHSA-5whm, `a86cb4f`, `ccc8b46`; GHSA-2pwc, `26c461c`): folder ids of another mailbox in `Mailbox/set` and `Email/set`; `send_on_behalf` can move/delete; upload blob ids are not validated (R2 treats keys literally, so only B2/S3 would be affected).
4. **Shared-mailbox privacy** (GHSA-j9c2 §4, `f6594ca` and follow-ups, migration `private_draft`): delegates can read colleagues' drafts; contacts listing shows the owner's whole book.
5. **Realtime/push after logout** (GHSA-cjvr, `19b8b19`; a revoked session's open WebSocket and push subscription still outlive it). The attachment warning, raw MIME sweep, SNS signatures, public-URL checks, planner statistics and JMAP row cuts were adopted in the second round above; read replicas were evaluated there and not adopted.

Not applicable: Node host-header reset links (GHSA-f3p5; on Workers the request host is the routed hostname, not a free client value; set `APP_URL` before any Node deployment), ICS ORGANIZER backtracking (the fork has no invite parser), self-hosted SMTP and relay items, the updater pinning (the fork blocks the updater).

### Checks

`node --test tests/mime-address-cpu.test.mjs tests/mime-bounds.test.mjs tests/reply-content-bounds.test.mjs tests/html-scan-bounds.test.mjs tests/thread-participant-exact.test.mjs tests/thread-participant-like.test.mjs tests/inbound-hardening.test.mjs tests/inbound-failed-forward.test.mjs tests/paymug-logging.test.mjs tests/upstream-inbound-security.test.mjs tests/email-html.test.mjs` (upstream's tests, adapted where the fork differs, plus `upstream-inbound-security` against the real migrations).

## Review 2026-10-28

Original: https://github.com/hieunc229/mailflare, reviewed through `f9839770f468b0137c781460372a10d949c4f971`.
Fork source import: `0e9c158`, application source equivalent to upstream `ca41c56` (only deployment configuration/workflow differed).

## Selective adoption

| Original commit | Adopted behavior and fork-specific adaptations |
|---|---|
| `ed045c6` | Domain routing requires domain-administration permission; mailbox-only managers cannot change domain rules. Preserve destinations across domains belonging to the same owner. Keep session cache improvements and gate UI with current user permissions. |
| `af266d9` | Parse MIME essence and allow safe inline formats only; sender inline disposition cannot override this. Reject comma-joined MIME metadata before filename inference. Retain private/no-store, authentication, PDF.js and native Wallet behavior. |
| `3bbd197` | Atomic queued→sending claim and transactional cancellation (message status and job removal roll back together on failure). Load attachments before the claim so storage failures remain retryable; cancellation during loading still wins. No additional MCP features added. |
| `c92db8a` | Contact enrichment failure no longer rolls back stored imported mail. Preserve staging and import checkpoints. Do not log contact values/SQL. |
| `07c4d56` | Persist Reply-To for inbound/imported messages and JMAP drafts, use it for manual replies. Old message details recover it from the existing bounded header read, alongside unsubscribe metadata. |
| `4479b5b` | Batch JMAP requests within D1's parameter cap; split mailbox scopes as well as requested IDs (including >100 mailbox grants), dedupe, preserve thread order, do not disclose SQL to clients or logs. |

These are adapted ports, not a wholesale merge. Original license/copyright remains in LICENSE. Performance indexes, other database backends, Vite+, new icons, read-receipt tracking, external spam intelligence and optional calendar/reminder features are deferred. Existing UI, classifier, Paperless, OAuth, backup and caching behavior remain part of this fork.

## Migration and compatibility

`0083_message_reply_to.sql` adds a nullable `messages.reply_to` column. No table is created/removed, so existing backup table coverage remains correct. Export/restore already includes table columns dynamically. Apply the additive migration **before** publishing code that selects the new column. Existing messages keep null; bounded MIME-header fallback handles them without bulk rewriting mail. Migration numbering belongs to this fork; do not reuse upstream 0061.

Old application code tolerates the extra nullable column. Rollback: revert this application change through the existing Git→Cloudflare pipeline, **leave the column and recorded migration in place**, and forward-fix. Old migration-status UI may flag a newer migration; do not delete mail or roll back the full database to clear it. Restore tests must cover both old records without reply_to and new records containing it.

The `sending` job status is a TypeScript enum addition to an existing text column. A successfully claimed job must not be automatically reset to queued if provider delivery may already have begun. Provider/crash ambiguity cannot be solved by blindly retrying; inspect such jobs separately. Ordinary pre-claim attachment failures remain queued and retryable.

## Checks

- `npm run test:upstream-fixes`: permission isolation, inline MIME rejection, simultaneous cancellation/delivery, duplicate consumers, contact failures, Reply-To and legacy headers, D1 batch bounds, Wallet/PDF behavior, backup round trips.
- Import/Gmail/MBOX and JMAP-import suites cover existing data workflows.
- Build plus browser attachment preview, desktop/mobile mailbox flow checks. Fixtures contain synthetic data; no live mail is sent.
- Existing project-wide TypeScript errors are tracked separately; these ports must introduce none.

## Weekly observation

`.github/workflows/upstream-watch.yml` runs Monday **07:23 UTC** (08:23 CET / 09:23 CEST) and supports manual dispatch. It has read-only repository permission and creates a 30-day GitHub Actions artifact plus a run summary. It never executes upstream code, merges, pushes, changes dependencies, migrates or deploys. GitHub schedules can be delayed and require Actions to remain enabled.

`scripts/upstream/baseline.json` records the last **reviewed**, not merged, upstream SHA. After reviewing new commits, record adoption/deferral here and advance that cursor deliberately. History rewrites stop the comparison for manual review. The priority flag is a filename/subject heuristic, not a security finding. Lockfile audit warnings are not automatically treated as reachable production vulnerabilities. Audit transport/JSON failures fail the watch job rather than pretending there are no warnings.

Local reproduction:

```sh
UPSTREAM_OUTPUT=/tmp/mailflare-upstream-review node scripts/upstream/report.mjs
npm audit --omit=dev --json
```

At the initial run the cursor matches upstream, so zero new commits is expected. Known dependency warnings (including DOMPurify, Next, MCP SDK) need separate runtime-specific assessment; these source fixes do not claim to resolve them. No forced dependency update is performed.
