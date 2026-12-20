# Mailflare for iOS

The native iPhone app lives in `ios/`. Its design is in
[superpowers/specs/2026-11-28-ios-app-design.md](superpowers/specs/2026-11-28-ios-app-design.md).
This page describes what exists after all five stages (reading, acting on mail, writing,
notifications, search) and how to set it up.

## What the app does today

It looks like the web interface on a phone, not like Apple's Mail: the same colours in light
and dark (`ios/Mailflare/Support/Theme.swift` holds the values of `src/app/globals.css`), the
header with the menu, the name, settings and the account, the search field, the row of
categories, rows with a tick box and a star, read mail on grey and unread mail on white, the
round button for a new message, and the folders in a sidebar that slides in. Swiping a row,
pulling to refresh and haptics stay, because a phone has them. The mark on the app's icon is
also the one shown in the header, the sidebar and the setup screens, and the web's own icons
(`public/icon-*.png`, `favicon.ico`) are drawn from it. The web's compact density is a
setting of the app (**Settings → List density**), kept per device as the web keeps it per
browser.

- Signs in through Cloudflare Access with a service token of its own and then with a
  Mailflare account, including the second factor.
- Keeps the mail of the last 30 days on the phone, with content, and the smaller
  attachments. Lists and messages open without a network.
- Shows mailboxes, the folders, the five inbox categories, conversations and messages.
- In the dark, a message that brings its own design is adapted as on the web: its white
  boxes turn dark and its colours are lifted until they read, while coloured buttons and
  pictures keep theirs (`Mailflare/Reader/MailColors.swift`, a port of
  `src/components/messages/email-theme.ts`). It runs as the app's own script in a world of
  its own; the message's JavaScript stays off. Until it has run, and with **Original
  colors**, the message stands on white paper, so it is readable either way. Its style
  sheets reach only its own `html` and `body`, never the page's, and its own rules for
  light and dark follow the colours shown.
- Opens calendar, Drive, the account's settings and administration as web pages inside
  the app.
- Follows changes while it is on screen, and asks iOS to wake it now and then.

- Opening a message marks it read. Mail can be archived, deleted, starred, snoozed, moved,
  marked as spam and deleted for good, by swiping a row, from the long-press menu, for several
  rows at once, and from the reader. Every change shows at once and is sent by the next sync,
  also when it was made without a network. A change the server refuses is put back and said.

- Mail can be written, answered (to the sender or to all) and forwarded: recipients with
  suggestions from the address book, bold, italic, underline, lists and links, attachments
  from Files and Photos, the sender chosen from the mailboxes that may send. A message is
  kept on the phone the moment **Send** is tapped and goes out with the next sync, so it
  can be written without a network. It waits under **Outbox**, where a message put aside
  as a draft also stays. Sending is safe to repeat: the server keeps one draft per message
  and a message that already went is not sent again. A message the server refuses, or
  fails on five times, is marked there with the reason and can be opened and sent again.
  When its server draft is gone (deleted or sent elsewhere, or sent from the phone with the
  answer lost), the message is never finished or tried again by itself: it stays with its
  files and "Vielleicht schon gesendet – schau in Gesendet nach" (or the deleted-draft
  reason), and only **Open** or **Delete** is offered. Sent from the composer, it goes as a
  new message with a new draft. A send the server cannot confirm (`delivery_unknown`,
  `delivery_status_pending`) fails at once and is not repeated by itself. Both outcomes that may have gone out are
  marked "Zustellung unklar" with the hint to check Sent, never "Nicht gesendet".
  A message being sent cannot be opened in the composer until the send has answered; if it
  went, the composer says so instead of opening it.

- Search, from the field of every list: the mail on the phone is searched as it is typed,
  in subject, sender, recipients and content, also without a network. A word's beginning is
  enough and accents do not matter. After a short pause the server is asked too and adds
  what the phone does not hold, such as mail older than the offline period; such a message
  opens from the server. Spam is left out, as on the web.

- Notifications from Apple for new mail, once the server holds an Apple key (see
  *Notifications* below): sender, subject and the first lines, grouped by conversation,
  with the number of unread inbox mail at the icon. Archive, mark as read and delete work
  from the notification, for every signed-in account, once the phone is unlocked. Tapping opens the message, in its
  account. The notification also wakes the app so the mail is on the phone by then.

