# Startup and folder navigation with large imports

The first startup-counter request on the production imported mailbox took about
17.8 seconds on 2026-10-14 (roughly 59,000 messages in a 4 GB D1 database). Its
query plan fetched message-table rows and built a temporary grouping tree.
Warm requests were faster, but still made several D1 round trips. The counter
join for labels also read message-table rows. Inline mail bodies made these table
reads expensive even though the response needed only metadata.

Migration `0073_mail_metadata_indexes.sql` adds two derived covering indexes:

- `messages_counts_cover_idx`: exact aggregates grouped by mailbox, legacy
  folder, category, direction, status, read flag, star flag and snooze time.
- `messages_page_cover_idx`: mailbox/status/folder/direction and newest-first
  page predicates, with category, snooze and thread metadata available in-index.

These indexes contain no mail content. The existing backup table list is unchanged;
normal migrations rebuild the indexes when restoring mail to a fresh database.
Counters remain exact; this change does not replace them with estimates or caps.
The grouped-counter query reads only the covering index, never message rows with
their bodies. Tests verify query plans using imported mail with large bodies. Since
2026-12-02 it also groups by each message's label set and therefore sorts that
metadata in a temporary tree (see *Label counts in the folder pass* below).

The counter API batches folder, scheduled and label tallies into one D1 request,
using one consistent database snapshot. The message-list API reuses its already
loaded, current authorized-mailbox list instead of performing a second mailbox
access lookup. Valid read grants and disabled mailboxes still govern access.

Folder clicks no longer await list preloading or an artificial progress delay.
Navigation starts immediately; the destination keeps its own loading state and
shares the in-flight preload. The authenticated app shell is revealed independently
of pending mail data, so a slow list cannot hold the menu behind the startup splash.
The small startup transition is retained.

Counter refreshes for the same scope share an in-flight request, including forced
refreshes. If data changes while a request is pending, one fresh follow-up runs
after it rather than starting overlapping archive-wide aggregates. Old-generation
responses cannot refill the cache. Session switches clear pending state so the new
account does not wait for the previous account's request.

Regression checks cover exact counts, metadata-only query plans, immediate menu
navigation with an unresolved request, startup with pending data, refresh coalescing,
follow-up invalidation and account isolation. Timing measurements distinguish API
latency from full browser startup; network and cache conditions can change results.

## First category load and conversation view

Follow-up measurements of the first category pages found roughly 6.5 seconds for
Promotions in the default conversation view and 15.5 seconds for the first Social
single-message request. SQLite's DISTINCT optimization still selected an older,
ordered conversation-key index that required reading large message-table rows to
check category, status, direction and snooze predicates.

Migration `0074_category_conversation_indexes.sql` replaces the two incomplete
expression indexes with `messages_conversation_cover_idx` (mailbox, normalized
conversation key, dates and all required membership metadata). It adds
`messages_category_page_cover_idx` for category/status/direction and newest-first
selection. Exact DISTINCT counts, heads and matching conversation members are
checked for covering-index plans in all four categories, including the two-status
invoice/order views. Labels and conversation action membership remain intact.

Conversation count and head queries use one D1 batch. After selecting the visible
page, member IDs, thread totals, scheduled times, contact metadata and labels load
concurrently; they retain the same authorized mailbox/user scopes.

Sidebar preloads now follow the stored conversation preference, matching the
actual default page cache key. Previously a click requested a single-message page
and the destination requested a separate grouped page. Drafts stay ungrouped.
Tests verify that duplicate preload callers join the same request.

## Label counts in the folder pass (2026-12-02)

On the live installation (73,774 messages in one mailbox, 105,345 labels on 64,646
of them, 23 folders) the label counter of `GET /api/messages/counts` read about
528,000 rows per call, 84 % of all rows the database read in a day (D1 insights:
483 calls, 255 million rows). It walked the mailbox's covering index a second time,
looked up each message's labels, and then looked up `folders` (index entry plus
table row) for every one of the 105,000 labels before sorting them by folder.

The folder counter now groups its rows by the message's label set as well
(`messageLabelSet`, a JSON array from `message_labels_unique`), and `buildLabelCounts`
turns those few hundred groups into label counts with the former rules: only labels
of folders in the message's own mailbox, no spam, trash or templates, other users'
drafts already left out by `draftsVisibleTo`, unread meaning inbound and unread.
The folders of the counted mailboxes are one small separate statement in the same
batch. No migration and no new index.

