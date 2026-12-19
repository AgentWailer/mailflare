# Large files as download links in the iPhone app

Date: 2026-12-19. Status: design, awaiting approval.
Builds on: `docs/superpowers/specs/2026-12-18-large-file-links-design.md` (web, PR #41, live since 2026-12-19).

## Intent

Steffen sends customers PDFs and videos of up to a few GB. Since PR #41 the web composer uploads files over 8 MB to R2 and sends them as a download link from `files.steffenvonlindern.de`. The iPhone app still refuses anything over 10 MB (`ComposeModel.maxAttachmentBytes`). He wants the same from the phone. That includes a video he has just recorded, sent on the go over mobile data, with the phone locked and in his pocket while it uploads.

Success: he picks a 2 GB video in the app, taps Send, locks the phone, and a while later the customer gets a mail with a working download link. He never has to keep the app open.

## Goals

- Files over 8 MB can be attached in the app, up to the server's limits: 5 GB a file, 10 GB and 20 linked files a message.
- The upload runs in iOS's background transfer service. It continues when the app is left, the phone is locked, or the system ends the app.
- Interrupted uploads continue from the last finished part. They do not start over.
- The outbox shows progress per message and says what it waits for: network, the upload, or a failure with "Erneut versuchen".
- A large upload does not hold back the other mail in the outbox.
- The link lifetime (7, 30 or 90 days, default 30) can be chosen in the composer, as on the web.

## Non-goals

- Ending a link early, or seeing its files and expiry under Sent. This stays on the web. The link block in the sent mail's body is shown as usual.
- Sending large files through the assistant or the share sheet of other apps.
- Uploading while the message is still being written, as the web composer does. Uploads start with Send. See Approaches.
- Any change to what the server decides: the link block, which files go as a link, the limits, retention.

## Anti-goals (a failure even if it "works")

- A mail goes out without its large file, or twice.
- A file over 8 MB is read into memory whole. Photos videos are loaded as `Data` today, so a multi-GB video would end the app.
- An upload that silently never finishes, with nothing in the UI saying so.
- Files left on the server or the phone without an owner. Discarding a message must discard its uploads on both sides.

## Constraints and facts the design rests on

- **Outbox.** `SyncEngine.sendOutgoing` sends queued `OutgoingMessage`s oldest first. It creates a server draft with the message id as `requestId`, updates it, then calls `/api/send` with `draftId`. A 404 means the message already went. Small attachments go inline as base64 in `/api/send`. This stays for files of 8 MB and under.
- **Server routes, unchanged and live.**
  - `POST /api/drafts/{id}/uploads`: start. Body `{ name, size, contentType, fingerprint }`. The answer is `{ id, partSize, parts, uploaded[] }`, and `resumed: true` when an upload with the same name, size and fingerprint already exists for that draft.
  - `PUT /api/drafts/{id}/uploads/{uploadId}?part=n`: one part, raw body.
  - `POST /api/drafts/{id}/uploads/{uploadId}`: complete.
  - `DELETE` on the same address: abandon.
  - Part size is 64 MB, so a 4 GB file is 64 parts.
  - The server aborts unfinished uploads idle for more than one day. Completed files and the draft stay.
  - `/api/send` refuses with 409 `UPLOAD_PENDING` while an upload of the draft was touched in the last 10 minutes. Uploads idle for longer are DISCARDED, and the send goes ahead without them. So the app must never call `/api/send` while any upload of the message is unfinished. That includes "Erneut versuchen" and the `maxAttempts` path.
  - A successful complete deletes the upload row, so a repeated complete answers 404. The route also answers 404 when the draft is missing. A 404 is therefore ambiguous and is settled by reading `GET /api/drafts/{id}`. It lists the draft's attachments, and the attachment id equals the upload id.
  - The JSON body of `/api/send` is capped at 40 MiB (`src/app/api/send/utils.ts`). Base64 inflates by a third.
  - The send uses the draft's uploaded files: whatever does not fit the provider goes as a link. `linkExpiryDays` is a field of `/api/send`.
- **Authentication.** Every request carries the Access service token and `X-Mailflare-Session`. The background session must set the same headers on each task. Session and token come from the keychain (`CredentialStore`).
- **Background transfers.** A background `URLSession` only runs upload tasks from a file. Each part is therefore written to its own temporary file (64 MB) before it is handed over, and deleted when it is done. iOS wakes the app through `application(_:handleEventsForBackgroundURLSession:completionHandler:)` when tasks finish. The app has an `AppDelegate` through `@UIApplicationDelegateAdaptor`. If the user swipes the app away, iOS cancels its background tasks. The next start continues from `uploaded[]`.
- **Storage on the phone.** The message keeps its own copy of each attached file, as today. Large files additionally need room for a few part files at a time. Attaching checks free space for the copy plus two parts and says so if it is short.
- **Layout and strings.** UI follows `ios/Mailflare/Support/Layout.swift` and `Theme`. German strings go in `ios/tools/strings.py`, in formal "Sie".

## Approaches

1. **The outbox uploads in iOS's background transfer service (chosen by Steffen).** Send queues the message as today. The outbox creates the server draft, starts an upload per large file, and hands the parts to a background `URLSession`. When all parts are up, it completes them and sends. This survives leaving the app and locking the phone, and the system can end the app in between. It costs the most: background sessions must cooperate with the outbox, app restarts and cancelling.
2. **The outbox uploads only while the app is open.** Same flow without a background session, with about 30 seconds of grace after leaving the app. Simpler, about half the work. A 1 GB video over mobile data, though, means keeping the app on screen. Rejected, because sending on the go with the phone in the pocket is the point.
3. **Upload while writing, as the web does.** Rejected: it fights the offline outbox, a draft may never be sent, and it stops on lock just like 2.

## Design

### Attaching (`ComposeModel`, `ComposeView`)

- **Limits.** Files of 8 MB and under stay as today (copy, inline at send), as long as the message's inline files total at most 25 MB. Files over 8 MB and up to 5 GB, and any file that would push the inline total past 25 MB, are marked `large` when attached. The per-message limits are 10 inline files plus up to 20 large ones, 10 GB in large files, and the free-space check above. The 10 MB message and its string go. New messages say which limit was hit.
- **Photos.** Videos are loaded with a file-based `Transferable` (`FileRepresentation`) and moved into the message's folder, never as `Data`. Images may keep the `Data` path when they are small.
- **Link lifetime.** As soon as one large file is attached, a line "Link gültig: 7 / 30 / 90 Tage" (default 30) appears under the attachments. It is stored on the message.
- **Chips.** A large file's chip shows its size and a link symbol, so it is clear it goes as a link.

### Model (`MailflareKit`)

- `OutgoingAttachment` gets `size` and a `large` flag, derived from the size at attach time.
- `OutgoingMessage` gets `linkExpiryDays` and per large attachment an `UploadState`: `serverUploadId`, `partSize`, `parts`, `uploaded: Set<Int>`, `completedAttachmentId`. These are stored with the message in the store.
- The fingerprint sent to the start route is `ios:<message id>:<attachment uuid>`. After any restart, starting again returns the same upload with its `uploaded[]`. The server is the truth about finished parts. The local set only avoids a round trip.

### Outbox flow (`SyncEngine` plus a new `LargeUploadCoordinator`)

For a queued message with large attachments:

1. Ensure the server draft (`createDraft` with `requestId`, unchanged).
2. For each large attachment without `completedAttachmentId`, call the start route. A 409 `LINKS_UNAVAILABLE` or a 413 marks the message as failed with a readable reason.
3. For each missing part, write the part file, then create a background upload task with the Access and session headers and `?part=n`. Keep at most 2 parts in flight per file and 3 overall, so the part files stay at most a few hundred MB.
4. When a task finishes, in the foreground or on a background wake-up, record the part, delete its file, and schedule the next part.
5. When all parts are up, complete the upload. A 404 from complete or from a part PUT is settled by `GET /api/drafts/{id}`:
   - The attachment with that id is listed: the file is complete. Record it.
   - The draft exists but the attachment is not listed: the upload is gone. Restart that file from step 2.
   - The draft is missing: see "Server draft" below.
6. When every large file is complete, call `/api/send` with `draftId`, the small inline attachments and `linkExpiryDays`. Then finish the message, which deletes the local copies.

Further rules:

- **No blocking.** A message whose uploads are still running is skipped by `sendOutgoing` and stays `queued` with an `uploading` sub-state. Later messages are sent meanwhile.
- **Resume.** On every app start and wake-up, the coordinator re-attaches to the background session (same identifier), matches running tasks to message, file and part via `taskDescription`, and starts what is missing.
- **Errors.** Network loss is left to the background session, which waits for connectivity. A part PUT answering 404 is settled as in step 5. A 4xx other than 404, 408 or 409 fails the message with the reason. Repeated 5xx count towards the existing `maxAttempts`.
- **Cancelling.** Today the app never deletes a server draft; this design adds that. Deleting a queued or failed message that has a server draft cancels its tasks and removes the local files. It also queues, in the existing outbox of actions, a permanent delete of the server draft (`deletePermanently` on the draft's id; the builder verifies that this route accepts drafts). Deleting the draft deletes its completed files and aborts its uploads on the server (`message-cleanup` already does both). Because the delete is queued, it survives being offline and the app being killed.
- **Expensive networks.** The background session allows cellular. iOS may defer discretionary work, so the session is not discretionary. Low Data Mode is respected by iOS on its own.

### Outbox UI

- A queued message with large files shows "Wird hochgeladen … 37 %". The percentage is over all its large files, from bytes sent, live while the app is open.
- "Wartet auf Netz" when the session waits for connectivity.
- Failed: the reason, plus "Erneut versuchen", which continues from the finished parts.


### Server draft while uploads run

- The outbox's server draft now exists for as long as the upload takes, possibly hours.
- The app hides drafts whose id is the `serverDraftId` of an outgoing message from its own Drafts list, so the message appears only once, in the outbox.
- If the draft disappears while uploads are pending (deleted or sent on the web), the outbox does NOT apply its "404 means it already went" rule. It marks the message failed with "Der Entwurf wurde auf einem anderen Gerät gelöscht oder gesendet". The local copy is kept, so nothing is lost silently.
- The "404 means it went" rule stays for the moment after `/api/send` has been called.
- On the web the draft remains visible. Sending it from there while the phone is still uploading sends whatever is complete. This is accepted for a single-user installation and noted in `docs/ios-app.md`.

### Editing a message that is uploading

- Opening a queued message with large files in the composer pauses its uploads: tasks are cancelled, finished parts are kept on the server.
- The composer carries `UploadState` and `linkExpiryDays` through `restore` and save, so they are not dropped.
- On save or send, the coordinator reconciles the local large files with the server draft:
  - A removed file whose upload is complete is removed from the draft with `DELETE /api/drafts/{id}/attachments/{attachmentId}`.
  - A removed file whose upload is unfinished is abandoned with the upload `DELETE`.
  - Added files start new uploads.
- Saving as Draft keeps the message local. Its server draft is deleted through the queued delete above, so no files wait on the server for a message that is not being sent.

### Several accounts

- The background session and the coordinator are per account. The session identifier and the `taskDescription` carry the account id.
- Only the active account's uploads run. Switching accounts cancels the others' tasks; their finished parts stay on the server, and they continue when that account is active again.
- Signing out of an account deletes its outgoing messages as today, and queues nothing further, because a signed-out account cannot reach the server. The server's one-day cleanup aborts the unfinished uploads; the draft with completed files remains. This is a known leftover, as it already is for the outbox today.

## Calls made after the builder check (Claude's, not Steffen's)

- A 404 is settled through `GET /api/drafts/{id}`, never by restarting blindly.
- The inline total is capped at 25 MB; beyond that, files go the upload route.
- Discarding a message queues a permanent delete of its server draft.
- The app hides the outbox's server drafts. A draft that vanishes during the upload fails the message instead of finishing it.
- Editing pauses the uploads and reconciles on save. Saving as Draft deletes the server draft.
- Uploads run per account, and only for the active one.

## Testing

- **Unit tests (MailflareKit).**
  - Part planning and the in-flight window.
  - Resume from the server's `uploaded[]`.
  - The state machine: complete 404 restarts the file, part 404 restarts the file, 413 and `LINKS_UNAVAILABLE` fail the message, and a cancel sends DELETE.
  - A large upload does not block a later message.
  - `/api/send` gets `linkExpiryDays` and no inline bytes for large files.
  - Each test runs against a fake transport, with a fake background-session adapter.
- **Fixtures.** `ios/tools/local-server.mjs` gains the four upload routes, or forwards them to the real handlers. The UI walk-through then covers: attach a 20 MB file, send, see the progress line, and confirm the mail on the server has a linked file.
- **Simulator or device.** A real device test with a file of several hundred MB: lock the phone, wait, and check that the mail arrives with a working link. The simulator's background sessions are not reliable, so this step is manual on Steffen's iPhone through TestFlight.

## Left to the builder

- Exact type names, and how `UploadState` is stored. A JSON column on the outgoing row is fine.
- The in-flight numbers (2 per file, 3 overall) may be tuned if measurements suggest it.
- Whether progress comes from `URLSessionTaskDelegate` byte counts or part counts. Byte counts are preferred.
