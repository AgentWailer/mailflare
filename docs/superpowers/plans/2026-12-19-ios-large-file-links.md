# Large files as download links in the iPhone app: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The iPhone app sends files up to 5 GB as download links. They are uploaded by the outbox through iOS's background transfer service, so the upload survives locking the phone.

**Architecture:**
- A pure policy decides at attach time which files go inline and which are "large".
- A `LargeUploadCoordinator` actor in MailflareKit drives each large file through the existing server upload routes: start, 64 MB parts, complete. The parts go through a `PartTransfer` abstraction whose real implementation is a background `URLSession` per account.
- `SyncEngine.sendOutgoing` sends a message only once all its large files are complete. It never blocks other messages.
- The server is unchanged.

**Tech stack:** Swift 6 and SwiftUI on iOS 26, GRDB, Swift Testing in `ios/MailflareKit`, XCUITest (`MailflareUI` scheme), XcodeGen.

**Spec:** `docs/superpowers/specs/2026-12-19-ios-large-file-links-design.md`. Read it in full; this plan argues from it.

## Global constraints

- Swift commands need `export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`.
- Package tests: `(cd ios/MailflareKit && swift test --filter <Suite>)`.
- App tests: `xcodebuild -project ios/Mailflare.xcodeproj -scheme Mailflare -destination 'platform=iOS Simulator,name=iPhone 17' -derivedDataPath ios/DerivedData test`.
- After adding or removing files: `xcodegen generate --spec ios/project.yml`, and commit the generated project.
- German strings go only in `ios/tools/strings.py`, in formal "Sie". Run `python3 ios/tools/strings.py` after changing one.
- UI uses `ios/Mailflare/Support/Layout.swift` and `Theme` only: no literal sizes or system colours (`docs/ios-app.md`, *Layout*).
- Limits are copied from the server's `src/lib/email/large-file-policy.ts`:
  - large threshold: over `8_000_000` bytes
  - per file: `5_000_000_000`
  - large files per message: `10_000_000_000` in total and at most `20`
  - link lifetime: `[7, 30, 90]` days, default `30`
- Inline files: at most `10`, and inline bytes at most `25_000_000` in total. The `/api/send` JSON body is capped at 40 MiB.
- Part size comes from the server's start answer (64 MB today). Never hard-code it.
- In flight: at most `2` parts per file and `3` overall.
- Every request carries `CF-Access-Client-Id`, `CF-Access-Client-Secret` and `X-Mailflare-Session`, built by `APIClient.request(_:_:query:body:)`. Never send cookies or `Authorization`.
- Never call `/api/send` while any upload of the message is unfinished. The server discards uploads idle for more than 10 minutes and sends without them.
- A file over 8 MB is never read into memory whole. Read part ranges with `FileHandle`.
- Server routes, all unchanged:
  - `POST /api/drafts/{id}/uploads` with `{name,size,contentType,fingerprint}` answers `{id,partSize,parts,uploaded[],resumed?}`, or `{attachment}` for size 0. It can also answer 409 `LINKS_UNAVAILABLE` or 413.
  - `PUT /api/drafts/{id}/uploads/{uploadId}?part=n` takes a raw body.
  - `POST /api/drafts/{id}/uploads/{uploadId}` completes the upload and answers `{attachment}`.
  - `DELETE /api/drafts/{id}/uploads/{uploadId}` abandons the upload.
  - `DELETE /api/drafts/{id}/attachments/{attachmentId}` removes a finished file.
  - `GET /api/drafts/{id}` returns the draft with `attachments[]`. The attachment id equals the upload id.
  - `DELETE /api/drafts/{id}` removes the draft with its files and uploads.
  - `/api/send` takes `linkExpiryDays`.

## Review focus

1. **A part's answer is lost after the server stored it** (app killed during a background wake). The retry must neither duplicate the part nor the file. It is settled through the server's `uploaded[]` and `GET /api/drafts/{id}`. Tests in Task 5.
2. **A 4 GB Photos video.** It must be loaded as a file, never as `Data`, and attaching must not raise memory with file size. Tested in Task 8, a UI check with a generated file.
3. **"Erneut versuchen" or `maxAttempts` on a message with an unfinished upload** must not reach `/api/send`. Test in Task 6.
4. **The server draft deleted on the web mid-upload.** The message fails with the agreed reason and keeps its local files. It is not "finished". Test in Task 6.
5. **Account switch mid-upload.** The other account's tasks are cancelled, and they continue from `uploaded[]` when that account is active again. Test in Task 7, at coordinator level with two fake transfers.

