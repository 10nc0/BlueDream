# Ingestion ordering and recovery

## Ordering contract

WhatsApp and LINE remain receive-only. HTTP webhook acknowledgments are not
messaging replies. Development does not claim, recover or clean shared packets
or legacy outbox jobs. There is no outbox fast-path sender.

## One delivery coordinator

### Burst intake and provider retries

Acceptance uses bounded, per-pool microbatches (up to 128 packets). Replicas
still share the short database admission gate: it assigns committed ingress
order, enforces the exact 10,000-packet pending/processing cap and atomically
records provider identities. It no longer holds that gate for a separate series
of database roundtrips for every photo. Indexes cover modern and legacy
idempotency lookups and active backlog counts.
Small arrivals coalesce for at most 50ms; a full batch proceeds without that wait.
This avoids tiny transactions while the rest of a burst is still arriving.

The temporary admission buffer is bounded to 2,048 waiting packets per pool,
with a five-second waiting deadline. It is NOT durable acceptance: a 200 response
is sent only after the batch transaction commits. Full or unavailable admission
returns 503 and Retry-After; known duplicate retries still succeed at capacity.
The disk-backed backlog holds media references, not downloaded media buffers.
Delivery concurrency and Discord rate-limit delays remain bounded separately;
acceptance throughput is not a promise of immediate Discord delivery.

**Twilio does not retry HTTP 5xx by default.** Its documented default retry policy
is `ct` (connection failures), not `5xx` or read timeout. For loss recovery during
overload/outages, configure the inbound WhatsApp webhook with the fragment
`#rc=5&rp=ct,rt,5xx` in Twilio, retaining the existing HTTPS path. This fragment
is provider configuration, is not sent to the server, and must not be included
in the server's signature-validation URL. Check any existing URL fragments
before combining settings. Retry-After alone is not proof that Twilio retries.
Retries are bounded by Twilio's total-time policy; prolonged outages or sustained
capacity exhaustion still need provider failure monitoring and reconciliation.

Reference: https://www.twilio.com/docs/usage/webhooks/webhooks-connection-overrides

Run `npm run test:inpipe:bursts` for signed HTTP requests against isolated
PostgreSQL tables: 14 messages, then 20 concurrent senders with 30 messages each
across two independent admission instances. It reports acceptance latency and
SQL roundtrips and verifies duplicates, exact cross-instance capacity, legacy
identities and retryable failures. These tests do not send live provider media.

`DeliveryCoordinator` in `lib/ordered-inpipe.js` is the shared implementation;
`OrderedInpipe` is only a compatibility export of that same class.

Publishing caller graph:

```text
WA / LINE / existing channel routes ── accepted message_queue packet ─┐
agent/message + webhook/:book ─────── accepted message_queue packet ──┤
non-queued routeUserOutput caller ─── accepted outbox-kind packet ────┤
                                                                    ▼
                        shared atomic claim → routing/placeholder → media
                          → ledger receipt → subscriber chunk receipts
                          → archive → fenced completion / retry / hold

generic storage-only ingress ───────── writeDrop (unchanged; no publication)
legacy outbox worker ───────────────── quarantine only (no publication)
```

Before, three competing execution paths could publish: ingestion, immediate
outbox send, and legacy outbox polling. Now there is **one claim implementation,
one lease table, one fencing implementation, and one receipt/retry/hold state
machine**. Provider adapters only format and transport payloads. No new queue
table, broker, channel or storage dependency was added. Failed media reuses the
existing limbo thread through the canonical Hermes publisher and Thoth reader.

Every new accepted event has an immutable acceptance ID/time inside its existing
queue payload. Repeated provider IDs deduplicate before admission; distinct events
with identical text remain distinct. New message references include the accepted
event as a derivation input without changing their format, sender/content hashes,
proof version, or any stored historical reference. Legacy rows keep their original
derivation. Message/breath anchors, proof capsules and destination plans are
checkpointed; retrying does not rebind them to a new timestamp or configuration.

New inpipe acceptances also record the receiving process boot ID/sequence and its
observed shared breath count, observation time and freshness. PostgreSQL supplies
the durable acceptance timestamp. Each destination receipt records the outpipe
attempt and confirmed breath snapshots plus the count delta from intake. These
stamps are forensic metadata only: queue IDs still define order, provider IDs
define deduplication, and completed-row compaction retains the stamps and receipts.