- Tick boxes show only while selecting (the small tick in the line under the header); the
  count there offers all rows shown, all rows of the list that the phone holds, or none.
  Recipients move between To, Cc and Bcc by dragging a chip or from its choices.

- The assistant, from the sparkle in the header or **Ask the assistant** in a message's
  menu: a chat that reads the mailbox with the server's tools, shows what it did, and
  leaves drafts and moves for the user to approve. A draft is shown exactly as it would go
  out before it is sent. Earlier chats are kept by the server and open from the clock
  symbol. The composer's sparkle is the writing help: a text from an instruction, a reply
  suggested from the conversation, or a better version of what is written, shown first and
  taken with **Replace**; the signature and the earlier message stay. Both need an AI
  provider set up on the web (Admin → Assistant); without one they say so. The assistant's
  settings, the automatic drafts and their jobs are on the web only.

Notifications still lack answering from the notification and the silent update of the
number at the icon when mail is read on another device; the number is corrected by every
sync instead. Writing still
lacks the web's warnings before sending (lookalike address, many visible recipients,
missing attachment), undo send, scanning a document with the camera, and drafts that
show on other devices: a draft put aside in the app stays on this phone.

## Before the first start: Cloudflare Access

Mailflare usually sits behind Cloudflare Access. The app cannot use the interactive
sign-in, so each device gets a service token.

1. In Cloudflare Zero Trust open **Access → Service Auth → Service Tokens** and create one
   token per device, named after it. Copy the Client ID and the Client Secret; the secret
   is shown once.
2. Open the Access application that protects Mailflare and add a policy with the action
   **Service Auth** that includes these tokens. Keep the existing policies.
3. If the installation uses Turnstile on its sign-in page, the Worker needs
   `MCP_ACCESS_ISSUER` and `MCP_ACCESS_AUDIENCE` (they are already set where ChatGPT is
   connected). The app's sign-in skips Turnstile and instead requires a signed Access
   assertion. When the app is protected by a different Access application than MCP, set
   `APP_ACCESS_AUDIENCE` to that application's audience tag.

A lost phone is cut off by revoking its token in Cloudflare, or by signing it out under
**Settings → Signed-in devices** in the app on another device. Either one is enough to stop
it. Changing the account's password signs every device and browser out. The web interface
does not list devices yet; that comes with the native settings.

## Server changes the app needs

Apply these migrations before the code that uses them is deployed:

- `0085_mail_changes.sql`: the change log `mail_changes` and its triggers. Every insert,
  delete and list-relevant update of a message adds a row; a nightly job drops rows older
  than 45 days.
- `0086_device_sessions.sql`: `device_sessions`, the device behind an app's session.
- `0087_app_devices.sql`: `app_devices`, the address Apple gave the app of a session.
  Only read when the Apple key is set.

New routes, all behind the usual session check:

| Route | Purpose |
| --- | --- |
| `POST /api/app/login`, `POST /api/app/login/mfa` | Sign-in for the app. Returns a device session token (`dev_…`), sets no cookie. |
| `GET /api/app/sync?cursor=&days=&limit=` | First the last `days` in pages, then only what changed since the cursor. |
| `GET /api/app/devices`, `DELETE /api/app/devices/[id]` | The devices signed in to the account, and signing one of them out. |
| `POST /api/app/push`, `DELETE /api/app/push` | The app hands over, or takes back, the address Apple reaches it at. Only a device session may. |

A device session lasts 90 days and renews itself while it is used. The app sends it in the
header `X-Mailflare-Session`, on `/api/realtime` too. It must not use `Authorization: Bearer`:
an Access application with Managed OAuth (as set up for ChatGPT) claims that header for its
own access tokens and answers 401 to anything else before the request reaches Mailflare.
The first TestFlight build did exactly that: sign-in worked, every later request was refused.

## Notifications

New mail is announced through Apple's push service from the same place that sends web push
(`sendPushNotifications`), with the same checks: a session that still holds, an active
user, the right to read the mailbox now, mail that is worth a notification
(`src/lib/push/apns.ts`). A Worker reaches `api.push.apple.com` directly; that was tried
from Cloudflare's network before this was built.

The server needs a key from the Apple developer account, created once:

1. At developer.apple.com open **Certificates, Identifiers & Profiles → Keys → +**, name
   the key, tick **Apple Push Notifications service (APNs)** and download the `.p8` file.
   It can be downloaded once. Note the **Key ID** shown there.