---

### Task 1: Model and attach policy

**Files:**
- Create: `ios/MailflareKit/Sources/MailflareKit/Compose/LargeFilePolicy.swift`
- Modify: `ios/MailflareKit/Sources/MailflareKit/Compose/Outgoing.swift`
- Test: `ios/MailflareKit/Tests/MailflareKitTests/LargeFilePolicyTests.swift`, `OutgoingTests.swift`

**Interfaces:**
- Produces:
  - `OutgoingAttachment` gains `id: String` (a UUID), `size: Int` and `large: Bool`. Decoding is backward compatible: a missing `id` is a new UUID, a missing `size` is 0, a missing `large` is false.
  - `OutgoingMessage` gains `linkExpiryDays: Int?` (nil means the server default) and `uploads: [String: UploadState]`, keyed by `OutgoingAttachment.id`. Both are `decodeIfPresent`.
  - `UploadState: Codable, Equatable, Sendable` has `serverUploadId: String?`, `partSize: Int?`, `parts: Int?`, `uploaded: Set<Int>` and `completedAttachmentId: String?`. `var isComplete: Bool { completedAttachmentId != nil }`.
  - `enum LargeFilePolicy` holds the constants from Global constraints and `static func classify(size: Int, existing: [OutgoingAttachment]) throws(AttachLimit) -> Bool`, which returns `large`.
  - `enum AttachLimit: Error, Equatable` has the cases `fileTooLarge`, `tooManyInline`, `tooManyLarge` and `messageTooLarge`.
  - `static let linkExpiryChoices = [7, 30, 90]` and `defaultLinkExpiryDays = 30`.
  - `OutgoingMessage.hasUnfinishedUploads: Bool` is true when any large attachment's state is not complete.

- [ ] **Step 1: Write failing tests.** In `LargeFilePolicyTests`:
  - `classify(size: 8_000_000, existing: [])` is false, and `8_000_001` is true.
  - `5_000_000_001` throws `.fileTooLarge`.
  - With `existing` = three inline files of 8 MB, a fourth of 2 MB (25 MB in total would pass) returns true.
  - With ten inline files of 1 KB, an eleventh small file returns true (it goes large rather than failing). Twenty large files plus one more throws `.tooManyLarge`.
  - Large files totalling 9.9 GB plus 200 MB throws `.messageTooLarge`.

  In `OutgoingTests`: a message encoded by the old app, as JSON without the new keys, decodes with `uploads == [:]` and `linkExpiryDays == nil`, and its attachments get non-empty ids. A round trip keeps `uploads` and `linkExpiryDays`.
- [ ] **Step 2: Run** `swift test --filter "LargeFilePolicyTests|OutgoingTests"`. Expected: FAIL, because the symbols are undefined.
- [ ] **Step 3: Implement** the types above.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with the message `ios: attach policy and upload state for large files`.

### Task 2: API for uploads

**Files:**
- Modify: `ios/MailflareKit/Sources/MailflareKit/API/APIClient.swift`, `API/Models.swift`, `Sync/SyncStatus.swift` (`MailAPI`)
- Modify: `ios/MailflareKit/Tests/MailflareKitTests/Support/FakeServer.swift`
- Test: `ios/MailflareKit/Tests/MailflareKitTests/APIClientTests.swift`

**Interfaces:**
- Consumes: `UploadState` and `OutgoingAttachment.large` (Task 1).
- Produces, as `MailAPI` requirements implemented by `APIClient` and `FakeServer`:
  - `startUpload(draftId: String, name: String, size: Int, contentType: String, fingerprint: String) async throws -> UploadStart`. `UploadStart` is either `.upload(id: String, partSize: Int, parts: Int, uploaded: [Int])` or `.stored(attachmentId: String)` (size 0).
  - `completeUpload(draftId: String, uploadId: String) async throws -> String` returns the attachment id.
  - `abandonUpload(draftId: String, uploadId: String) async throws`. A 404 is success.
  - `removeDraftAttachment(draftId: String, attachmentId: String) async throws`. A 404 is success.
  - `draft(id: String) async throws -> ServerDraft` (already on `APIClient`, add to `MailAPI`).
  - `deleteDraft(id: String) async throws` (already on `APIClient`, add to `MailAPI`). A 404 is success.
  - `send(_:draftId:attachments:linkExpiryDays: Int?)` replaces `send(_:draftId:attachments:)`. It encodes inline only the attachments with `large == false`, and adds `linkExpiryDays` when it is set.
  - `APIClient.partRequest(draftId: String, uploadId: String, part: Int) throws -> URLRequest`: a `PUT` with all auth headers, `Content-Type: application/octet-stream` and no body, for the background task.
  - Errors: 409 with `code` `LINKS_UNAVAILABLE` becomes `APIError.linksUnavailable`, and 413 becomes `APIError.tooLarge(String)`. Both are new cases. 404 stays `.notFound`.