Webhook/agent ordering is scoped to the authenticated tenant/book (claimed sender
fields cannot create a separate order lane). Outbox admissions are scoped by
tenant/book/sender; their deduplication identity also includes tenant/book.
WA/LINE serialize short routing decisions per channel/sender, not slow delivery.
The latest preceding accepted route supplies affinity for ordinary follow-ups,
including LINE platform IDs. A join code overrides it. The registry record is
revalidated, and each packet then freezes its own snapshot. Queue IDs, not equal
timestamps or a later retry, decide that affinity.

Queue IDs define **durable accepted ingress order**, assigned in an atomic
acceptance transaction. Media priority and timestamps do not determine delivery.
Provider identity deduplication commits with acceptance, so a failed/full enqueue
does not consume the provider ID. Completed queue records cover provider retry
windows, including Twilio's.

New acceptance payloads carry `flow: 2`. Short `route` and `deliver` phases use
the existing queue. Different books prepare/deliver concurrently; deferred media
recovery can overlap its own book's successors. Delivery gates are book-local across senders: different
resolved books are independent even for the same sender. A valid explicit book
switch can supersede a failed routing barrier without replaying that original.
Only pending/processing routing decisions serialize ordinary follow-ups. A terminal
failed route remains held for review but does not freeze later packets; a follow-up
without a join code uses the last confirmed book route rather than the failed switch.
Legacy queue heads follow the same terminal-failure rule, so historical failed
route rows cannot strand pending successors; the failed row itself is not replayed.

The book-scoped reference is `(book, accepted ingress ID)`. Its numeric component
is monotonic and immutable, **not a dense per-book count**: other books/notices
can consume intervening IDs. This preserves accepted order even when independent
routing lookups finish at different times.

Default local capacity is four workers, configurable from one to four through
worker dependency options. Database claims enforce four active leases across
replicas and at most two resolved active entries per book. Short routing phases
do not incur publication pacing. Claim eligibility groups route/book heads once
instead of comparing every candidate with every older packet.

Hashtags are ordinary message text in this bridge, not a mutable “current group”
variable. A burst such as `#A, A1, A2, video A, #B, B1` keeps its accepted logical order.
No delayed attachment inherits tags or routing from whichever hashtag is current
when its download finishes. Routing and destination snapshots are persisted
before expensive processing and reused on retries.

An old provider timestamp arriving in a **later webhook** remains later in ingress
order. Neither Twilio's MessageSid nor DateCreated is a reliable contiguous
conversation sequence. We cannot reconstruct a missing or reordered upstream
webhook from a timestamp alone. Archive `sent_at` retains the provider time;
`recorded_at` records ordered archival commit time.

## Publication and failure policy

Every claim has an expiring fencing token. Renewals run while work is active;
publication checkpoints and completion require the same unexpired token.
Media preparation has a **30-second** budget, binary uploads **60 seconds**, and
text publications **10 seconds**. A five-minute hard ceiling bounds a
multi-destination pass; these stage limits do not reset the 30-minute
acceptance-based recovery deadline. Transports receive cancellation signals; after
abort, the coordinator waits up to five seconds for the client call to settle before
releasing the packet. If it does not settle, no settlement proof is recorded and an
absence check cannot authorize a resend.
Remote attachment downloads have a 25 MiB maximum and bounded network retries;
Discord uploads are bounded too. Buffers are not serialized into the queue.

Before each external publication, the row records `started`. On success it
stores a minimal receipt. A restart after receipt persistence reuses the receipt,
stable archive ID and routing snapshot; archive retries do not repost.
Discord Bot sends also carry an enforced nonce, but the nonce's short dedupe
window is **not** relied upon for long-term exactly-once delivery.

The Nyanbook ledger thread is canonical. Its exact receipt must be confirmed before
subscriber webhook/channel fan-out begins; subscribers mirror the ledger entry and
its CDN media rather than independently reconstructing an ingress packet. A ledger
failure holds only that packet's fan-out. After ledger confirmation, configured
subscriber destinations and chunks progress independently.