2. Apply migration `0087_app_devices.sql`.
3. Set on the Worker: the secret `APNS_KEY` (the whole text of the `.p8` file), and
   `APNS_KEY_ID`, `APNS_TEAM_ID` (`4F3M4YYQN3`) and `APNS_BUNDLE_ID`
   (`de.steffenvonlindern.mailflare`).

Without these four the server sends nothing to Apple and does not read the table. The app
asks for permission after the first sign-in and registers at every start; a TestFlight
build is known to Apple's production service, a development build to the sandbox. An
address Apple reports as gone is forgotten.

## First start

1. **Server address**: the address Mailflare is opened at in the browser.
2. **Access key**: Client ID and Client Secret of this device's service token. They can be
   typed, pasted, or scanned as a QR code that contains
   `mailflare-access:<client id>:<client secret>`.
3. **Sign in** with the Mailflare account, then the second factor if it is switched on.

The first sync fetches the last 30 days in pages; the list is usable after the first page.

## What is stored on the phone

| What | Where | Protection |
| --- | --- | --- |
| Access key and session tokens | Keychain | This device only, readable after the first unlock |
| Mail, one database per account | App's Application Support folder | Encrypted by iOS until the first unlock |
| Attachments up to 5 MB from the offline period | Next to the database | Same |

Signing an account out removes its mail from the phone. So does a session the server has
ended. The offline period (7 to 90 days) and the attachment rule are set in the app under
**Settings**.

## Building and testing

Xcode's command line tools are reached through `DEVELOPER_DIR`; `xcode-select` need not be
changed.

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
(cd ios/MailflareKit && swift test)
xcodebuild -project ios/Mailflare.xcodeproj -scheme Mailflare \
  -destination 'platform=iOS Simulator,name=iPhone 17' -derivedDataPath ios/DerivedData test