- [ ] **Step 1: Write failing tests** in `APIClientTests`, using the existing fake transport:
  - `startUpload` posts to `/api/drafts/d1/uploads` with the four fields and decodes `{id:"att_1",partSize:67108864,parts:3,uploaded:[1]}`.
  - `{attachment:{id:"att_0"}}` decodes as `.stored`.
  - A 409 `{code:"LINKS_UNAVAILABLE"}` throws `.linksUnavailable`.
  - `partRequest` carries the three auth headers, method `PUT`, path `/api/drafts/d1/uploads/att_1` and query `part=2`.
  - `send` with one large and one small attachment has exactly one entry in `attachments[]` and `linkExpiryDays: 7`.
- [ ] **Step 2: Run** `swift test --filter APIClientTests`. Expected: FAIL.
- [ ] **Step 3: Implement.** Extend `FakeServer` with an in-memory upload model: drafts with their attachments, uploads with their parts, a configurable failure per call, and a call log. Later tasks rely on this.
- [ ] **Step 4: Run** `swift test`. Expected: PASS. Existing callers of `send` pass `linkExpiryDays: message.linkExpiryDays`.
- [ ] **Step 5: Commit** with the message `ios: API for draft uploads and link lifetime`.

### Task 3: Part planning and part files

**Files:**
- Create: `ios/MailflareKit/Sources/MailflareKit/Sync/PartPlanner.swift`
- Test: `ios/MailflareKit/Tests/MailflareKitTests/PartPlannerTests.swift`

**Interfaces:**
- Produces:
  - `struct PartRef: Hashable, Sendable` with `messageId`, `attachmentId` and `part: Int`, plus `var taskDescription: String` and `init?(taskDescription:)`. The description format is `"<accountId>|<messageId>|<attachmentId>|<part>"`. The account id is passed in, and `PartRef` carries `accountId` too.
  - `enum PartPlanner { static func next(states: [(messageId: String, attachmentId: String, state: UploadState)], inFlight: Set<PartRef>, accountId: String) -> [PartRef] }` returns the parts to start. Missing parts go in ascending order, files in message order, capped at 2 per file and 3 overall, counting `inFlight`.
  - `enum PartFile { static func write(source: URL, part: Int, partSize: Int, into directory: URL) throws -> URL }` copies byte range `(part-1)*partSize ..< min(part*partSize, size)` with `FileHandle`, in chunks of at most 1 MB.

- [ ] **Step 1: Write failing tests:**
  - With a file of 5 parts, `uploaded = [1,2]` and nothing in flight, `next` returns parts 3 and 4.
  - With two files of 5 parts each and nothing done, it returns `[f1p1, f1p2, f2p1]`.
  - With `inFlight` holding 3 parts, it returns `[]`.
  - A completed state yields nothing.
  - `PartFile.write` on a 10 MB file with a `partSize` of 4 MB gives part 3 as exactly 2 MB, with bytes equal to the source's last 2 MB.
  - The `taskDescription` round-trips.
- [ ] **Step 2: Run** `swift test --filter PartPlannerTests`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `ios: plan upload parts and cut part files`.

### Task 4: Part transfer: protocol, fake and background session

**Files:**
- Create: `ios/MailflareKit/Sources/MailflareKit/Sync/PartTransfer.swift`, `Sync/BackgroundPartTransfer.swift`
- Create: `ios/MailflareKit/Tests/MailflareKitTests/Support/FakePartTransfer.swift`
- Test: `ios/MailflareKit/Tests/MailflareKitTests/PartTransferTests.swift`