An expired `started` send or ambiguous network/5xx result is **unconfirmed**, never
blindly replayed. New thread publications persist their attempt time, deadline,
transport-settled time, publisher, frozen destination, entry marker, and immutable
reference. Thoth will not inspect history until the transport call is recorded as
settled and its timeout plus a 15-second grace window has passed. It restores a
receipt only for one exact publisher/entry/reference/attachment match. Absence is
actionable only when the scan covers the attempt window; empty, forbidden,
incomplete, or ambiguous reads remain held. Destinations without a read-only
verifier remain explicitly held rather than replayed. Legacy sends without these
references are not automatically replayed. Discord chunks have independent
receipts; 429 cooldowns persist across replicas and do not replay accepted chunks.

After one failed/timed-out attempt, the shared disposition helper persists a
gap and releases ready successors. Known non-delivery retries at most eight
times, with 5/10/20/40/80/160/300-second capped backoff, honoring longer provider
cooldowns. The immutable deadline is **30 minutes from original acceptance**,
not a foreground wait. A claim sweep escalates overdue recovery even if its next
retry is later. Stopped workers cannot enforce a wall-clock promise: they preserve
the overdue deadline and escalate on return, rather than resetting it.

Physical arrival can be 1,2,4,5,6,7 followed by “Late arrival — original entry #3”.
The logical index and Ref do not change. Notices distinguish delayed, unconfirmed
and unrecoverable media; they use independent accepted packets/receipts and one
bounded foreground attempt. Failed notice admission is repaired from durable
gap state. Neither a notice failure nor uncertainty becomes an indefinite blocker.

Confirmed receipts prevent reposts. Nyanbook ledger confirmation, each subscriber
confirmation, and all-destinations completion are separately timestamped. Logs
include sanitized stage, HTTP/provider code, retry/recovery timing and disposition.
Minute summaries include pending, active, held, gap, blocked, unresolved and
oldest-wait metrics. The authenticated book-read API exposes book-scoped delivery
status, never private object keys or credentials. Legacy payloads keep their
conservative replay policy; existing held originals are not automatically replayed.

### Temporary media retention

- **Reuse the existing `LIMBO_THREAD_ID`**, not another bucket/channel. Hermes
  uploads using the existing multipart publisher; Thoth reads attachment IDs to
  resolve fresh signed URLs. Confirm limbo's service-only visibility before rollout.
- Healthy media goes directly to its book. A confirmed book attachment is reused
  for retries; it is never copied to limbo or deleted as temporary media.
- A failed/stalled book upload opens its durable gap first, rotates the fencing
  token, and gets one bounded recovery attempt to retain the already-retrieved
  bytes in limbo. Ready successors need not wait for that retention attempt.
  Stage budgets bound each foreground and recovery operation. Limbo receipts
  and original book receipts are separate; an ambiguous limbo upload is never
  blindly repeated or confused with an uncertain customer delivery.
- Restart recovery stores channel/message/attachment IDs, hash and type, not an
  expiring URL. If limbo also fails before receipt confirmation, file retention
  is unconfirmed—not a claimed recoverable copy. Indices and source references
  remain available for explicit recovery/reconciliation.
- Limits: **25 MiB/file, 256 MiB/tenant, 1 GiB aggregate**. Database-serialized
  reservations protect limbo quotas across replicas. Confirmed canonical book
  copies do not consume temporary-storage quota. Four process-local media slots
  bound primary input buffers to 100 MiB at the file limit, plus stream/SDK copies;
  RSS is not claimed to equal that primary-byte limit.
- Opaque tenant-scoped keys retain SHA-256, size, MIME, safe filename and expiry.
  Common image/video/PDF signatures are checked and HTML is rejected. Reads
  verify tenant, digest and size before forwarding.
- Retain temporary copies for **24 hours from reservation**, independently of
  30-minute escalation. Delete confirmed limbo copies sooner after all required
  delivery/archive is confirmed. Cleanup uses the canonical lease, excludes live
  attempts, and never deletes canonical book messages. An unknown limbo receipt
  retains quota/evidence for reconciliation instead of guessing what to delete.
  Discord outages/permissions can delay physical cleanup past its target; the
  state remains visible and retryable, not silently declared deleted.

