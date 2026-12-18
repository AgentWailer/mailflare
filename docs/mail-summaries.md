# Mail summaries and verification

Migration 0090 builds four derived tables. No body, subject or address is copied.
Apply it using the release order in [operations](operations.md). The web counters,
badge and JMAP counts read the same groups. An author-only lookup without current
mailbox grants still uses the source rows.

- `mail_count_members` records each message's contribution, including its set of
  labels. This lets cascading label removal subtract the old contribution.
- `mail_count_groups` stores the multiplicity of each combination. Private drafts
  and templates include the author in the key. Snooze times remain timestamps
  so counts change when the clock advances. Each distinct snooze time therefore
  keeps its own group, also after the snooze has run out.
- `mail_inbox_heads` and `mail_inbox_sizes` store the newest unsnoozed member per
  thread and the exact number of those threads per mailbox. The query merges
  elapsed snoozes at read time from `mail_expired_snoozes`, which 0091 limits to
  snoozed mail that the primary inbox policy still shows. A returned snooze costs
  every page until it leaves the inbox or is unsnoozed. Other categories, combined
  mailboxes, search and additional filters use the general query. Page hydration
  rechecks the full scope.

The migrations (including the `mail_expired_snoozes` predicate of 0091), triggers
and query must agree with the inbox policy in
`src/lib/mail-sorting/categories.ts`. If that policy changes, migrate the derived
data and test both directions of membership changes.

## Verification

Run `npm run db:bundle` and then
`node --test tests/label-counts-performance.test.mjs tests/rescue-backup.test.mjs tests/api-pagination.test.mjs`.
The tests compare original and grouped results, exercise both sides of migration
and restore, and measure D1 rows read using synthetic data.

For a one-off check on a recovered copy, each query below should return zero.
The checks scan the source data. Keep them off the request path.

```sql
WITH expected AS (SELECT mailbox_id, bucket, count(*) AS total
 FROM mail_count_input GROUP BY mailbox_id, bucket)
SELECT (SELECT count(*) FROM (SELECT * FROM expected EXCEPT SELECT * FROM mail_count_groups))
     + (SELECT count(*) FROM (SELECT * FROM mail_count_groups EXCEPT SELECT * FROM expected));

SELECT (SELECT count(*) FROM (SELECT * FROM mail_inbox_initial EXCEPT SELECT * FROM mail_inbox_heads))
     + (SELECT count(*) FROM (SELECT * FROM mail_inbox_heads EXCEPT SELECT * FROM mail_inbox_initial));

WITH expected AS (SELECT mailbox_id, count(*) AS total FROM mail_inbox_heads GROUP BY mailbox_id)
SELECT (SELECT count(*) FROM (SELECT * FROM expected EXCEPT SELECT * FROM mail_inbox_sizes))
     + (SELECT count(*) FROM (SELECT * FROM mail_inbox_sizes EXCEPT SELECT * FROM expected));
```

All four tables are internal. Legacy restores rebuild them through triggers.
Encrypted rescue restores create triggers after importing rows, then populate
members and heads from the restored views. Use both recovery scripts from this
release or later. A pre-0090 snapshot can still be restored and migrated.

## Cost and performance

In a local 60,000-message fixture with 97,500 labels, the counter queries read
590 D1 rows after migration and 272,282 before. Selecting 25 primary inbox thread
heads and the total read 60 rows on the first page and 62 after a cursor at 301.
These exclude page hydration, authentication and network time.

Local SQLite allocated about 12 MiB more space on this fixture. Updating 1,000
read flags took a median 11 ms versus 6.5 ms before migration over five rolled-back
trials. Actual overhead depends on IDs, label sets and thread distribution.
Watch database size, write volume, import time and bulk-action latency at rollout.

For browser measurements run `PERF_CHECK=1 PERF_RUNS=3 npm run perf:bench`
against a fresh production build. Repeat separately with `PERF_BODY=html` and
a different `PERF_OUTPUT` path to measure HTML on first open. Compare matching
body types and viewports. Browser frame timestamps and Playwright timings have
different start points and should be compared separately.

For reference, the local Chromium fixture at 390 px with 4× CPU throttling
and 100 ms network latency recorded these browser-visible timings. The baseline
was a single run. Treat differences as directional. Repeat on the same host
before attributing small changes to code.

| Measurement | Baseline text | Updated text (3 runs, p50) | Updated HTML (2 runs, p50) |
| --- | ---: | ---: | ---: |
| Cold list | 2,964 ms | 2,371 ms | 2,361 ms |
| Warm list | 388 ms | 353 ms | 350 ms |
| First open | 642 ms | 334 ms | 649 ms |
| Warm open | 229 ms | 203 ms | 314 ms |
| Cold startup JS excluding catalogue | 1,159,705 B | 1,140,709 B | 1,140,709 B |
| Additional JS on first open | 381,578 B | 96,309 B | 388,504 B |
| Cold startup requests | 100 | 75 | 75 |
| Warm startup requests including cache hits | 110 | 85 | 84 |

The benchmark uses nearest-rank percentiles. With two HTML runs p50 is the
lower sample. The local server's transfer sizes do not predict production
compression. The request limits are 79 cold and 86 warm, down from 111 for both.