```

- `ios/Mailflare.xcodeproj` is generated: after adding or removing files run
  `xcodegen generate --spec ios/project.yml` and commit the result.
- German texts live in one table, `ios/tools/strings.py`. Run it after changing a text;
  `python3 ios/tools/strings.py --check ios/DerivedData` lists texts without a translation.
- The JSON the Swift tests decode comes from the real routes:
  `node ios/MailflareKit/Tests/MailflareKitTests/Fixtures/generate.mjs`.
- `node ios/tools/local-server.mjs` runs the built Worker over a local database with
  made-up mail for the simulator (`npm run build` first).
- With that server running, the walk-through drives the app through setup, the lists, the
  reader and a start without a connection, and keeps a screenshot of every step:

  ```sh
  TEST_RUNNER_MAILFLARE_UI_SERVER=http://127.0.0.1:8799 xcodebuild test \
    -project ios/Mailflare.xcodeproj -scheme MailflareUI \
    -destination 'platform=iOS Simulator,name=iPhone 17' -derivedDataPath ios/DerivedData \
    -resultBundlePath ios/DerivedData/walkthrough.xcresult
  ```

The app accepts `https` addresses only. A development build also accepts `http` for
`localhost` and `127.0.0.1`, which is how the simulator reaches the local server.

## Large files

A file over 8 MB goes out as a download link, as on the web (`docs/superpowers/specs/2026-12-19-ios-large-file-links-design.md`). The limits are the server's (`src/lib/email/large-file-policy.ts`): 5 GB a file, 10 GB and 20 files a message as links, and at most 10 inline files with 25 MB inline in total. Attaching checks free space for the copy, one part and the 500 MB the outbox leaves free beside part files. An empty file is refused when attached ("Leere Dateien kannst du nicht anhängen."), because the server takes none; a message kept with one from before fails with "Eine Datei ist leer" and keeps its files. The composer shows the link lifetime (7, 30 or 90 days, default 30) as soon as one large file is attached.

The outbox sends such a message in these steps:

1. It creates the server draft, as for any message.
2. For each large file, `LargeUploadCoordinator` calls the server's start route. The fingerprint `ios:<message id>:<attachment uuid>` makes a repeated start return the same upload with its finished parts. An upload stored by an earlier run of the app is started once more in each run, so the parts the server got while the app was away are not sent again. Until that check has an answer, and a replaced upload has been settled, none of its parts is planned, also not by another message's pass, and a check that fails (offline, say) is made again.
3. It writes each missing part to its own temporary file, read from the stored copy with `FileHandle`, and hands it to a background `URLSession` (`BackgroundPartTransfer`). While the app is on screen it prepares as many parts as fit in the smaller of 1 GB and the free space less 500 MB, so most parts are with the system before the phone is locked. A part counts with its real size (the last one is shorter), and free space that cannot be read means the background window. If not even one part fits while none of the account's parts is on its way to make room, the message fails at once with "nicht genug Speicher frei" and can be tried again once there is room; a window merely full of another message's parts only makes it wait for them. The session sends 3 at a time (`httpMaximumConnectionsPerHost`). In the background it refills at most 2 parts per file and 3 in all. The part size comes from the server's answer.
4. When all parts of a file are up, it completes the upload.
5. When every large file is complete, it reads the draft (`GET /api/drafts/{id}`). If a finished file is missing from it, the message is not sent: it fails with "Eine Datei fehlt im Entwurf", keeps its files, and "Erneut versuchen" uploads that file again.
6. Otherwise it calls `/api/send` with `draftId`, the small inline files and `linkExpiryDays`.

The background session has the identifier `de.mailflare.uploads.<account id>`, so each account has its own. It continues while the app is left or the phone is locked. When iOS ends the app, it wakes it through `handleEventsForBackgroundURLSession`, and the coordinator matches the running tasks to message, file and part by `taskDescription`. If you swipe the app away, iOS cancels the tasks, and the next start continues from the parts the server holds. Only the active account's uploads run.

A wake only sends; nothing is pulled, also when it launches the app. Once the session has delivered the wake's events, `SyncEngine.sendAfterUploadEvents()` waits until the coordinator has handled them (a marker behind them in the transfer's events) before it starts any part, sends what is ready, and makes another pass if a part's end made a message ready meanwhile or a file's complete is still owed, up to one pass more than the five attempts, so a complete that keeps failing has failed its message before the wake ends. The app's own start after a wake's launch only syncs; it does not open the account again. iOS's completion handler is called only after that. With the app open, a message is sent as soon as its last file is complete, not at the next sync. A send asked for while a sync runs makes that sync pass the outbox once more before it ends, so a file completed after the sync passed the outbox is not left for the next one.

A part that ends with a server error (5xx, 408, 409, 429) or a transport error other than a lost connection, and a start or complete the server fails or throttles (429), count towards the message's five attempts. A failed start or complete with no part of its message on its way is tried again after 20 seconds, as no part's end would come to do it, whether it failed in an outbox pass or after a part's end; a part that goes up resets them, so scattered errors do not stop a long upload. The fifth fails the message at once with "Die Dateien konnten nicht hochgeladen werden", and its parts stop. A lost connection or a timeout does not count: the background session waits for the network, and while the phone has none (`NWPathMonitor`) the outbox row says "Wartet auf Netz".

The app never calls `/api/send` while an upload of the message is unfinished, including on "Erneut versuchen". The server discards uploads idle for more than 10 minutes and sends without them. A 404 from a complete or part request is ambiguous, so the coordinator reads `GET /api/drafts/{id}` to tell a finished file from a lost upload or a missing draft.

A message with running uploads stays queued with its progress and does not hold back later messages. A refused file (`LINKS_UNAVAILABLE`, 413) fails the message with the server's reason at once, also when no send pass follows; a part that finds the draft gone does the same. Discarding a message cancels its tasks, removes the local files and queues a permanent delete of its server draft, also of one whose creation answer was lost (asked for again by its request id). A draft opened from the web's Drafts list is never deleted by the phone; instead the large files the phone put on it are queued for removal (`draft_file_removals`), so sending that draft from the web does not carry them. Discarding, and "Als Entwurf sichern", start a send-only pass at once, so these removals and draft deletions do not wait for the next sync; offline they go with the first sync after. The phone never sends a draft while a removal for it is still pending. The end of a part of a file that was removed or finished meanwhile is ignored. Part files go with the message when it is sent, discarded or saved as a draft, and a coordinator that starts deletes those of messages no longer stored.

The server draft exists while the upload runs and is hidden from the app's Drafts list. If it is deleted or sent elsewhere meanwhile, the message fails and keeps its local copy; the outbox offers no "Erneut versuchen" for it, and the composer sends it as a new message, with its files uploaded again. On the web the draft stays visible, and sending it from there while the phone uploads sends whatever is complete. This is accepted for a single-user installation.

Opening a queued message in the composer pauses its uploads. Cancel on a message that is still loading or was not changed only gives it back to the outbox, and giving it back lets its uploads go on with an outbox pass. The bin, and Cancel after a change, always ask before a stored message is thrown away, however empty it looks, and such a message cannot be swiped away. A composer that goes without a choice (another message opened from a notification, say) first waits for a Send, Save or Discard under way, then keeps a changed outbox message, or a new one with content, as a draft, so it neither goes out as stored before nor is lost. If that cannot be kept, the outbox never gets the stored original back: it stays held and is turned into a draft where the store still allows it. The outbox also ignores a release while it is bringing the composer's change to the server draft. Before another account's mail is closed, the app waits (at most 10 seconds) for its open composer to leave. Files cannot be attached or removed while Send or Save is keeping the message; a file picked then is refused with a note. On save or send, removed files are deleted from the server draft and added files start new uploads; a removed file's copy on the phone goes only once the message is kept. "Als Entwurf sichern" waits for a start or complete under way, then gives up the server draft, except after a send was attempted: then the draft and that note stay, so sending it again says it may have gone instead of sending twice. A forward keeps its original, so its new draft carries the original's files again. Send and Save wait while picked Photos media is still being copied in, a line says "Video wird vorbereitet …", and the composer cannot be swiped away meanwhile; Discard or closing the composer stops every batch, and nothing is attached afterwards.

Caveat: a part created while the app is in the background is scheduled at the system's discretion, so iOS may hold it until the phone is charging or on Wi-Fi. That is why the parts are prepared ahead while the app is on screen; what is left after the phone is locked may go slower.

To try it locally, run `node ios/tools/local-server.mjs`. While it runs it sets `FILES_ORIGIN=http://localhost:8799` in `dist/server/.dev.vars`, so the preview sends large files as links. The account `ben@links.example.test` can send. In a DEBUG build, `MAILFLARE_UI_GENERATED_FILES=20000000,300000000` makes **File** attach generated files of those sizes. The walk-through step `sendsLargeFileAsLink` uses it.