Discord chunk payloads are frozen per destination before the first publication.
Recovery cannot re-split a longer late-arrival heading underneath existing chunk
receipts. Late status is communicated through the independent gap/recovery notice
and entry state instead of rewriting confirmed chunks. The webhook ledger uses
the same flow-2 single-attempt, abort-signal and persisted-cooldown policy as the
other Discord transports; legacy callers retain their existing retry behavior.
- After seven days, confirmed queue records compact duplicated payload/configuration
  and cached proof copies, retaining entry, route affinity, Ref, receipts and failure
  history. Canonical book/proof history is untouched.

### Operator disposition

1. Inspect the held queue ID and persisted Ref/receipts. Stop that sender's old
   worker before handling an uncertain send; do not reset all processing rows.
2. If the message exists on Discord, reconcile the corresponding stage with its
   actual receipt, retaining its Ref and attachments; then allow archive-only
   retry. Do not resend it to “see whether it works.”
3. If non-delivery is established, clear only the uncompleted stage, record the
   evidence/reason, and explicitly requeue that item. Preserve routing and Ref.
4. For terminal media failure, repair the source and explicitly retry, or record
   an operator-approved skip with a reason. Never quietly delete the row.
    Forward progress no longer requires a skip: the durable gap releases successors.
    An approved skip closes only that original; it does not fabricate
   an archive/media delivery or rewrite posted Discord/ledger history.

Unconfirmed originals require reconciliation rather than blind replay.
The administrator recovery UI remains a separate follow-up.

### Safe operator command

Use `npm run ops:queue -- --help` instead of ad-hoc SQL. This command uses the
app's database resolver; the configured database is **shared and live even from
development**. It does not start a worker, migrate tables, publish messages, or
delete attachments. List/inspect output excludes bodies, raw sender identities,
tokens, signed attachment URLs, and private Discord thread IDs.

```sh
npm run ops:queue -- list --state held --tenant tenant_123 --older-than 30m --limit 50
npm run ops:queue -- list --book tenant_123:book-reference --sender exact-sender
npm run ops:queue -- inspect 123
npm run ops:queue -- requeue 123 --actor operator --reason "Source repaired; non-delivery established"
npm run ops:queue -- skip 123 --actor operator --reason "Unrecoverable media; skip approved"
```

Examples are **dry runs**: add `--apply` only after inspecting the preview.
`--actor` and `--reason` are required for all changes, including previews; put
only non-secret operational notes in them. The audit records action, actor,
time, reason, prior status and cleared uncertain-attempt evidence in the existing
packet. The actor is an operator-supplied label, not a verified login identity;
access is controlled by possession of the database credentials. No queue row or
acceptance index is deleted.

Mutations lock the existing coordinator's claim gate and the target row. They
refuse processing rows (even expired ones until normal worker recovery) and live
cleanup leases. Completed/compacted packets are immutable. A skip records a
terminal `failed` / `skipped` gap, **not** a successful media delivery; its
independent notice identifies the operator skip. It does not block successors.

Requeue preserves frozen routes, acceptance time, Ref, successful stage receipts,
retry counts and original recovery deadline. It grants **one foreground attempt**
through the normal worker even beyond the automatic retry/deadline ceiling.
The claim consumes this permission; failure or an expired lease returns the
packet to operator review, not an unlimited new retry cycle. Claim order,
book-local concurrency, provider cooldowns and fencing still apply. Applying
requeue authorizes the running production worker to deliver immediately.
Unknown customer sends and all legacy replays require the additional
`--confirm-replay-risk` flag, which can produce duplicates. Prefer reconciling
actual provider receipts rather than accepting that risk.

For uncertain **temporary limbo staging** (never canonical book media), either
`unconfirmed` or still `reserved` with an uncertain `started` upload receipt:

```sh
npm run ops:queue -- staging-confirm 123 --message-id DISCORD_MESSAGE_ID --attachment-id DISCORD_ATTACHMENT_ID --actor operator --reason "Identified retained limbo upload"
npm run ops:queue -- staging-release 123 --confirm-media-loss --actor operator --reason "Unknown upload abandoned; loss accepted"
```