**Interfaces:**
- Consumes: `PartRef` (Task 3) and `APIClient.partRequest` (Task 2).
- Produces:
  - `protocol PartTransfer: Sendable` with:
    - `func start(_ request: URLRequest, file: URL, ref: PartRef) async`
    - `func running() async -> Set<PartRef>`
    - `func cancel(where: @Sendable (PartRef) -> Bool) async`
    - `var events: AsyncStream<PartEvent> { get }`
  - `enum PartEvent: Sendable` has `.progress(PartRef, sent: Int64)`, `.waiting(PartRef)` (from `taskIsWaitingForConnectivity`) and `.finished(PartRef, status: Int?, error: (any Error)?)`.
  - `final class BackgroundPartTransfer: NSObject, PartTransfer, URLSessionTaskDelegate`:
    - `init(accountId: String)`, with the identifier `"de.mailflare.uploads.\(accountId)"`, `isDiscretionary = false`, `allowsCellularAccess = true`, `sessionSendsLaunchEvents = true`, no cookies and no cache.
    - Its `start` uses `uploadTask(with:fromFile:)` with `taskDescription = ref.taskDescription`.
    - It answers `running()` from `getAllTasks`.
    - `var backgroundEventsFinished: (@Sendable () -> Void)?` is called from `urlSessionDidFinishEvents(forBackgroundURLSession:)`.
    - It deletes the part file when a task finishes.
    - `static func identifierBelongs(_ identifier: String) -> String?` returns the account id.
  - `FakePartTransfer` (tests only) has scriptable completions: `complete(ref, status:)`, `fail(ref, error)` and `dropAnswer(ref)`. With `dropAnswer` the server receives the part, but no event arrives.

- [ ] **Step 1: Write failing tests** in `PartTransferTests`:
  - `BackgroundPartTransfer.identifierBelongs("de.mailflare.uploads.acc1") == "acc1"`, and an unrelated identifier gives nil.
  - `FakePartTransfer` emits `.finished` after `complete`.
  - Do not unit-test a real background session; the simulator cannot drive it.
- [ ] **Step 2: Run** `swift test --filter PartTransferTests`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `ios: background part transfer`.

### Task 5: LargeUploadCoordinator

**Files:**
- Create: `ios/MailflareKit/Sources/MailflareKit/Sync/LargeUploadCoordinator.swift`
- Test: `ios/MailflareKit/Tests/MailflareKitTests/LargeUploadCoordinatorTests.swift`

**Interfaces:**
- Consumes: `MailAPI` upload methods (Task 2), `PartPlanner` and `PartFile` (Task 3), `PartTransfer` (Task 4), and `MailStore.saveOutgoing` and `outgoing(id:)` (existing).
- Produces `actor LargeUploadCoordinator`, created with `init(accountId: String, api: any MailAPI, store: MailStore, transfer: any PartTransfer, partsDirectory: URL, requestForPart: @Sendable (String, String, Int) throws -> URLRequest)`. Its members:
  - `func advance(messageId: String) async throws -> UploadOutcome`:
    - It needs `serverDraftId` to be set, which the engine ensures. It starts uploads for large attachments without `serverUploadId`. The fingerprint is `"ios:\(messageId):\(attachment.id)"`.
    - It merges `uploaded[]` from the start answer, which also handles a resume, and starts the parts from `PartPlanner.next`.
    - It completes a file once all its parts are recorded, and saves the state after each change.
    - `UploadOutcome` is `.ready`, `.uploading(fraction: Double)`, `.failed(reason: String)` or `.draftGone`.
  - `func handle(_ event: PartEvent) async`:
    - A 2xx records the part.
    - A 404 settles through `api.draft(id:)`. If the attachment id is listed, the file is complete. If the draft exists without it, clear `serverUploadId` and the parts so the file restarts. If the draft is missing, the outcome is `.draftGone`.
    - Another 4xx except 408 and 409 fails the message with the server's error text.
    - 5xx or a transport error re-plans the part; it counts toward `attempts`.
  - `func run() async`: consumes `transfer.events` until cancelled.
  - `func resume() async`: calls `advance` for every queued message with unfinished uploads. It runs at start and on a background wake.
  - `func pause(messageId: String) async`: cancels that message's tasks.
  - `func cancelAll() async`: cancels this account's tasks.
  - `func reconcile(previous: OutgoingMessage, current: OutgoingMessage) async throws`:
    - A removed complete file goes through `removeDraftAttachment`.
    - A removed unfinished upload goes through `abandonUpload`.
    - Its `uploads` entry is dropped.
  - `func progress(messageId: String) -> Double`: bytes sent over large bytes, live from `.progress` events.
  - A complete answering 404 is settled exactly as a part 404 is.

