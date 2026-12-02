# Reviewed upstream maintenance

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

### Not adopted yet, by priority

1. **Account takeover with a stolen session** (GHSA-j9c2 §3, -p29w §3, -8xf8): recovery and forwarding address, forward rules to outside addresses and webhooks change without re-authentication; mutation origin is checked on 68 routes but not centrally in the session resolver (`7652ac2`, `61b3a07`). Needs the fork's own step-up flow; upstream builds it on passkeys (migration 0080).
2. **Second factor** (GHSA-866v, `420142f`, `a761449`): wrong TOTP codes do not burn the login challenge or count per account; a code can be replayed within its 90 s window. Needs `users.totp_last_step` and a failure counter (migration).
3. *(adopted 2026-12-02, see "Access control" below)* Aliases.
4. *(adopted)* JMAP folder scope, write gate and upload ids.
5. *(adopted without the `private_draft` migration)* Shared-mailbox privacy.
6. **Realtime/push after logout** (GHSA-cjvr, `19b8b19`), **API keys revoked on security changes** (`587f362`), **dangerous attachment warning** (`9e156ee`), **orphaned raw MIME sweep** (`55d0f2f`), **SNS signature verification** (`12a2afb`, only if SES receiving is used), **public-URL checks for webhooks and SSRF IPv6 forms** (Node/Docker only; Workers egress refuses private addresses).
7. **Performance**: API keys are verified with bcrypt cost 10 on every JMAP/MCP/v1 request (`d8ff1a7` moves them to SHA-256, migration plus reissue); daily `PRAGMA optimize` for planner statistics (`12f7e9d`, measure against the fork's `indexed by` hints first); D1 read replicas through `withSession` (`c78922f`); JMAP polling row cuts (`f26f53d`, `93c26ae`).

Not applicable: Node host-header reset links (GHSA-f3p5; on Workers the request host is the routed hostname, not a free client value; set `APP_URL` before any Node deployment), ICS ORGANIZER backtracking (the fork has no invite parser), self-hosted SMTP and relay items, the updater pinning (the fork blocks the updater).

### Access control (adopted 2026-12-02, builds on the inbound round)

| Original commit(s) | Behaviour in this fork |
|---|---|
| `5b7f5d0` (GHSA-8q9w) | Only the domain owner, or an account they created with mailbox management, may add an alias on the owner's domains (the rule for creating a mailbox). The conflict check compares addresses the way inbound routing does (dots and `+tags` ignored) and refuses an address another mailbox receives through "Use all domains". Account and mailbox creation by an admin keep the fork's decided precedence of explicit addresses (`account-alias-selection`). |
| `a86cb4f`, `ccc8b46` (GHSA-5whm) | `Mailbox/set` update and destroy answer `notFound` for a folder that is not in the mailbox named in the id; renaming needs `full_access`; the destroy update and the in-use count are scoped by mailbox. `Email/set` already checked labels against the message's mailbox (`invalidProperties`) and now also caps them at 50. Moving or deleting needs `full_access`; `send_on_behalf` keeps flags and deleting its own drafts, and a patch that restates the current place is not a move. |
| `26c461c` (GHSA-2pwc) | Upload blob ids must be `upl_*`; `FileBucket` and `B2Bucket` refuse keys with `.` or `..` segments. |
| GHSA-p29w §4 | The fork has no MCP `cancel_scheduled_send`. Its MCP mail tools already require what the REST routes require (drafting `send_on_behalf`, moving `full_access`, sending through review); a test keeps it that way. |
| `1c66b04`, `8dfd583`, `abdec09` (contacts part) | A delegate who is not the mailbox owner sees a contact (name, avatar) and may rename it, change its avatar or block it only when the address appears as sender, To or Cc on that mailbox's mail. The LIKE prefilter escapes `%`, `_` and `!`; the verdict is an exact address match. The owner's own-address contact was already protected. |
| `66f7237` | Already in the fork: MBOX, Gmail and sent-sync runs re-check that the account is enabled and still manages the mailbox. Covered by a test. |
| `f6594ca`, `3b2cdbd`, `803b9ff`, `7b47681`, `abdec09` (templates) | Drafts and composer templates are private to `messages.userId` (`draftsVisibleTo`, `isOthersDraft` in `src/lib/email/draft-access.ts`): lists, search, counts, navigation, read-all and bulk scopes, the reader, thread, original, attachments, star/status/bulk/organize writes, forward sources, Drive attachments, mbox export, `/api/v1/messages`, the app sync, the assistant and MCP tools, JMAP `Email/get`/`query`/`set`, `Thread/get`, mailbox counts and blobs. The filter reads only `status` and `id` of the row, so the covering indexes still cover. |
| `d0cf010`, `8ce2c0d` (GHSA-5xx6) | Public Drive links stop for a disabled owner and for an item whose folder (or any ancestor) is in the trash; "Shared with me" leaves out items under a trashed folder; another user's draft attachments cannot be trashed or deleted through Drive; template attachments are not listed. Not adopted: the risk acknowledgement on Drive downloads (the fork has no attachment risk gate) and the list of unfinished uploads (owners could already cancel them). |

**Limitation versus upstream.** Without upstream's `messages.private_draft` column the rule follows the status: a draft its author moves to Trash or Archive is visible to the mailbox's readers again. A migration-backed flag can follow once migration 0088 is settled. Single-user installations are not affected.

### Checks

`node --test tests/mime-address-cpu.test.mjs tests/mime-bounds.test.mjs tests/reply-content-bounds.test.mjs tests/html-scan-bounds.test.mjs tests/thread-participant-exact.test.mjs tests/thread-participant-like.test.mjs tests/inbound-hardening.test.mjs tests/inbound-failed-forward.test.mjs tests/paymug-logging.test.mjs tests/upstream-inbound-security.test.mjs tests/email-html.test.mjs` (upstream's tests, adapted where the fork differs, plus `upstream-inbound-security` against the real migrations). Access control: `node --test tests/upstream-access-control.test.mjs tests/draft-visibility.test.mjs`.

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
