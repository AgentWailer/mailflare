# Large files as download links: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Send files of up to 5 GB from the web composer. Recipients download them from a public page on `files.steffenvonlindern.de`. Small files still go as attachments.

**Architecture:**
- Large files go straight into the draft through a resumable multipart upload to R2, the same pattern as Drive.
- At send, files over the in-memory budget are never read. Their rows move to the sent message with `delivery = 'link'`.
- At delivery, one shared step (`prepareLinkedAttachments`) works for every provider. It creates one `shared_links` row per message and adds a download block to the body.
- `worker.ts` routes the files host to a hand-written handler before vinext runs, so no app route is reachable there.

**Tech Stack:** Cloudflare Workers, D1/Drizzle, R2 multipart, vinext/React composer, node:test with esbuild bundles over local SQLite (pattern: `tests/app-send-attachments.test.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-18-large-file-links-design.md`

## Global Constraints

- Public host: `FILES_ORIGIN` = `https://files.steffenvonlindern.de`. Without it the link feature is off. The composer refuses oversized files with an explanation, and `/api/send` answers `409 { code: "LINKS_UNAVAILABLE" }`.
- Files host answers only `GET /d/<token>` and `GET /d/<token>/<attachmentId>`. Everything else gets a plain `404`, decided before vinext is called.
- Files-host responses carry these headers:
  - `Cache-Control: private, no-store`
  - `X-Robots-Tag: noindex`
  - `Referrer-Policy: no-referrer`
  - a strict CSP: `default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; frame-ancestors 'none'` on the page, `default-src 'none'; sandbox` on files
  - no cookies
- Token: 32 random bytes, base64url, unique.
- Limits:
  - 5 GB per linked file (`5_000_000_000`)
  - 10 GB of linked files per message (`10_000_000_000`)
  - upload threshold 8 MB (`8_000_000`)
  - part size 64 MiB (reuse `DRIVE_PART_BYTES`)
  - the 25 MB cap (`MAX_ATTACHMENT_SIZE`, `MAX_TOTAL_ATTACHMENT_SIZE`) applies only to bytes read into memory
- Expiry is 7, 30 or 90 days, default 30, counted from delivery. Only the composer offers a choice.
- A linked file is never read whole into Worker memory. Upload goes in parts, send moves rows, download streams.
- Access ends when the link is expired or revoked, or when the message is in `trash` or `spam`, the attachment is trashed, or the mailbox is disabled.
- Expired, revoked and unknown tokens get the same neutral page.
- The download count goes up for a request that starts at byte 0 (no `Range`, or `Range: bytes=0-…`).
- The old `shared_attachment_links` table and `/api/shared-files/[id]` route stay in place but are no longer written.
- Tabs, `*-utils.ts` and `*-types.d.ts` siblings, `NextResponse.json({ error }, { status })`.
- Write every user-visible string to `src/lib/i18n/en.json` and `public/locales/de.json`.
- Hand-write migration `0092` in the generated style, then run `npm run db:bundle`.

## Review Focus

1. **Upload breaks off mid-way and the same file is picked again.** It resumes from the recorded parts instead of starting over (Task 3, resume test).
2. **The draft is deleted, or the composer closed, while an upload is pending.** The multipart upload is aborted and the parts are gone. Nothing is left in R2 under `attachments/<draftId>/` (Task 3 and Task 8).
3. **A send where the draft's linked file sits next to small files, with Cloudflare as provider.** Small files over 3 MB also become links, under the same single link. The message stays under 5 MiB (Task 4).
4. **A scheduled or undo-window send.** The queue path must not load `delivery = 'link'` rows into memory or count them against 25 MB. An undone send creates no `shared_links` row (Task 4).
5. **The original message of a forwarded link is moved to trash.** The forward's link stops serving the file. Deleting the original removes the forward's reference row by cascade (Task 5).

---

### Task 1: Schema, migration and link core

**Files:**
- Create: `drizzle/migrations/0092_shared_links.sql`
- Modify: `src/db/schema/index.ts` (next to `messageAttachments`, around line 404)
- Create: `src/lib/email/shared-links.ts`, `src/lib/email/shared-links-utils.ts`, `src/lib/email/large-file-policy.ts`
- Modify: `env.d.ts` (`FILES_ORIGIN?: string`, `FILES_RATE_LIMIT?: RateLimit`)
- Test: `tests/shared-links.test.mjs`

**Interfaces:**
- Produces, in the schema:
  - `messageAttachments.delivery: "attached" | "link"`, default `"attached"`.
  - `sharedLinks`: `id`, `token` (unique), `messageId` (FK messages, cascade, unique), `createdBy` (FK users, cascade), `expiresAt`, `revokedAt` (nullable), `createdAt`.
  - `sharedLinkFiles`: `linkId` (FK cascade), `attachmentId` (FK `message_attachments`, cascade), `downloadCount` (default 0), `lastDownloadedAt`. Primary key (`linkId`, `attachmentId`).
  - `messageLinkedFiles`: `messageId` (FK cascade), `attachmentId` (FK `message_attachments`, cascade), `createdAt`. Primary key on both. It holds a draft's or forward's reference to another message's linked file.
  - `attachmentUploads`: `id`, `messageId` (FK cascade), `filename`, `contentType`, `size`, `r2Key` (unique), `uploadId`, `partSize`, `fingerprint`, `createdAt`, `updatedAt`.
  - `attachmentUploadParts`: `uploadId` (FK `attachment_uploads.id`, cascade), `partNumber`, `etag`. Primary key on both.
- Produces, in `large-file-policy.ts`:
  - `LINK_FILE_MAX_BYTES = 5_000_000_000`
  - `LINK_MESSAGE_MAX_BYTES = 10_000_000_000`
  - `LINK_UPLOAD_THRESHOLD_BYTES = 8_000_000`
  - `LINK_EXPIRY_DAYS = [7, 30, 90] as const`
  - `DEFAULT_LINK_EXPIRY_DAYS = 30`
  - `LINK_UPLOAD_ABANDON_MS = 24 * 60 * 60_000`
  - `getFilesOrigin(env): string | null`. It accepts only `https:` (or `http:` on localhost) and returns the origin without a trailing slash.
- Produces, in `shared-links-utils.ts`:
  - `newLinkToken(): string`
  - `normalizeExpiryDays(value: unknown): 7 | 30 | 90`, which falls back to 30
  - `sharedLinkUrl(origin: string, token: string): string`, which returns `${origin}/d/${token}`
- Produces, in `shared-links.ts`:
  - `ensureSharedLink(env, { messageId, userId, attachmentIds: string[], expiryDays }): Promise<{ token: string; expiresAt: Date }>`. Idempotent per message: a second call returns the existing row and adds missing files with `onConflictDoNothing`.
  - `resolveSharedLink(env, token): Promise<{ link, files: { attachmentId, filename, size, contentType, r2Key, downloadCount }[]; senderAddress: string } | null>`. Returns null for an unknown, expired or revoked token, a message in trash or spam, or a disabled mailbox. Leaves out trashed attachments.
  - `revokeSharedLink(env, messageId): Promise<boolean>`
  - `recordDownload(env, linkId, attachmentId): Promise<void>`
  - `getSharedLinkSummary(env, messageId, origin): Promise<SharedLinkSummary | null>`, where `SharedLinkSummary = { url; expiresAt; revokedAt; files: { attachmentId; filename; size; downloadCount }[] }`

- [ ] **Step 1: Write failing tests in `tests/shared-links.test.mjs`.** Use the SQLite and migration harness from `tests/app-send-attachments.test.mjs`. Tests:
  - `migration 0092 adds delivery with default attached`
  - `ensureSharedLink is idempotent per message`: two calls give the same token, one row, the union of files
  - `token is 43 base64url characters and unique over 1000 draws`
  - `resolveSharedLink refuses expired, revoked, trash, spam and disabled mailbox` (one case each, all `null`)
  - `deleting the message cascades link and files`
  - `normalizeExpiryDays maps 7/30/90 and falls back to 30 for 1, "x", undefined`
  - `getFilesOrigin rejects http on a public host and strips a trailing slash`
- [ ] **Step 2: Run the tests and confirm they fail.** Run `node --test tests/shared-links.test.mjs`. Expected: FAIL, because the module and the migration are missing.
- [ ] **Step 3: Implement the migration, the schema and the three modules.** Then run `npm run db:bundle`.
- [ ] **Step 4: Run the tests and confirm they pass.** Run `node --test tests/shared-links.test.mjs && npx tsc --noEmit --incremental false`. Expected: PASS, no type errors.
- [ ] **Step 5: Commit** with message `feat(links): schema and core for shared download links`.

### Task 2: Files host handler and download page

**Files:**
- Create: `src/lib/files-host/handler.ts`, `src/lib/files-host/page.ts` (HTML), `src/lib/files-host/range-utils.ts`
- Modify: `worker.ts`. At the top of `fetch`, before the `/api/realtime` branch, add: `if (isFilesHost(request, env)) return handleFilesHostRequest(request, env);`
- Modify: `wrangler.jsonc`. Add ratelimit `FILES_RATE_LIMIT`, `namespace_id` `"1003"`, `simple { limit: 60, period: 60 }`. Then run `npm run cf-typegen`.
- Test: `tests/files-host.test.mjs`

**Interfaces:**
- Consumes: `resolveSharedLink`, `recordDownload`, `getFilesOrigin` (Task 1).
- Produces:
  - `isFilesHost(request: Request, env): boolean`. True when the request host equals the host of `getFilesOrigin(env)`.
  - `handleFilesHostRequest(request: Request, env: CloudflareEnv): Promise<Response>`
  - `parseRange(header: string | null, size: number): { start: number; end: number } | "unsatisfiable" | null`. Handles `bytes=a-b`, `bytes=a-` and the suffix `bytes=-n`. Multi-range headers count as `null` and get a full response.

- [ ] **Step 1: Write failing tests.**
  - A router table. Each of these paths is `404` with an empty-ish text body and no `Set-Cookie`: `/`, `/login`, `/api/auth/me`, `/api/send`, `/api/realtime`, `/_next/data/x`, `/d`, `/d/`, `/d/<token>/x/y`, `POST /d/<token>`, `/inbox`.
  - `GET /d/<valid>` is `200 text/html` with every Global Constraints header. The body holds each filename and size and the expiry date, and not the subject.
  - `GET /d/<expired>` and `GET /d/<unknown>` give byte-identical bodies with status `404`. The body holds the sender address and the de/en "expired" copy chosen by `Accept-Language`.
  - `GET /d/<valid>/<attId>` is `200` with `Content-Length`, `ETag`, `Accept-Ranges: bytes` and `Content-Disposition: attachment` with the original name. Content-Type is `application/octet-stream`.
  - Ranges: `bytes=0-9` gives `206`, 10 bytes and `Content-Range: bytes 0-9/<size>`. `bytes=100-` gives `206`. `bytes=-5` gives the last 5 bytes. `bytes=<size>-` gives `416`.
  - Counting: `downloadCount` goes 0 → 1 after a full GET, stays 1 after `bytes=100-`, and goes to 2 after `bytes=0-`.
  - An attachment id of another message under a valid token gives `404`.
  - With a rate limiter mock that returns `success: false`, the answer is `429`.
- [ ] **Step 2: Run the tests and confirm they fail.** Run `node --test tests/files-host.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Use `env.BUCKET.get(key, { range: { offset, length } })` for ranges.
  - Use `object.httpEtag` for the ETag.
  - The rate-limit key is `files:${CF-Connecting-IP}`.
  - The page is a template string from `page.ts` with every value HTML-escaped. It shows the app name from `getBranding` when that is cheap, or "Mailflare". It loads no scripts.
- [ ] **Step 4: Run the tests and confirm they pass.** Run `node --test tests/files-host.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(links): public files host with download page and ranged downloads`.

### Task 3: Resumable upload into a draft

**Files:**
- Create: `src/app/api/drafts/[id]/uploads/route.ts` (POST start)
- Create: `src/app/api/drafts/[id]/uploads/[uploadId]/route.ts` (PUT part, POST complete, DELETE abort)
- Create: `src/lib/email/attachment-uploads.ts`
- Modify: `src/lib/email/message-cleanup.ts`. Deleting a message aborts its pending `attachment_uploads` before the rows cascade.
- Test: `tests/draft-uploads.test.mjs`

**Interfaces:**
- Consumes: the schema from Task 1, `DRIVE_PART_BYTES`, `DRIVE_MAX_PARTS`, the limits in `large-file-policy.ts`, and `userOwnsDraft` (as `/api/send` uses it).
- Produces these routes:
  - `POST /api/drafts/:id/uploads` with body `{ name, size, contentType, fingerprint }`. Answers `{ id, partSize, parts, uploaded: number[], resumed?: true }`, or `{ attachment }` for size 0. Refuses `413` when `size > LINK_FILE_MAX_BYTES` or when the draft's linked total would pass `LINK_MESSAGE_MAX_BYTES`. Refuses `409 LINKS_UNAVAILABLE` without `FILES_ORIGIN`.
  - `PUT …/:uploadId?part=n` with a raw body. Answers `{ partNumber, etag }`.
  - `POST …/:uploadId`. Completes the upload and inserts a `message_attachments` row with `delivery: "attached"` (decided at send), `disposition: "attachment"` and `r2Key` `attachments/<draftId>/<attId>/<filename>`. Answers `{ attachment: ComposeStoredAttachment }`.
  - `DELETE …/:uploadId`. Aborts the upload and removes its rows.
- Produces in `attachment-uploads.ts`: `abortMessageUploads(env, messageId): Promise<void>` and `abortAbandonedUploads(env, olderThan: Date): Promise<number>`.

- [ ] **Step 1: Write failing tests.** Use the file bucket from `server/runtime/env.ts`, which supports multipart. Tests:
  - `start, three parts, complete gives one attachment row with the full bytes`
  - `the same name, size and fingerprint resumes and reports uploaded parts`
  - `a wrong part size is 400`
  - `complete with a missing part is 409`
  - `another user's draft is 404`
  - `size over 5 GB is 413`
  - `without FILES_ORIGIN it is 409 LINKS_UNAVAILABLE`
  - `deleting the draft aborts a pending upload and leaves no object under attachments/<draftId>/`
- [ ] **Step 2: Run the tests and confirm they fail.** Run `node --test tests/draft-uploads.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Mirror `src/app/api/drive/upload/*`, with `uploadPart(partNumber, request.body)` and recorded etags.
- [ ] **Step 4: Run the tests and confirm they pass.** Run `node --test tests/draft-uploads.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(links): resumable large-file upload into drafts`.

### Task 4: Send path for every provider

**Files:**
- Modify: `src/lib/email/attachments.ts`. In `loadMessageAttachmentContents(env, messageId)`, change the return type to `Promise<{ contents: AttachmentContent[]; linked: string[] }>`.
  - Rows with `delivery = 'link'` go to `linked`.
  - Otherwise, take the largest-first fill that keeps bytes in memory at or under `MAX_TOTAL_ATTACHMENT_SIZE`. Every file over `MAX_ATTACHMENT_SIZE`, or that would pass the total, goes to `linked` and is not read.
  - Update every caller: `src/app/api/send/route.ts`, `src/lib/email/send.ts` (queue path), and any others `grep` finds.
- Create: `src/lib/email/linked-attachments.ts`, which replaces `prepareCloudflareAttachments`.
- Delete: `src/lib/email/cloud-attachment-utils.ts`. Stop importing `getOrCreateSharedAttachmentUrl` (leave `shared-attachments.ts` until the later cleanup).
- Create: `src/lib/email/link-block-utils.ts` for the body block, in de and en.
- Modify: `src/lib/email/send.ts`
  - `SendEmailInput` gains:
    - `linkedAttachmentIds?: string[]`: rows of `sourceDraftId` to move
    - `linkedReferenceIds?: string[]`: `message_linked_files` of the draft to carry over
    - `sourceDraftId?: string`
    - `linkExpiryDays?: 7 | 30 | 90`
    - `linkLocale?: "de" | "en"`
  - The publish batch moves those rows to `messageId` with `delivery: 'link'`, and re-points `message_linked_files` from the draft to the new message, in the same `db.batch`.
  - The payload keeps `linkExpiryDays` and `linkLocale`.
  - `deliverEmail` calls `prepareLinkedAttachments` for every provider.
- Modify: `src/app/api/send/route.ts` and `src/app/api/send/utils.ts`
  - Parse `linkExpiryDays` (form field and JSON).
  - `linkLocale` comes from `getRequestLocale()`.
  - Refuse `409 { code: "LINKS_UNAVAILABLE" }` when anything would be linked and `getFilesOrigin(env)` is null.
- Modify: `src/app/api/attachment-policy/route.ts`. Add `linksEnabled`, `linkFileMaxBytes`, `linkMessageMaxBytes` and `uploadThresholdBytes`.
- Test: `tests/send-linked-attachments.test.mjs`

**Interfaces:**
- Consumes: `ensureSharedLink`, `sharedLinkUrl`, `getFilesOrigin` (Task 1). Draft rows created in Task 3.
- Produces: `prepareLinkedAttachments(env, provider: "cloudflare" | "resend" | "ses", input: { messageId; userId; attachments: AttachmentContent[]; html?; text?; subject; headers; expiryDays; locale }): Promise<{ attachments: AttachmentContent[]; html?: string; text?: string }>`. It takes the linked rows from the database (`delivery = 'link'` on the message, plus its `message_linked_files`).
  - For Cloudflare, it keeps today's rule: more than 3 MB, or a total over 5 MiB minus 256 KiB, means link. It marks those rows `delivery = 'link'`.
  - Resend and SES attach everything in memory.
  - It returns the unchanged body when nothing is linked.

- [ ] **Step 1: Write failing tests.** Real routes over SQLite, as in `tests/app-send-attachments.test.mjs`. The provider is a probe, and the test parametrises its name.
  - `a 60 MB draft file is linked and never read`: wrap `BUCKET.get` to throw for that key. The provider gets 0 attachments. The body holds `https://files.example.test/d/` and the filename. One `shared_links` row exists with an expiry of 30 days.
  - `linkExpiryDays 7 gives an expiry 7 days after delivery`
  - `cloudflare: a 4 MB in-memory file next to a linked one joins the same link`
  - `resend: a 4 MB file stays attached`
  - `undoSeconds 10 then cancel-schedule creates no shared_links row`, and the moved row is back on the restored draft
  - `queue delivery after undo window links without loading the linked row`
  - `no FILES_ORIGIN with a 60 MB draft file is 409 LINKS_UNAVAILABLE and nothing is sent`
  - `the body block is German when the request locale is de`
  - `the draft is gone after send and the linked object still exists`
- [ ] **Step 2: Run the tests and confirm they fail.** Run `node --test tests/send-linked-attachments.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Also check `cancel-schedule`. It turns the sent message back into a draft, so its rows stay with that message. Confirm that no `shared_links` row exists yet at that point, because links are created only in `deliverEmail`.
- [ ] **Step 4: Run the tests and confirm they pass.** Run `node --test tests/send-linked-attachments.test.mjs tests/app-send-attachments.test.mjs tests/app-security-regressions.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(links): link oversized files for every provider at delivery`.

### Task 5: Forwarding references linked files

**Files:**
- Modify: `src/lib/email/attachments.ts` (`copyMessageAttachments`). For each row with `delivery = 'link'`, insert `messageLinkedFiles { messageId: toMessageId, attachmentId: row.id }` instead of copying the bytes. Return those entries with `linked: true`.
- Modify: `src/app/api/drafts/[id]/route.ts` (GET). Include the referenced files as attachments with `linked: true` and `sourceMessageId`.
- Modify: `src/lib/email/shared-links.ts` (`resolveSharedLink`). For a referenced file, apply the trash, spam and disabled checks to the original message too.
- Test: extend `tests/send-linked-attachments.test.mjs`

**Interfaces:**
- Consumes: `messageLinkedFiles` (Task 1), `prepareLinkedAttachments` (Task 4, which already reads `message_linked_files`).
- Produces: `AttachmentMetadata` gains optional `linked?: true` and `sourceMessageId?: string`.

- [ ] **Step 1: Write failing tests.**
  - `forwarding a message with a linked file copies no bytes and the forward's link serves the original object`
  - `trashing the original makes the forward's link 404`
  - `deleting the original removes the forward's reference row`
- [ ] **Step 2: Run the tests and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and confirm they pass.** Run `node --test tests/send-linked-attachments.test.mjs tests/files-host.test.mjs`.
- [ ] **Step 5: Commit** with message `feat(links): forwards reference the original linked files`.

### Task 6: Sent view, copy and end a link

**Files:**
- Create: `src/app/api/messages/[messageId]/shared-link/route.ts`. GET returns the summary, DELETE revokes. Both need mailbox `write` access, via `getMailboxAccessLevel`.
- Modify: the message detail payload that `conversation-thread.tsx` reads. Add `sharedLink?: SharedLinkSummary` for outbound messages.
- Modify: `src/components/messages/conversation-thread.tsx`. Linked files show a `Link2` icon, the "valid until" date and the download count, plus the actions "Copy link" and "End link". An ended link shows "ended".
- Create: `src/components/messages/shared-link-utils.ts` for formatting.
- Modify: `src/lib/i18n/en.json` and `public/locales/de.json` with these keys:
  - `sharedLink.validUntil`
  - `sharedLink.downloads` (plural)
  - `sharedLink.copy`, `sharedLink.copied`
  - `sharedLink.end`, `sharedLink.endConfirm`
  - `sharedLink.ended`, `sharedLink.expired`
- Test: `tests/shared-link-route.test.mjs`. Browser coverage comes in Task 8.

**Interfaces:**
- Consumes: `getSharedLinkSummary`, `revokeSharedLink` (Task 1).

- [ ] **Step 1: Write failing tests.**
  - `GET returns url, expiry and counts for the owner`
  - `a read-only shared mailbox user gets 403 on DELETE`
  - `DELETE sets revokedAt and the files host then answers the expired page`
- [ ] **Step 2: Run the tests and confirm they fail.**
- [ ] **Step 3: Implement the route and the UI.**
- [ ] **Step 4: Run the tests and confirm they pass.** Also run `npx tsc --noEmit --incremental false && npm run lint`.
- [ ] **Step 5: Commit** with message `feat(links): show, copy and end download links on sent mail`.

### Task 7: Cleanup in the nightly cron

**Files:**
- Create: `src/lib/email/shared-link-retention.ts`
- Modify: `src/lib/maintenance/schedule.ts`. Add `runSharedLinkRetention` to `tasks` and to `daily` at minute `40`.
- Test: `tests/shared-link-retention.test.mjs`, plus one line in the existing schedule test if there is one (`grep -l workerTasks tests`)

**Interfaces:**
- Produces: `runSharedLinkRetention(env): Promise<void>`. It deletes `shared_links` rows whose `max(expiresAt, revokedAt)` is more than 90 days ago, then calls `abortAbandonedUploads(env, now - LINK_UPLOAD_ABANDON_MS)` from Task 3.

- [ ] **Step 1: Write failing tests.**
  - `a link expired 91 days ago is deleted, one expired 89 days ago stays`
  - `an upload untouched for 25 hours is aborted, one from 23 hours ago stays`
  - `workerTasks at 02:40 UTC includes runSharedLinkRetention`
- [ ] **Step 2: Run the tests and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and confirm they pass.**
- [ ] **Step 5: Commit** with message `feat(links): nightly cleanup of old links and abandoned uploads`.

### Task 8: Composer upload, progress, expiry choice

**Files:**
- Create: `src/components/compose/use-large-uploads.ts` (hook) and `src/components/compose/large-upload-utils.ts` (pure part planning and the fingerprint `${name}:${size}:${lastModified}`)
- Modify: `src/components/compose/compose-form.tsx`
  - `addAttachments` sends files at or under `uploadThresholdBytes` the existing way. Larger files go to the hook. That needs a draft: use the existing draft creation (`flushSave` / `savedDraftId`) and wait for its id.
  - A chip shows the progress percentage and a cancel control. Cancel sends DELETE.
  - Send is disabled while an upload runs, and a line names the file still uploading.
  - When any file goes as a link (an uploaded file or a stored attachment over 25 MB, or a forwarded `linked` file), show a select labelled "Link valid: 7 / 30 / 90 days". Send its value as `linkExpiryDays`.
  - Without `linksEnabled`, refuse files over `maxMb` with the explanation `compose.error.linksUnavailable`.
  - A forwarded `linked` chip notes that the file stays with the original message.
  - Replace the old `compose.cloudWarning.*` line with `compose.linkNotice`.
- Modify: `src/components/compose/utils.ts` (`buildSendFormData` gains `linkExpiryDays`), `src/components/compose/attachment-policy-types.d.ts`, and `src/components/compose/types.d.ts`
- Modify: the admin overview card that lists configuration problems (`grep -rn "APP_URL" src/components/admin`). Show "FILES_ORIGIN not set: large files cannot be sent as links."
- Modify: `src/lib/i18n/en.json` and `public/locales/de.json` with these keys:
  - `compose.upload.progress`, `compose.upload.cancel`, `compose.upload.waiting`, `compose.upload.failed`
  - `compose.linkExpiry.label`, `compose.linkExpiry.days`
  - `compose.linkNotice`
  - `compose.linkedFromOriginal`
  - `compose.error.linksUnavailable`
- Test: `tests/large-upload-utils.test.mjs` (unit) and `tests/browser/large-file-links.mjs`, a browser journey over synthetic data in the style of the existing `tests/browser/*.mjs`

**Interfaces:**
- Consumes: the routes from Task 3, the `/api/attachment-policy` fields from Task 4, `linkExpiryDays` on `/api/send` (Task 4).
- Produces: `useLargeUploads(draftIdProvider: () => Promise<string>): { uploads: LargeUpload[]; start(file: File): void; cancel(id: string): Promise<void>; busy: boolean }`, with `LargeUpload = { id: string; file: File; progress: number; state: "uploading" | "done" | "failed"; attachment?: ComposeStoredAttachment }`.

- [ ] **Step 1: Write the failing unit tests.**
  - `planParts(size, partSize)` gives part counts and the last part size.
  - `nextParts(total, uploaded)` skips parts already uploaded.
  - A file at the threshold goes the classic way; one byte more is an upload.
- [ ] **Step 2: Run the unit tests and confirm they fail, then implement the utilities and the hook, then run them again.** Run `node --test tests/large-upload-utils.test.mjs`. Expected: FAIL, then PASS.
- [ ] **Step 3: Write the browser journey `tests/browser/large-file-links.mjs`.**
  - Add a 60 MB synthetic file and watch the progress chip reach 100%. Send is disabled until then.
  - Choose 7 days and send.
  - Open the sent message: it shows the link icon, "valid until" and 0 downloads.
  - Fetch the files-host page through its host header and download the file. The bytes match.
  - Click "End link": the page now shows the expired notice.
- [ ] **Step 4: Run it.** Run `npm run build && node tests/browser/large-file-links.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(links): composer uploads large files and offers link expiry`.

### Task 9: Infrastructure, docs and live check

**Files:**
- Modify: `wrangler.jsonc`. Add `vars.FILES_ORIGIN = "https://files.steffenvonlindern.de"`. `keep_vars` stays `true`.
- Modify: `docs/operations.md` (files host, custom domain, rate limit, live check), `CLAUDE.md` (a short paragraph under *Mail pipeline* on linked files and the files host), and `docs/superpowers/specs/2026-12-18-large-file-links-design.md` (status: implemented)
- Infrastructure (Claude, through `~/bin/cfapi`, after the merge is approved):
  1. Save the current state to the scratchpad: `GET /accounts/<id>/workers/domains`, the DNS records for `files.steffenvonlindern.de` in the zone, and the Access apps (`GET /accounts/<id>/access/apps`).
  2. `PUT /accounts/<id>/workers/domains` with `{ hostname: "files.steffenvonlindern.de", service: "mailflare", environment: "production", zone_id }`.
  3. Confirm that no Access app covers the host.
- **Order matters.** Attach the domain only after production runs the code that contains `isFilesHost` and has `FILES_ORIGIN` set. If the domain is attached before that, the whole app is reachable on the files host without Access. Before step 2, check that the live deployment's version is the merge commit or newer.

**Verification after deploy (proof for the PR):**
- `curl -sI https://files.steffenvonlindern.de/` gives `404`, with no `cf-access` redirect.
- `curl -sI https://files.steffenvonlindern.de/api/auth/me` gives `404`.
- `curl -s -o /dev/null -w '%{http_code}' https://mail.steffenvonlindern.de/` gives `302` or `401` (Access still in front).
- A real test send to a mailbox you own with a 60 MB file. An anonymous `curl -r 0-99` of its file URL gives `206`, and a full download matches the `sha256`.

- [ ] **Step 1: Write the docs and the wrangler var.** Run `npm run check:quality`. Expected: all green.
- [ ] **Step 2: Commit** with message `docs(links): files host operations and configuration`.
- [ ] **Step 3: After the merge and a green production build, run the infrastructure steps and the verification list.** Record the outputs in the PR.