Again, add `--apply` to commit. Confirmation initializes only the existing Thoth
reader, uses the configured secret limbo thread and existing tenant marker /
size / SHA-256 checks to read back the actual bytes, then records the known
receipt. It does not repost or extend retention. Verification runs outside
database locks; changed packet evidence aborts the commit. Confirmation makes
normal expiry cleanup possible; it does not itself requeue the packet.
The real failure path keeps an uncertain upload `reserved` until cleanup; it
can be confirmed during its original retention window without waiting for that
sweep. Expired references cannot be confirmed or have their retention extended;
inspect/release remains available after expiry.

Release returns logical quota only. It preserves references/evidence, marks the
temporary reference `released`, and **does not delete an unidentified Discord
message** or claim the original bytes are recoverable. An unknown remote upload
may remain orphaned. Uncertain temporary uploads must be confirmed/released
separately before requeue; the customer replay override cannot repeat them.
Commands affect one packet only; there is no bulk replay option.

Verify changes with `node scripts/test-inpipe-isolated.js --suite=operations`
or the full isolated inpipe suite. Never run SQL fixtures on the shared database.

Pending-book media is held rather than consumed as an activation-only message.
Uncertain activation side effects also require reconciliation. Retries consult
persisted book snapshots before mutable lookups. Missing media, missing books,
missing destinations and missing Discord receipts do not count as delivery.

Discord subscribers keep image previews from the ledger CDN, while videos are
uploaded as attachments so Discord can render its native inline player. The live
WhatsApp path reuses the already-downloaded video bytes; queued outbox delivery
can fetch the Discord CDN copy. Destinations that need bytes share one bounded
fetch per attempt; a failed fetch does not become text-only success.

## Rollout and verification

Existing additive migrations supply the metadata/indexes; this version needs no
new schema DDL. **Drain/stop every incompatible ingestion worker before enabling the
new processor.** A rolling mix with old, unfenced media-first workers cannot
provide the new ordering guarantee. Drain or explicitly reconcile existing
legacy outbox jobs for the same Discord destinations too; late legacy jobs must
not interleave with newly ordered sends. Existing legacy `processing` rows have unknown
publication outcomes and are held for review, not automatically replayed.

The compatibility outbox worker no longer executes jobs, falls back to direct
sends, or prunes delivery evidence. It marks pending legacy rows as failed with
an explicit `HELD` reason, in batches of 50. Even zero-attempt rows may already
have been sent by the removed immediate path. Preserve those records and reconcile
them before admitting replacements to the shared queue. This is not proof that an
old send failed. Successful and previously failed history is not rewritten.

Do not enable the development processor to test this change. Prefer
`npm run test:inpipe:isolated -- --benchmark`: it owns disposable local PostgreSQL,
overrides ambient DB configuration, disables external IPFS pinning, and uses
signed local HTTP intake plus fake media/transports/storage. It exercises 20
senders × 30 entries, source expiry/restart recovery, controlled 20-second
deadlines, receipt-write failure, unknown sends, quotas and cleanup. The benchmark
compares the pre-change committed coordinator under the same workload.

The older `npm run test:inpipe:db` uses isolated schemas in the configured database
and historical legacy-policy fixtures; never point it at production.
It verifies real claim SQL and active-book handlers, slow video, competing workers,
archive order, duplicate acceptance, rate limits, receipt recovery, ambiguous
sends, terminal failures, fencing and the shared concurrency cap. No paid
Twilio/Discord live messaging test has been performed. Shared-delivery tests also
exercise LINE preparation, agent/webhook delivery, outbox admission versus
competing claims, slow-video fan-out, same-text distinct events and legacy holds.

Before publishing: confirm limbo permissions, provider retry settings and actual
POST reachability; stop incompatible workers; review held originals separately.
A read-only HEAD request on 2026-12-01 reached `nyanbook.io` through Cloudflare:
`404`, `server: cloudflare`, `cf-cache-status: DYNAMIC`. Proxying is confirmed for
that path; POST challenge/rate rules are not. The connected Twilio configuration
read returned 401, so retry settings remain **unverified**, not absent. No connector
credentials, Cloudflare rules or customer packets were changed.

No unit test or short load run establishes a 99.99% delivery SLA.
