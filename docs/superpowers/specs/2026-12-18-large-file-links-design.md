# Large files as download links

Status: implemented, 2026-12-19 (designed 2026-12-18). Approved approach: extend Mailflare's own link path, no Google Drive.

## Intent

Steffen occasionally sends customers large files: mostly PDFs and videos, sometimes ZIPs, from a few
MB up to a few GB. It is rare, but when it happens it has to work. The trigger was a 60 MB ZIP that
the 25 MB attachment cap refused.

Success: in the web composer he adds a file of any size up to a few GB, sends the mail as usual, and
the customer gets a working download link. Small files still go as normal attachments.

## What exists today, and what is broken

- Outgoing attachments are capped at 25 MB per message (`attachment-policy.ts`, `attachments.ts:18-20`,
  admin setting capped at 25). `/api/send` takes the files in one form body (30 MiB cap) and reads each
  into memory.
- For the Cloudflare provider, files over 3 MB, or that would push the message past 5 MiB, are replaced
  by links (`cloud-attachment-utils.ts`). Resend and SES have no link fallback.
- The links point to `GET /api/shared-files/<id>` on the mail host. **That host is entirely behind
  Cloudflare Access**: an anonymous request gets `401` from Access before the Worker sees it
  (verified 2026-12-18). Every such link sent so far is unusable for recipients.
- Links last 30 days, one per attachment, expired rows are removed lazily only, no Range support.
- Drive already has a resumable multipart upload through the Worker using raw PUTs
  (`src/app/api/drive/upload/*`, 64 MiB parts), because the runtime rejects multipart POST bodies over 1 MB.

## Goals

1. Send files up to 5 GB each from the web composer, with a reliable, resumable upload.
2. Recipients without any account open a download page on `files.steffenvonlindern.de` and download
   the files, with resume (HTTP Range) for large videos.
3. Links expire; the sender chooses 7, 30 (default) or 90 days per message.
4. The sender sees in the sent message which files went as links, until when, and how often they were
   downloaded, and can end a link early.
5. New links never point at the Access-protected mail host again.
6. Works the same for all sending providers (Cloudflare, Resend, SES).

## Non-goals

- Google Drive or any third-party storage.
- iOS app and JMAP clients sending large files (they keep today's limits; the iOS attachment bug found
  during recon is a separate fix).
- Large inbound attachments; inbound limits stay as they are.
- Password-protected links, per-recipient links, upload by customers to Steffen.

## Anti-goals

- The mail interface or any API becoming reachable without Access. The files host must serve nothing
  but the download page and file bytes.
- A large file ever being read into Worker memory as a whole (128 MB limit). Upload, send and download
  stream or go in parts.
- A link that silently does not work: if the files host is not configured, the composer says so
  instead of sending dead links.
- Guessable links.

## Approaches considered

- **A. Extend Mailflare's own link path (chosen).** Chunked upload to R2, links above the attachment
  limits, own download page on a separate public host. No third party, no egress cost on R2, links
  expire under our control.
- B. Google Drive as the store: files in the user's Drive, shared "anyone with link". Rejected by
  Steffen: extra OAuth project and quotas, less control over expiry for customer data.
- C. A, plus "attach from Google Drive" later. Not now.

For reaching the download page, two options were weighed: a separate host without Access (chosen,
`files.steffenvonlindern.de`) versus an Access bypass rule for one path on the mail host. The separate
host means a routing mistake can never expose the mail UI, and customers see a clean address.

## Design

### Public host

- `files.steffenvonlindern.de` is a Workers custom domain on the same `mailflare` Worker, with no
  Access application. Configured by `FILES_ORIGIN` (env var, `https://files.steffenvonlindern.de`).
- `worker.ts` checks the request host first. On the files host it answers only:
  - `GET /d/<token>`: the download page (server-rendered HTML, no app bundle, no cookies).
  - `GET /d/<token>/<fileId>`: the file, streamed from R2, with `Range`, `ETag`, `Content-Length`,
    `Content-Disposition: attachment` and the original filename.
  - everything else: plain 404. This check happens before vinext is called, so no app route is reachable.
- Static build assets (`/_next/static/*`, locale scripts, `public/` files) are served by the `ASSETS`
  binding before the Worker runs, on any host, so they are reachable on the files host too.
  *Decision (Claude):* accepted. Mailflare is a fork of a public open-source project; the bundles hold
  no mail data, settings or secrets. Turning on `run_worker_first` for all assets would cost every page
  load a Worker hop against the startup budgets. The router test covers app routes and APIs, not
  static assets.
- Responses carry `Cache-Control: private, no-store`, `X-Robots-Tag: noindex`, a strict CSP and no
  referrer, so the token does not leak.
- Without `FILES_ORIGIN` the link feature is off: files above the attachment limit are refused in the
  composer with an explanation (and the admin overview shows the missing setting).

### Data model (one additive migration)

- `shared_links`: `id`, `token` (32 random bytes, base64url, unique), `message_id` (FK, cascade),
  `created_by`, `expires_at`, `revoked_at`, `created_at`.
- `shared_link_files`: `link_id`, `attachment_id` (FK `message_attachments`, cascade), `download_count`,
  `last_downloaded_at`.