If CoreSimulator is out of date, as on the maintainer's Mac, the app tests and the walk-through cannot run. Build them anyway with a generic destination:

```sh
xcodebuild build-for-testing -project ios/Mailflare.xcodeproj -scheme Mailflare \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath ios/DerivedData CODE_SIGNING_ALLOWED=NO
```

Test on a device before relying on it, because the simulator's background sessions are unreliable. Attach a file of about 500 MB, tap send, and lock the phone. Wait for the upload. Check that the mail arrives with a working link.

## Getting it onto a phone: TestFlight through Xcode Cloud

The project is ready for it: bundle identifier `de.steffenvonlindern.mailflare`, team
`4F3M4YYQN3`, automatic signing, a 1024 px icon without transparency (drawn by
`ios/tools/make-icon.swift`), a privacy manifest, and the export-compliance answer in the
Info.plist. An unsigned release archive builds with package resolution switched off, which
is how Xcode Cloud builds. What is left needs the Apple account and is done once:

1. **App record.** In App Store Connect choose **Apps → + → New App**: platform iOS, bundle
   ID `de.steffenvonlindern.mailflare` (register it under *Certificates, Identifiers &
   Profiles* first if it is not offered), SKU `mailflare-ios`. The name must be free in the
   whole App Store, also for an app that only ever lives in TestFlight; if "Mailflare" is
   taken, any other name works, the name under the icon stays "Mailflare".
2. **Workflow.** Open `ios/Mailflare.xcodeproj` in Xcode, then **Integrate → Create
   Workflow**. Pick the app `Mailflare`, let Xcode Cloud connect to the GitHub repository,
   and set:
   - Start condition: branch changes to `main`, limited to files under `ios/`.
   - Action: **Archive**, scheme `Mailflare`, platform iOS.
   - Post-action: **TestFlight Internal Testing**, with a group that holds the testers.
3. **Testers.** Internal testers are people of the App Store Connect team (**Users and
   Access**); add them to the group. They install the TestFlight app and accept the invite.

Xcode Cloud numbers the builds itself. A TestFlight build runs for 90 days; every later
build renews that. Nothing needs to be built in a script before the archive, so there is
no `ci_scripts` folder.

To try a build before the pull request is merged, start the workflow by hand for the
branch `feature/ios-app` (**Start Build** in Xcode's Report navigator or in App Store
Connect).

