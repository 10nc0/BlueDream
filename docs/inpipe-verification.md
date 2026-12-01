# Flood-safe ingestion verification

Verified on 2026-12-01. No customer replay, skip, outbound WhatsApp/LINE message,
new storage service, or publish was performed.

## Repeatable checks

```sh
npm run test:inpipe:isolated -- --benchmark
node --test tests/test-thoth-bot.js
```

The isolated runner owns a disposable local PostgreSQL server and overrides
database settings for its children. It never selects the caller's database URL.
Transport/media storage are fakes; the acceptance tests make actual signed HTTP
requests, and claims/receipts/admission transactions use actual PostgreSQL.

- 40 focused unit checks passed; the four existing Thoth lifecycle checks passed.
- Legacy coordinator/LINE/outbox checks passed.
- Eight flood/recovery scenario groups passed, including:
  - entry 3 fails while entries 4–7 and another book continue;
  - original index/reference retained and bytes recovered after worker restart
    and source-URL expiry;
  - a controlled 20-second video-send timeout releases successors, preserves
    overflow bytes, and never blindly repeats the uncertain book publication;
  - LINE follow-ups retain accepted book affinity;
  - tenant denial, byte tampering, quota races, expiry and active-use-safe cleanup;
  - an unavailable gap notice does not become a new blocker;
  - healthy mirrors/archive progress despite an unknown or rate-limited destination;
  - lost receipt writes are quarantined; escalation uses original acceptance.
- Cleanup checks prove canonical book attachments are not deleted as temporary
  files, and an unknown limbo upload is not guessed/deleted.
- Canonical attachment recovery uses a fresh Thoth message/attachment lookup,
  not its old signed URL. Hermes multipart upload and deletion remain write-only.
- A webhook-ledger 429 requiring 25 seconds does not schedule a hidden retry past
  its 20-second attempt. Persisted cooldown and cancellation are verified.
- Multi-chunk recovery preserves the exact original chunks after chunk 0 succeeds
  and chunk 1 is rejected; a longer late-arrival label cannot repeat/drop text.
- App restart succeeded; `/health` returned HTTP 200, `healthy`, database
  `connected`; both bots reached ready. Development queue/outbox delivery stayed
  disabled. This does not prove production mirroring or actual video decoding.

## Signed HTTP acceptance

| Workload | Accepted | Rejected | p95 response | Maximum |
| --- | ---: | ---: | ---: | ---: |
| 1 sender × 14 | 14 | 0 | 150 ms | 150 ms |
| 20 senders × 30 | 600 | 0 | 2,104 ms | 2,148 ms |

The 600-request run used 188 database queries. This is durable admission, not
Discord delivery. Capacity/deadline/database-error cases also returned explicit
retryable failures rather than success before commit.

## Paired healthy-path drain benchmark

Same workload on both versions: 20 books, 20 senders × 30 entries, including 200
64-KiB video-shaped byte fixtures; real local HTTP sinks with 25-ms latency.
The baseline loads the pre-change coordinator from Git HEAD during the run.
These fixtures test byte transport, not container decoding/Discord playback.

| Final paired run | Before | After |
| --- | ---: | ---: |
| Delivered / failed | 600 / 0 | 600 / 0 |
| Drain | 41.744 s | 37.083 s |
| Rate | 14.4/s | 16.2/s |
| p95 delivery wait | 40.141 s | 36.003 s |
| Oldest delivery wait | 41.820 s | 37.179 s |
| Peak tracked primary-media buffers | 0.125 MiB | 0.250 MiB |
| Peak process RSS | 138.3 MiB | 142.0 MiB |

The direct coordinator admission time in this benchmark was 87/118 ms; it is
not comparable with the separate concurrent HTTP response measurements above.
An earlier paired run was 17.632/17.359 seconds. Host contention makes the timing
variable: do not claim a reliable speed multiplier. The demonstrated improvement
is bounded failure isolation and recoverability. Neither maximum-size videos,
50×30 sustained floods, actual Discord limits nor a 99.99% SLA were established.

## Operational limits and rollout

- Four globally active workers, at most two resolved active entries per book;
  at most four process-local media operations, 25 MiB per file.
- Limbo overflow reservations: 256 MiB per tenant / 1 GiB aggregate. A canonical
  book copy does not consume this temporary-storage quota.
- Foreground attempt: 20 seconds. Recovery retention gets a separate bounded
  attempt only after the durable gap and replacement lease are committed.
- Up to eight automatic attempts; bounded exponential backoff and provider
  cooldowns; escalation at original acceptance +30 minutes, never a fresh window.
- Temporary limbo retention: 24 hours, or earlier after all required work is
  confirmed. Thirty-minute escalation never deletes it. Failed/unknown cleanup
  remains visible; unknown receipts retain quota/evidence for reconciliation.
- Entry indices are book-scoped monotonic ingress IDs, not dense book counters.
  Dense numbering would require waiting for unresolved cross-book routing.
- Drain incompatible old workers before rollout. Never reset unknown sends.
- Cloudflare proxying was observed on the webhook path; HEAD 404 on a POST-only
  route does not prove failed POST reachability. Challenges/rate rules remain
  unverified and were not changed.
- The managed Twilio connection rejected its read-only configuration request
  with 401; this is not proof the separate application credential is invalid.
  Confirm provider retry configuration and limbo's service-only visibility before
  publishing. Bot readiness alone is not permission or media-delivery proof.
- Administrator recovery and the separately approved live WhatsApp burst remain
  separate work; this verification did not exercise or replace them.