- [ ] **Step 1: Write failing tests,** using `FakeServer` and `FakePartTransfer`:
  1. `uploadsAllPartsThenCompletes`: a 3-part file. `advance` starts parts 1 and 2. Completing them starts part 3. Completing part 3 calls `completeUpload` once, and the outcome becomes `.ready`.
  2. `resumesFromServerUploadedParts`: the server already holds parts 1 and 2 for that fingerprint. Only part 3 is started.
  3. `lostCompleteAnswerIsSettledByDraftListing`: complete succeeds on the server, then the answer is dropped and the retry gets 404. The draft lists the attachment, so the outcome is `.ready`, with no second start and no duplicate file.
  4. `vanishedUploadRestartsFile`: a part PUT gets 404 while the draft exists without the file. `startUpload` is called again with the same fingerprint.
  5. `missingDraftIsDraftGone`: `api.draft` answers 404, so the outcome is `.draftGone`.
  6. `linksUnavailableFailsMessage`: the outcome is `.failed`, with the server text.
  7. `reconcileRemovesCompletedAndAbandonsPending`.
  8. `windowNeverExceedsThreeInFlight`: two files of 10 parts each; `transfer.running().count <= 3` at every step.
  9. `switchingAccountsCancelsAndResumes` (Review focus 5): two coordinators, one per account. `cancelAll` on A cancels only A's refs. A's later `resume` starts only A's missing parts.
- [ ] **Step 2: Run** `swift test --filter LargeUploadCoordinatorTests`. Expected: FAIL.
- [ ] **Step 3: Implement.** The part files live in `partsDirectory/<messageId>/<attachmentId>/<part>`. Write each just before `start`. The transfer deletes it when its task finishes; on a failure, delete it before re-planning.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `ios: coordinate large uploads through the outbox`.

### Task 6: SyncEngine integration and server-draft lifecycle

**Files:**
- Modify: `ios/MailflareKit/Sources/MailflareKit/Sync/SyncEngine.swift`, `Store/Schema.swift` (migration `v5`), `Store/MailStore.swift`, `Store/MailQueries.swift`
- Test: `ios/MailflareKit/Tests/MailflareKitTests/SyncEngineTests.swift`

**Interfaces:**
- Consumes: `LargeUploadCoordinator` (Task 5) and `MailAPI.deleteDraft` (Task 2).
- Produces:
  - `SyncEngine.init` gains `uploads: LargeUploadCoordinator? = nil`.
  - `sendOutgoing` handles a message with large attachments like this:
    1. It ensures the server draft, as today.
    2. It calls `uploads.advance(messageId:)`.
    3. On `.uploading`, it skips the message, which stays `queued`. Later messages still go.
    4. On `.failed(reason)`, the state becomes `.failed(reason:)`.
    5. On `.draftGone`, the state becomes `.failed(reason: "Der Entwurf wurde auf einem anderen Gerät gelöscht oder gesendet.")`. The local files are kept, and `finishOutgoing` is not called.
    6. On `.ready`, it calls `send(..., linkExpiryDays:)`.
  - The "404 means it went" rule applies only to the `send` call.
  - The `maxAttempts` path and retries never call `send` while `hasUnfinishedUploads` is true.
  - The new table `draft_deletions(draftId TEXT PRIMARY KEY, createdAt DATETIME)` comes with:
    - `MailStore.queueDraftDeletion(_ id: String)`
    - `pendingDraftDeletions() -> [String]`
    - `completeDraftDeletion(_ id: String)`
  - The engine sends pending deletions in `flushOutbox` through `deleteDraft`, where 404 counts as done.
  - `SyncEngine.discardOutgoing(id: String) async`:
    - It pauses the message's uploads.
    - It queues the deletion of its `serverDraftId`, if set.
    - It deletes the outgoing row and its local files.
  - The app's Drafts list query in `MailQueries` excludes ids that are the `serverDraftId` of an outgoing message.
  - For the composer: `SyncEngine.pauseUploads(messageId:) async`, `reconcileUploads(previous:current:) async throws` and `discardServerDraft(of message: OutgoingMessage)`. The last one queues the deletion and clears `serverDraftId` and `uploads` on the saved message. All three pass through to the coordinator and the store.