## What it looks like

Taken by the walk-through in the simulator, with made-up mail:

| Inbox | Message | Newsletter | Sidebar |
| --- | --- | --- | --- |
| ![Inbox](screenshots/ios/04-inbox.png) | ![A conversation with an attachment](screenshots/ios/05-reader.png) | ![An HTML newsletter with its pictures held back](screenshots/ios/07-newsletter.png) | ![The sidebar with mailboxes and folders](screenshots/ios/08-mailboxes.png) |

| Without a connection | Devices | Dark | Dark newsletter |
| --- | --- | --- | --- |
| ![The inbox offline](screenshots/ios/12-offline-inbox.png) | ![Signed-in devices](screenshots/ios/11-settings-devices.png) | ![The inbox in dark](screenshots/ios/16-dark-inbox.png) | ![A newsletter in dark](screenshots/ios/18-dark-newsletter.png) |

| Swipe from the leading edge | Swipe from the trailing edge | Selecting several |
| --- | --- | --- |
| ![Archive and mark](screenshots/ios/21b-swipe-leading.png) | ![Move, snooze, delete](screenshots/ios/22-swipe-actions.png) | ![Several rows selected](screenshots/ios/24-selection.png) |

| Writing | Answering | Outbox |
| --- | --- | --- |
| ![A new message](screenshots/ios/31-compose-written.png) | ![A reply with the original folded](screenshots/ios/32-compose-reply.png) | ![A message waiting to be sent](screenshots/ios/33-outbox.png) |

| Search on the device | Older mail from the server |
| --- | --- |
| ![Results from the phone](screenshots/ios/40-search-device.png) | ![A result only the server has](screenshots/ios/41-search-server.png) |

## Layout

One file holds the measures of every screen, `ios/Mailflare/Support/Layout.swift`, so that
text, fields, marks and bars line up from one screen to the next.

- **One margin.** Text, fields, chips, the content of a row and the outer marks of a bar
  start and end 16 points from the edge (`Metrics.margin`).
- **Marks are flush too.** An icon button is `IconButton`, or `IconGlyph` inside a menu: a
  touch area of 44 by 44 points around an 18 point mark. At the end of a bar it gets
  `edge:` and the bar is inset by `Metrics.iconEdge` on that side. A symbol has air inside
  its own box, a different amount for each; `SymbolInk` measures it once per symbol, and
  the mark is moved by it so that what is drawn stands where the text around it stands.
- **Distances** come from one scale: 4, 8, 12, 16, 24 (`Metrics.space1` to `space6`). Tight
  inside a group, generous between groups. An optical correction of a point or two says in
  a comment what it corrects.
- **Heights.** A bar and a line of a form are 48, anything tappable at least 44, a chip 36.
- **Text** has a size by its role (`Typo`: display, brand, title, body, callout, button,
  subhead, footnote, caption), not a number of its own. The sizes are fixed; the app does
  not follow the system's text size yet.
- **Colours** come from `Theme` only, which is what makes light and dark agree with the web.
- **Corners** are 8 (chips), 12 (fields and cards), 18 (a bubble) or a capsule.
- **Buttons with words** are `.pill` (the one action of a screen), `.pill(prominent: false)`
  (the actions beside it) or `.chip(selected:)` (a choice among a few).
- **A sheet** starts with `SheetHeader` and has its actions in a `BottomBar`; **a screen
  opened from another** starts with `ScreenHeader`. Neither shows the system's navigation bar.

What the system draws itself stays as it is: alerts, confirmation dialogs, the contents of
menus, swipe actions, switches and pickers.

## What only a real iPhone can show

The simulator and the tests cannot prove these, and none of them has been tried on a device:

- Cloudflare Access with a real service token, for API calls, the realtime connection and
  above all the in-app web pages. Those rely on the cookie Access returns for a
  service-token request reaching every request of the page.
- Haptics.
- Background refresh, which iOS grants as it sees fit.
- Fetching attachments only on Wi-Fi.
- The camera for the QR code.
- Notifications. The tests prove what the server sends to Apple and what the app does with
  a notification; the delivery itself needs the Apple key and a phone.
- Uploads that continue with the phone locked, and a large file's link arriving in a real mail.
- Sending a message for real. The local test server has no way to deliver mail, so the
  tests prove the requests and their order, not a delivery.