| Measured | Before | After |
|---|---|---|
| Live, rows read per call (read-only, 2026-12-02) | 602,428 (74,007 + 528,421) | 318,651 |
| Live, D1 time per call, warm, 4 alternating runs | 237–454 ms | 279–323 ms |
| Miniflare D1, 60,000 live-shaped messages | 525,879 | 272,257 |

The live label counts of all 20 labels were identical. At the measured 483 calls a
day this saves about 137 million rows read a day, roughly 45 % of the database total.
What remains per call is one pass over the covering index, the label rows of each
labelled message plus the row ending its range, and the sort of the grouped rows;
fewer rows would need counts kept by triggers (a migration). The group key starts
with the label set because most messages share all folder columns, which keeps the
sort's comparisons short. `tests/label-counts-performance.test.mjs` keeps the former
query as a reference over spam, trash, drafts of other users, templates, snoozed,
scheduled and archived mail, several labels per message and labels of another
mailbox's folder, for every scope, and measures rows read with Miniflare's D1.

Call frequency was left as it is. Each call follows a real event (returning to the
tab, a realtime change, an own action, opening the mailbox switcher, an app sync);
refreshes are already debounced by 150 ms and share one request per scope.

## Reducing request overhead and overlapping refreshes

Authenticated API calls now resolve the live session and user in one joined query.
Token hashing, expiry checks, account disabling and revocation remain enforced on
fresh database state. Mailbox discovery batches owned and delegated mailbox queries
while retaining the same disabled-mailbox and grant predicates; it does not cache
permissions. Ungrouped message pages also batch their exact count and page query.
These changes save three sequential D1 round trips on an ungrouped message request
and two on the default conversation request, without changing list data or scope.

Forced list refreshes share the pending query for the same scope and generation.
Changes while a query is pending schedule one fresh follow-up instead of overlapping
requests. Stale responses cannot refill the cache, and a failed old query still
allows the fresh follow-up. Account changes start requests immediately and prevent
old pending listeners from starting another query under the new session.

Regression tests exercise live session expiry/revocation and disabled users,
delegated permission removal, exact pagination and labels, refresh coalescing,
failed and successful stale responses, and account isolation.

## Login entry, previews, bulk reads and profile photos

The root now renders the existing login entry rather than a marketing page. Valid
cookie sessions redirect directly to `/inbox`; the public auth guard still supports
saved bearer sessions. `/login?add=1`, first-run setup and MFA keep their existing
checks. Login and MFA use a compact single-column shell.

Preview generation removes tracking URLs, Markdown link targets, HTML-only fallback
notices and invisible padding before truncation. A meaningful HTML/preheader excerpt
can replace an empty or boilerplate-only text part. Existing poor previews are
repaired only on the authorized visible page: at most 25 IDs, 16K text characters and 64K
HTML characters per message, with conditional metadata writes. Normal subsequent list loads
remain body-free; no archive-wide regeneration or AI request is required. Desktop
rows reserve space for preview text beside long subjects and use stronger contrast.

Read/unread scope actions add an opposite-state predicate before preview counting
and chunk selection. Migration `0075_message_read_actions_index.sql` supplies a
small `(mailbox_id, read)` index with implicit rowid ordering. Sparse mailboxes skip
already-correct rows; saved chunks, snapshot boundaries and grant checks remain in
place. Direct ID actions also avoid unchanged updates/audit entries. A regression
fixture with 60,000 read messages and three unread messages processes exactly three;
a fresh repeat processes zero and finishes immediately without queue delivery.

The header profile photo loads its full optimized image eagerly at high priority,
without the sequential blurred-preview step. Private avatar responses vary by
Cookie and Authorization and cache in the browser for five minutes; existing
versioned URLs still invalidate local upload changes immediately. Fingerprinted
assets retain their public immutable policy, while personalized HTML/RSC and API
responses without an explicit policy use private/no-store.

Cloudflare zone `steffenvonlindern.de` was checked on 2026-10-14: Brotli was off and
was enabled/verified; HTTP/3 and Early Hints were already on. The cache-rules phase
had no entrypoint rule set. No cache-everything rule was added.