- [ ] **Step 1: Write failing tests:**
  1. `largeUploadDoesNotBlockLaterMessage`: message A has an unfinished upload and message B is plain. B is sent, and A stays queued.
  2. `noSendWhileUploadUnfinished` (Review focus 3): A is set to `attempts = maxAttempts - 1` while the server returns 500 on `startUpload`. After the run, `FakeServer` logged no `send` for A.
  3. `draftDeletedOnWebFailsMessageAndKeepsFiles` (Review focus 4): `api.draft` returns 404 mid-upload. The state is `.failed` with the exact German reason, and the local file still exists.
  4. `readyMessageSendsWithLinkExpiry`: `send` received `linkExpiryDays == 7` and no large file inline.
  5. `discardQueuesServerDraftDeletion`: after `discardOutgoing`, the next run calls `deleteDraft` once. A 404 also clears the queue entry.
  6. `outboxDraftIsHiddenFromDrafts`: a synced draft row whose id is a `serverDraftId` does not appear in the Drafts query.
- [ ] **Step 2: Run** `swift test --filter SyncEngineTests`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add the `v5` migration after `v4`.
- [ ] **Step 4: Run** `swift test`, the whole package. Expected: PASS.
- [ ] **Step 5: Commit** with the message `ios: outbox sends large-file mail once uploaded, cleans up server drafts`.

### Task 7: App wiring: background wake, accounts, outbox UI

**Files:**
- Modify: `ios/Mailflare/App/AppModel.swift`, `ios/Mailflare/Notifications/Notifications.swift` (`AppDelegate`), `ios/Mailflare/Compose/OutboxView.swift`, `ios/tools/strings.py`

**Interfaces:**
- Consumes: Tasks 4 to 6.
- Produces:
  - `AppModel` creates one `BackgroundPartTransfer(accountId:)` and one `LargeUploadCoordinator` per account when that account becomes active. It passes the coordinator to `SyncEngine` and calls `resume()` and `run()`.
  - Switching away from an account calls `cancelAll()` on its coordinator.
  - Signing out calls `cancelAll()` and removes the account's parts directory.
  - `AppDelegate.application(_:handleEventsForBackgroundURLSession:completionHandler:)` keeps the handler for the identifier's account and calls `MailflareApp.model.backgroundUploadsWoke(accountId:)`. That method resumes the account if it is active, runs one `sendOutgoing` pass, then calls the handler. The transfer's `backgroundEventsFinished` calls it too; the handler is called once.
  - `OutboxView` row texts:
    - `"Wird hochgeladen … \(percent) %"` while uploading.
    - `"Wartet auf Netz"` while a part of the message is in the `.waiting` state (Task 4), until its next `.progress` event.
    - The failed reason, with `"Erneut versuchen"`.
  - Swipe-delete calls `engine.discardOutgoing(id:)`.
  - New strings, with their German text in `strings.py`:
    - "Uploading … %lld %" → "Wird hochgeladen … %lld %"
    - "Waiting for a connection" → "Wartet auf Netz"
    - the draft-gone reason from Task 6

- [ ] **Step 1: Write a failing test** in the app test target, `OutboxRowTextTests`: a pure `OutboxRowText.text(for:progress:waiting:)` gives the three texts above.
- [ ] **Step 2: Run** the app tests (Global constraints). Expected: FAIL.
- [ ] **Step 3: Implement** the wiring and `OutboxRowText`. Run `xcodegen generate --spec ios/project.yml` and `python3 ios/tools/strings.py`.
- [ ] **Step 4: Run** the app tests and the package tests. Expected: PASS.
- [ ] **Step 5: Commit** with the message `ios: run large uploads in the background and show them in the outbox`.

### Task 8: Composer: attaching large files, Photos as files, link lifetime

**Files:**
- Modify: `ios/Mailflare/Compose/ComposeModel.swift`, `ios/Mailflare/Compose/ComposeView.swift`, `ios/tools/strings.py`
- Create: `ios/Mailflare/Compose/MovieFile.swift`
- Modify: `ios/MailflareUITests/WalkthroughTests.swift`, `ios/tools/local-server.mjs`. The local server must set `FILES_ORIGIN`, for example `http://127.0.0.1:8799/files`, so the start route answers.