- One link per sent message carries all its linked files; the page lists them.
- `shared_attachment_links` (old, one per attachment) is no longer written. Links already sent point
  at the mail host, where Access answers before the Worker, so no redirect can reach them.
  *Decision (Steffen):* they are not repaired; on 2026-12-18 five were still unexpired, and he resends
  those files where it matters. The table and the old route are removed in a later cleanup.
- `message_attachments` gains `delivery` (`attached` | `link`, default `attached`) so the sent view and
  the send path know which files went as links.

### Upload

- The composer uploads any file over a small threshold (8 MB) immediately when it is added, not at send
  time, into the draft: start, raw PUT parts, complete, mirroring the Drive upload (parts of 64 MiB,
  resumable within a few hours, progress shown on the chip, cancel removes it). Small files keep the
  existing path.
- The draft is created on the first large file if it does not exist yet (autosave already creates drafts).
- Limits: 5 GB per file and 10 GB per message for linked files (constants, admin-adjustable later);
  the existing 25 MB cap now applies only to files sent as attachments.
- Send is disabled while an upload is running; the composer says which file is still uploading.

### Sending

- One shared step before the provider (`prepareLinkedAttachments`, replacing the Cloudflare-only
  `prepareCloudflareAttachments`) decides per file: attach, or link. Rules:
  - a file larger than the provider's per-message budget (Cloudflare 5 MiB total with the 3 MB per-file
    rule kept; Resend and SES 25 MB) goes as a link;
  - linked files are never loaded into memory on send.
- Which senders may create links: every send path that acts for the signed-in user (composer, the
  iOS app via `/api/send`, assistant sends the user approved, JMAP, `/api/v1/send`). *Decision (Claude):*
  this is a single-user installation and all of these are the owner's own actions; today's Cloudflare
  fallback already links for all of them. Only the composer offers the expiry choice; the others use
  the default of 30 days. Calendar invites and auto-replies carry no large files.
- It creates the `shared_links` row with the chosen expiry and appends a short block to the HTML and
  text body: the download page link, file names and sizes, and the expiry date. Wording in the sender's
  interface language (de/en).
- The link is created when the message is actually delivered (after the undo window), as today, so an
  undone send creates nothing.
- Expiry choice: a small control in the composer, shown only when the message contains a linked file:
  "Link gültig: 7 / 30 / 90 Tage", default 30.

### Forwarding and resending

- *Decision (Claude):* a forward or resend of a message with linked files does not copy those files.
  The new message gets its own `shared_links` row whose `shared_link_files` point at the original
  attachments. The files stay owned by the original message: deleting it ends every link to them
  (by cascade), which the forward composer states next to the file chip. Small attached files are
  copied as today.

### Download page

- Minimal, branded with the app name and icon, works without JavaScript: sender name, message subject
  is **not** shown (could be private), list of files with name, size, download button, expiry date.
- Public access also ends while the original message is in trash or spam, or its mailbox is disabled,
  as the current route does. *Decision (Claude):* kept deliberately, so filing a message away by
  mistake is undone by restoring it, and trashing it is a quick way to stop sharing.
- Expired or revoked: a neutral page "Dieser Link ist abgelaufen" with the sender's address to ask for
  a new one. Same response for unknown tokens.
- Each completed or range-start download increments `download_count` (counting a request that starts
  at byte 0).
- Light rate limit per IP on the files host (existing rate-limiter binding) against token scanning.

### Sent view

- A sent message with linked files shows them like attachments, with a link icon, "gültig bis …",
  "n-mal heruntergeladen", and actions "Link kopieren" and "Link beenden".
- Ending a link sets `revoked_at`; the page then shows the expired notice.

### Cleanup and storage

- The file stays with the sent message like any attachment; expiry only ends public access.
  Deleting the message deletes the file and, by cascade, the link.
- The nightly cron deletes expired and revoked `shared_links` rows older than 90 days past expiry,
  and aborts multipart uploads of drafts abandoned for more than a day.
- Rescue backups copy the whole bucket, so large linked files are backed up too. Accepted: the volume
  is small because use is rare.

### Infrastructure step (done by Claude via the Cloudflare API, after saving the current state)

- Add the Workers custom domain `files.steffenvonlindern.de` for `mailflare` (creates the DNS record).
- Confirm no Access application covers the host, and that an anonymous request reaches the Worker.
- Set `FILES_ORIGIN` in `wrangler.jsonc` vars.

## Testing

- Unit: send-path decision per provider and size; token generation; expiry/revoke; files-host router
  refuses every non-download path (table of paths including `/`, `/api/*`, `/_next/*`, `/login`).
- Integration with local SQLite/R2 mocks: multipart upload resume, send creates one link with all
  linked files, Range responses (start, middle, suffix), download counting.
- Browser (synthetic data): add a 60 MB file in the composer, progress, send, open the page, download.
- Live check after deploy: anonymous `curl` of a real link on the files host returns 200 with the file;
  any other path on the files host returns 404; the mail host still requires Access.

## Left to the builder

- Exact part size and resume window (reuse Drive's constants unless measured otherwise).
- Whether the download page is a vinext route rendered on the files host or a hand-written handler in
  `worker.ts`; the requirement is that nothing else of the app is reachable there.
- Wording details of the body block and page, within the de/en catalogues.