**Interfaces:**
- Consumes: `LargeFilePolicy` (Task 1), and `LargeUploadCoordinator.pause` and `reconcile` (Task 5) through the engine.
- Produces:
  - `ComposeModel.attach(fileAt:type:)` runs `LargeFilePolicy.classify`, then a free-space check. The check uses `volumeAvailableCapacityForImportantUsageKey` and needs the file size plus 2 × 64 MB. Otherwise it throws `AttachmentError.notEnoughSpace`.
  - It stores `size` and `large` on the attachment.
  - The `maxAttachmentBytes` constant goes, together with the string "This file is larger than 10 MB…".
  - `AttachmentError` gains a case per `AttachLimit` and `.notEnoughSpace`, each with its own string:
    - "Eine Datei darf höchstens 5 GB groß sein."
    - "Höchstens 20 große Dateien pro Nachricht."
    - "Große Dateien dürfen zusammen höchstens 10 GB groß sein."
    - "Auf dem iPhone ist nicht genug Speicher frei, um diese Datei zu senden."
  - `MovieFile: Transferable` has a `FileRepresentation(contentType: .movie)` that copies into the message folder. The Photos path loads videos with `MovieFile`; images keep `Data`.
  - `ComposeModel.linkExpiryDays: Int`, default 30, is saved on the message. It shows as a picker row "Link gültig" with 7, 30 and 90 days, only while some attachment is large.
  - A large chip shows a link glyph and its size.
  - `ComposeModel.restore` carries `uploads` and `linkExpiryDays`. Opening a queued message calls `engine.pauseUploads(messageId:)`. Saving or sending calls `engine.reconcileUploads(previous:current:)`.
  - Saving as Draft calls `discardServerDraft` (the queued deletion) when the message had one.

- [ ] **Step 1: Write failing tests:**
  - Unit, in the app test target, `ComposeModelLargeFileTests`:
    - Attaching a generated 20 MB file gives `large == true`.
    - With the free-space provider faked to 10 MB, the attach throws `.notEnoughSpace`.
    - `restore` then save keeps `uploads` and `linkExpiryDays`.
    - Removing a large attachment from a restored message calls `reconcileUploads` with that file missing. Use an engine stub.
  - UI walk-through step `sendsLargeFileAsLink`, against `local-server.mjs`:
    - Attach a 20 MB generated file through the file importer, send, and wait until the outbox empties.
    - Then GET the sent message from the local server: it has a linked attachment, and its body contains `/d/`.
    - Then attach a 300 MB generated file (Review focus 2, Files path) and check that the app's memory gauge in `XCUIApplication`'s metrics stays under 300 MB. If measuring is not possible in XCUITest, record the peak with `XCTMemoryMetric` in a performance test of `attach`.
- [ ] **Step 2: Run** the app tests and the walk-through (Global constraints; start `node ios/tools/local-server.mjs` after `npm run build`). Expected: FAIL.
- [ ] **Step 3: Implement.** Run `python3 ios/tools/strings.py` and `xcodegen` if files were added.
- [ ] **Step 4: Run** the package tests, the app tests and the walk-through. Expected: PASS.
- [ ] **Step 5: Commit** with the message `ios: attach large files and videos, choose link lifetime`.

### Task 9: Docs and build number

**Files:**
- Modify: `docs/ios-app.md` (a new section "Große Dateien"), `CLAUDE.md` (one sentence in the iOS bullet list), `ios/project.yml` (`CURRENT_PROJECT_VERSION: "19"`), and the regenerated `ios/Mailflare.xcodeproj`.

- [ ] **Step 1:** Document the following:
  - the flow
  - the background-session identifier per account
  - the rule never to send with unfinished uploads
  - the web-sending caveat from the spec
  - the manual device test: lock the phone during a 500 MB upload, then check that the mail arrives with a working link
- [ ] **Step 2:** Bump the build number to 19 and regenerate the project.
- [ ] **Step 3: Run** `swift test`, the app tests, and `npm run check:quality` (the repo gate; no server code changed). Expected: PASS.
- [ ] **Step 4: Commit** with the message `docs: large files from the iPhone app; build 19`.

TestFlight upload happens after merge, by the controller, through the manual CLI path in memory `ios-testflight-upload`.
