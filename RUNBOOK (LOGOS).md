# Nyanbook Operations Runbook

Pairs with the README (pathos — *what to configure*) and LINEAGE (ethos — *why it exists*). This document is logos: *how it works, and what to do when it doesn't*.

**Before**: User → App → Structured DB → UI

**Now**: User → Messaging platform → Webhook → Ledger → Query layer

It's a protocol shift, not an app.

---

## Post-Deploy Checklist

Run after every fresh deployment or major environment change.

- [ ] `SESSION_SECRET` set, NOT the `.env.example` placeholder
- [ ] `FRACTAL_SALT` set (64-char hex), NOT placeholder, NOT empty
- [ ] All 4 bot tokens set (`HERMES_TOKEN`, `THOTH_TOKEN`, `IDRIS_AI_LOG_TOKEN`, `HORUS_AI_LOG_TOKEN`)
- [ ] `NYANBOOK_WEBHOOK_URL` → correct Discord ledger webhook
- [ ] `DATABASE_URL` → reachable PostgreSQL instance
- [ ] Server starts without `❌ FATAL` log lines
- [ ] Send a test message (WhatsApp/LINE/Telegram) → appears in Dashboard + Discord thread
- [ ] AI Playground → basic query → no "AI Unavailable" error
- [ ] If IPFS enabled: verify `ipfs_cid` is non-NULL in `core.message_ledger`

---

## Optional Features

### Pull-only public research

The playground's public reader is documented in [Public reader operating
boundary](docs/public-reader.md). It uses an IP-pinned anonymous HTTP transport,
then optional **offline static** Playwright Chromium rendering. It does not
support live page scripts, logins, forms, arbitrary clicks, accounts, downloads,
CAPTCHA bypass or writes. No approval can grant write authority. Page content is
untrusted evidence, not instructions; retrieval alone is not verification.

Runtime dependencies: `playwright`, `cheerio`, `ipaddr.js`. Install the matching
Playwright Chromium build and required OS libraries in the target environment;
run `node scripts/check-public-reader.js` there before rollout. Do not disable the
Chromium sandbox to make a failing check pass. Missing or unusable Chromium
returns `browser_unavailable`; useful direct text can still be returned with that
limitation. There is no remote rendering fallback. Do not assume development
browser binaries or caches will be present in an autoscale image.

Budget per request: 3 documents, 2 following hops per starting source, 45 seconds
from the first read, 2 scroll passes per document, 2 MiB per transfer, 30,000
extracted characters. Shared per-process concurrency defaults to 1; optional
`PUBLIC_READER_CONCURRENCY` is clamped to 1–2 (autoscale replicas each have their
own cap). Busy readers fail immediately; there is no pending job queue. Existing
public playground rate limits also cover non-streaming reading. Stop or
disconnect cancels transfers and closes rendering resources. Browser results
are request-local, never stored in the shared URL/post-hint caches.

Plan at least 512 MiB extra headroom per rendering slot and measure CPU, startup
time and peak memory in the target runtime. Static retrieval has no remote
automation fee; normal search-provider costs remain. Website operators can log
every request. GET is not a universal guarantee of no server-side changes:
action-like and uncertain routes are denied, but arbitrary third-party server
semantics cannot be proven. Unknown reading routes and query-bearing links are
intentionally unsupported, including some legitimate sources.

Verification: `node --test tests/test-public-reader.js`, followed by
`npm run test:unit`. The deterministic suite uses inert local fixtures and
intercepted sockets, never a private-network exception in production policy.
Publication requires a separate operator decision; this task does not publish.

| Feature | Secret / Config | Cost |
|---------|----------------|------|
| Web search in Playground | `PLAYGROUND_BRAVE_API` — [brave.com/search/api](https://brave.com/search/api) | Free (2k queries/mo) |
| Email outpipe | `RESEND_API_KEY` — [resend.com](https://resend.com) | Free tier |
| IPFS pinning | `PINATA_JWT` — [pinata.cloud](https://pinata.cloud) | Free tier |
| Semantic search (cascade tier 3) | `EXA_API_KEY` — [exa.ai](https://exa.ai) | Free (1k/mo) |
| Firecrawl source enrichment | `FIRECRAWL_API_KEY` — [firecrawl.dev](https://firecrawl.dev) | Free (500/mo) |
| LLM failover (Groq → OpenRouter) | `OPENROUTER_API_KEY` — [openrouter.ai](https://openrouter.ai) | Free account |
| Ollama offline LLM (sovereign tier) | `OLLAMA_BASE_URL` — [ollama.ai](https://ollama.ai) | Self-hosted |
| Per-book webhooks | Dashboard → Edit Book → Outpipes | — |
| HTTP Token | Dashboard → Edit Book → HTTP Token | — |

**Wormhole ingestion (dokodemo door):** Any URL arriving via an inpipe channel — a Dropbox share, Google Drive doc, Notion page, or any web link — is stored as-is in the ledger. The link is the door: agents and LLMs walk through it on demand when answering a query. No pre-fetching at ingest — content is resolved lazily, only when needed. This keeps the pipe clean and the ledger lean. (Firecrawl is a separate concern: enriching AI audit sources in the playground — orthogonal to inpipe storage.)

**When infrastructure approaches a paid tier, fork rather than upgrade.**

A Nyanbook node is stateless by design — the durable record lives in IPFS and Discord, not the database. When Supabase storage approaches its free limit (~500K messages), the lowest-cost path is:

1. Fork a new BlueDream instance (new Replit, fresh Supabase free DB)
2. Keep the old node running at minimal cost (Autoscale scales to zero when idle)
3. Update DNS / webhook URLs to point to the new node
4. Reference the old node's URL in the new node's config as a peer archive

The old node becomes a read-only archive. Provenance is unbroken — IPFS CIDs and Discord threads are permanent and independent of any node lifecycle. The only continuity gap is cross-boundary AI audit queries, which would need to query both nodes separately. That is an acceptable trade-off given the cost savings (per month subscription paid for just storage).

_The fractal self-references. The ledger outlives the node._

### Ollama Offline Mode

Ollama is the third tier in the LLM fallback chain: **Groq → OpenRouter → Ollama**. Each tier is only attempted when the previous fails with a retriable error (server error, rate-limit exhaustion, or network failure). 4xx client errors are not forwarded — they indicate a request problem that will fail on every provider.

**Setup:**

```bash
# 1. Install Ollama on any machine reachable from this node
#    https://ollama.ai/download

# 2. Pull a model (llama3.2 is the default)
ollama pull llama3.2

# 3. Set env vars on this node
OLLAMA_BASE_URL=http://192.168.1.10:11434   # or http://localhost:11434 for local
OLLAMA_MODEL=llama3.2                        # optional — defaults to llama3.2

# 4. Restart the node
```

**Fully offline / sovereign mode** — if no Groq or OpenRouter keys are set, Ollama becomes the sole provider automatically. No code changes needed:

```bash
# Unset cloud providers (or simply never set them)
# PLAYGROUND_AI_KEY=       (not set)
# OPENROUTER_API_KEY=      (not set)
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3.2
```

**Supported env vars:**

| Var | Required | Default | Description |
|-----|----------|---------|-------------|
| `OLLAMA_BASE_URL` | Yes (to enable) | — | Base URL of your Ollama instance |
| `OLLAMA_MODEL` | No | `llama3.2` | Model tag to use (any model you've `ollama pull`'d) |
| `OLLAMA_API_KEY` | No | — | Bearer token for Ollama instances behind authentication middleware |

**Model mapping** — when Groq selects a specific model, Ollama approximates it:

| Groq model | Ollama equivalent |
|------------|------------------|
| `openai/gpt-oss-120b` | `llama3.3` (best available local approximation) |
| `openai/gpt-oss-20b` | `llama3.2` |
| `groq/compound` | `llama3.3` (compound routes internally; use heaviest local model) |
| `llama-3.3-70b-versatile` | `llama3.3` |
| `llama-3.1-70b-versatile` | `llama3.1` |
| `llama3-70b-8192` | `llama3` |
| `llama3-8b-8192` | `llama3:8b` |
| `mixtral-8x7b-32768` | `mixtral` |
| `gemma2-9b-it` | `gemma2:9b` |

Any model not in this table falls back to `OLLAMA_MODEL` (or `llama3.2`). You can override everything with `OLLAMA_MODEL`.

---

### LLM Version History

Groq's model lineup has changed without notice twice. This table is the authoritative changelog so operators — especially anyone running local Ollama — know what was preferred at each point and why it changed.

| Period | Role | Groq model | Ollama equivalent | Notes |
|--------|------|------------|-------------------|-------|
| 2026-08-19 → present | Drafter (S2/S4/audit) | `openai/gpt-oss-120b` | `llama3.3` | Groq retired entire Llama lineup; gpt-oss-120b is heaviest available text model on new lineup |
| 2026-08-19 → present | Fast path (grammar bridge, memory summariser, stock ticker) | `openai/gpt-oss-20b` | `llama3.2` | Replaced llama-3.1-8b-instant |
| 2026-08-19 → present | Vision / compound | `groq/compound` | `llama3.3` | llama-4-scout retired same day; compound is Groq's routing model — best available fallback |
| 2026-01-10 → 2026-08-19 | Drafter (S2/S4/audit) | `llama-3.3-70b-versatile` | `llama3.3` | Primary workhorse; retired when Groq removed Llama lineup |
| 2026-01-10 → 2026-08-19 | Fast path | `llama-3.1-8b-instant` | `llama3.2` | Sub-second latency; used for grammar bridge, memory summariser, stock ticker extraction |
| 2026-01-10 → 2026-08-19 | Vision | `meta-llama/llama-4-scout-17b-16e-instruct` | *(no Ollama equivalent — Groq Vision only)* | PDF/image analysis, attachment cascade; retired 2026-08-19 |
| (legacy, pre-2026) | Drafter | `llama-3.1-70b-versatile` | `llama3.1` | Predates this codebase; kept in fallback maps for BYOK callers |
| (legacy, pre-2026) | Various | `llama3-70b-8192`, `mixtral-8x7b-32768`, `gemma2-9b-it` | see mapping table above | Kept in fallback maps for backward compat |

**Audio model** (`whisper-large-v3-turbo`) has been stable across all periods — Groq did not retire it.

**Why this table exists:** Groq does not provide migration notices. The 2026-08-19 retirement was discovered only when every playground request returned `404 model not found`. If you are running Ollama as a local replica of a past production config, pull the Ollama equivalent listed in the row for your target period and set `OLLAMA_MODEL` accordingly. The fallback maps in `utils/groq-client.js` keep all legacy Groq model IDs as valid keys so BYOK callers passing old strings still route correctly.

**Sovereignty guarantee:** Ollama runs entirely on infrastructure you control. No data leaves your network. The API shape is OpenAI-compatible — the same request format Groq and OpenRouter use. If Ollama is your only provider, the node is fully air-gapped from cloud AI dependencies.

**Vision and audio:** Ollama does not participate in the vision pipeline (Groq Vision path) or audio transcription (Whisper). Those paths are Groq-only and degrade gracefully when Groq is unavailable.

**Log signals:**
- `⚡ LLM: no cloud keys → Ollama (offline mode)` → operating in sovereign mode; no Groq/OpenRouter keys configured
- `🦙 LLM fallback: Ollama (sovereign tier)` → cloud providers failed; Ollama taking over
- `✅ Ollama fallback succeeded` → Ollama responded successfully
- `❌ Ollama fallback failed` → Ollama also failed; check `OLLAMA_BASE_URL` reachability and model availability

---

### HTTP Token — Anatta Node Mesh

Lets external agents, peer nodes, or any HTTP client read a single book's messages via bearer token. Auth is **per-tenant per-book** — a token for Book A cannot read Book B, even within the same tenant.

Read source is **PostgreSQL** (`anatta_messages` table, tenant schema). No Discord bot required for reads.

**Setup:** Dashboard → Edit Book → HTTP Token → Generate Token. Copy immediately; only the SHA-256 hash is stored.

**One token, both directions.** The same Bearer token covers read and write for the same book. Token is resolved via `core.book_registry.agent_token_hash` — single source of truth, O(1) lookup, no per-tenant silo scan.

**Endpoints:**

```
POST /api/webhook/:fractalId
Authorization: Bearer <agent_token>
Content-Type: application/json
```

```
GET /api/webhook/:fractalId/messages
Authorization: Bearer <agent_token>
```

Both endpoints validate the token against `core.book_registry`. A token issued for Book A returns 403 (not 401) if presented to Book B — the distinction signals "valid credential, wrong door" vs "unknown credential".

| Param | Type | Description |
|-------|------|-------------|
| `after` | ISO 8601 | Cursor — messages recorded after this timestamp |
| `before` | ISO 8601 | Cursor — messages recorded before this timestamp (mutually exclusive with `after`) |
| `limit` | int | 1–100 (default 50) |

Discord snowflake cursors (17–20 digit integers) return 400 with a migration message.

**Response shape:**

```json
{
  "book": "book-name",
  "_meta": {
    "source": "postgresql",
    "media_note": "media_ipfs_cid is verifiable against content_hash in core.message_ledger. media_ipfs_gateway_url is a convenience URL for direct access. media_url is a Discord CDN URL and may expire."
  },
  "messages": [
    {
      "id": 1,
      "message_fractal_id": "msg_...",
      "sender": "phone-or-name",
      "text": "...",
      "timestamp": "2026-01-01T00:00:00.000Z",
      "has_media": false,
      "media_ipfs_cid": "Qm...",
      "media_ipfs_gateway_url": "https://gateway.pinata.cloud/ipfs/Qm...",
      "media_url": "https://cdn.discordapp.com/..."
    }
  ],
  "total": 1,
  "hasMore": false,
  "cursor": { "newest": "2026-01-01T00:00:00.000Z", "oldest": "2026-01-01T00:00:00.000Z" }
}
```

**Trust levels:** `media_ipfs_cid` is sovereign — verify against `content_hash` in `core.message_ledger`. `media_url` is ephemeral — Discord CDN, may expire. `media_ipfs_gateway_url` is a convenience link, trust level follows `media_ipfs_cid`.

Rate limit: 60 req/min per IP.

**Token lifecycle:**

| Action | Method | Route |
|--------|--------|-------|
| Check | GET | `/api/books/:fractalId/agent-token` |
| Generate / rotate | POST | `/api/books/:fractalId/agent-token` |
| Revoke | DELETE | `/api/books/:fractalId/agent-token` |

> Route paths retain `/agent-token` for backward compatibility with existing integrations.

Rotate replaces the hash in-place — old token dies instantly. Revoke sets hash to NULL; read endpoint returns 403 until a new token is generated. Token: 32 random bytes (base64url), UNIQUE index per tenant schema, timing-safe comparison.

---

## Secret Rotation

All secrets follow the same pattern: generate → set in environment → restart. Specifics below.

### SESSION_SECRET

Signs Express session cookies. Rotation invalidates all browser sessions (users must re-login). JWT auth is unaffected.

```bash
openssl rand -hex 32
```

Startup refuses to start (production) or warns (dev) if set to the `.env.example` placeholder.

### FRACTAL_SALT

Generates HMAC-SHA256 sender proofs in capsules and fractal IDs. Rotation breaks cross-capsule sender identity comparison — historical records stay intact, but you can't prove "same sender" across the salt boundary. Document the rotation date for disclosure audits.

```bash
openssl rand -hex 32
```

Same placeholder detection as `SESSION_SECRET`.

### Discord Bot Tokens

[Discord Developer Portal](https://discord.com/developers/applications) → Bot → Reset Token → update env var → restart.

Tokens are isolated per bot. Compromise of one doesn't affect the others:

| Bot | Env Var | Impact if revoked |
|-----|---------|-------------------|
| Hermes | `HERMES_TOKEN` | New threads stop; books enter heal queue |
| Thoth | `THOTH_TOKEN` | Message mirroring stops |
| Idris | `IDRIS_AI_LOG_TOKEN` | AI audit writes go silent (AI still works) |
| Horus | `HORUS_AI_LOG_TOKEN` | Audit read/history disabled |

### NYAN_OUTBOUND_API / NYAN_OUTBOUND_API_DEV

Internal API tokens for Nyan API v1. Generate: `openssl rand -hex 20`. External callers get 401 until updated.

### Twilio / LINE / Telegram

Rotate in their respective developer portals and update env vars. Stateless per-request validators — no in-app state.

---

## Background Systems

The README mentions a "queue processor." It maps to three separate systems — not a traditional job queue.

### Phi Breathe (`lib/phi-breathe.js`)

PhiBreathe serves two roles — both are load-bearing.

#### Role 1 — Background scheduler

Alternates Inhale (base × 1.618) and Exhale (base) cycles at ~4–6s ticks. Subscriber tasks run on independent timers with circuit breakers.

**Leader election:** `pg_try_advisory_lock(1314212174)` — only one instance fires tasks in multi-instance deployments.

| Task | Cycle | Purpose |
|------|-------|---------|
| Memory cleanup | 15 min | Purge expired sessions |
| Media purge | 24 hr | Delete `media_buffer` rows older than 3 days |
| Dormancy cleanup | 24 hr | Revoke inactive contributors (60+ days) |
| Share invite cleanup | 24 hr | Expire unregistered invites (7+ days) |
| Pending book expiry | 24 hr | Expire books never activated within 72 hours |

**Circuit breaker:** 3 consecutive failures → auto-unsubscribe → 5-min cooldown → one re-registration attempt. Watch for `⚡ Circuit breaker` in logs.

#### Role 2 — Node-time anchor for packet integrity

`phiBreatheCount` is a monotonically increasing integer backed by an atomic DB upsert (`core.system_counters`, key `phi_breathe_count`). It is stamped onto every packet the node processes:

| Stamp location | Column | Written by |
|---|---|---|
| `{tenant}.anatta_messages` | `phi_breathe_stamp` | `lib/packet-queue.js` |
| `{tenant}.drops` | `phi_breathe_stamp` | `lib/drop-writer.js` (migration 006) |
| `core.message_ledger` | `phi_breathe_stamp` | `lib/packet-queue.js` |
| Message fractal ID | `_b{N}_` segment | `utils/fractal-id.js` `generateMsg()` |

**What this enables:** cross-checking the `_b{N}_` value in a message's fractal ID against the `core.system_counters` counter log lets an auditor verify the plausible arrival-time window without trusting wall-clock timestamps. A replayed or backdated packet carries an `N` that falls outside the counter range for the claimed arrival time.

**Leader election is critical here:** a split-brain (two instances both incrementing) would produce gaps or collisions in the counter sequence, invalidating the arrival-time contract. The advisory lock prevents this.

**Dev mode:** the counter is ephemeral in dev (`_devPhiBreathe()` — no DB write). The queue processor is also disabled in dev, so no packets are stamped. Dev packet IDs must not carry a phi stamp that could be confused with a prod arrival-time reference.

### Heal Queue (`lib/heal-queue.js`)

Retries books whose Discord thread creation failed. Runs every 20s, processes up to 20 books per cycle (`FOR UPDATE SKIP LOCKED`).

**Backoff:** `min(2^attempts × 5, 1440)` minutes. Caps at 24hr after attempt 7. Terminal after 10 attempts → `heal_status = 'failed'`.

| Status | Meaning |
|--------|---------|
| `null` | New, not evaluated |
| `healthy` | Thread verified |
| `pending` | Queued for retry |
| `healing` | Lease active |
| `failed` | Exhausted retries — manual intervention needed |

**Re-queue a failed book:**
```sql
UPDATE core.book_registry
SET heal_status = 'pending', heal_attempts = 0,
    next_heal_at = NOW(), heal_error = NULL
WHERE fractal_id = '<fractal-id>';
```

**Log signals:**
- `💀 Heal queue: MAX_HEAL_ATTEMPTS exhausted` → permanent failure; check if Discord channel still exists
- `⏳ Heal attempt failed, will retry` → normal; verify bot tokens if persistent

### Message Queue (`lib/packet-queue.js` → `core.message_queue`)

Durable accepted packets use the shared delivery coordinator. WhatsApp/LINE
webhooks ACK only after acceptance commits. Delivery remains independently paced;
an ACK does not assert that Discord has already received the attachment.

| Property | Value |
|---|---|
| Table | `core.message_queue` |
| Order | Accepted queue ID, frozen book affinity; failed media opens explicit gaps |
| Dequeue | Fenced leases and `FOR UPDATE SKIP LOCKED`; four globally active claims |
| Retry | Modern packets: up to eight attempts within the original 30-minute recovery window |
| Gap | 500ms normal / 200ms burst (queue depth > 5) |
| Consumers | Shared coordinator for inpipe, agent/webhook and accepted outbox work |

**Recovery:** Use the dry-run-first `npm run ops:queue -- --help` command and
the guarded procedure in [Ingestion ordering and recovery](docs/inpipe-ordering.md).
Never bulk-reset failed/processing rows or clear receipts/counters: an unknown
send can already exist on Discord. An operator-approved replay may duplicate it.

**Reliability properties:**
- Graceful shutdown stops new claims and waits for active work; an interrupted send with unknown outcome remains held for reconciliation, not blindly repeated.
- Claim leases, per-destination receipts and provider-identity deduplication coordinate competing instances. They do not claim exactly-once delivery across a remote send and receipt-write failure.
- Held originals retain their indices and evidence. Successors can progress independently; expired temporary media does not delete the packet index.
- Proof before alarm: an uncertain send is read back through Thoth (threadless mirror webhooks are resolved to their channel first). Found → done; proven absent → one resend with the original entry number and reference; unreadable → held for the ledger, or simply "sent" for a mirror.
- Once the ledger copy is confirmed the entry is delivered; mirrors are tracked per mirror and never hold or relabel the entry. The temporary Limbo copy is then deleted.
- Delivery-status notices go only to the book's ledger thread, never to mirrors or subscribers, and only for entries still unresolved after the 30-minute window: one grouped summary per book. Temporary delays and recoveries are silent; per-entry notices queued by older builds complete without sending.
- Visible labels are book-local: "Entry #N" counts each book's own entries (`core.book_entry_counters`, keyed `tenant:book`), assigned at the entry's first delivery claim so numbers follow arrival order. (`core.tenant_entry_counters` from migration 017 is unused.) Internal references are never printed to mirrors; the ledger embed keeps them for forensics. Rows numbered before this change keep their original label.
- `npm run ops:queue -- legacy-report` is a read-only found/absent/unknown read-back of held rows; it changes nothing.

**Log signals:**
- `⚙️ Queue processor started` → normal startup
- `Inpipe delivery outcome=...` and `Inpipe backlog ...` → shared queue progress or held outcomes; inspect before authorizing recovery

### Startup and Discord readiness

All four bots share one lazy client lifecycle while retaining separate tokens,
permissions and read/write responsibilities. Login resolution alone is not
readiness. Timeout/rejection/shutdown destroys the exact attempted client and
detaches its ready callback; late callbacks cannot dereference a cleared client
or change a replacement's status. `npm run test:startup` includes all four bots'
offline lifecycle regressions.

Database startup probes the primary URL and optional PG-variable fallback,
then retries only transient failures once if its nine-second total handshake
budget still permits. Retries use jitter and dispose failed pools. Authentication,
TLS and invalid-DNS failures are not retried. No packet worker starts without a
verified database. Sanitized categories such as `TIMEOUT`, `POOL_UNAVAILABLE`,
`CONNECTION_CLOSED`, `AUTH_FAILED` or `TLS_FAILED` replace unhelpful generic
errors; raw provider messages and credentials are not printed.

Bounded retries mitigate transient failures; they do not fix a sustained database
outage, bad configuration, or exhausted provider capacity. Verify those from
provider telemetry rather than assuming a backlog caused them.

---

## Incident Response

### Discord Rate Limiting

**Symptom:** Messages stored in PostgreSQL but no Discord threads appear. Heal queue entries accumulate.

**Recovery:** Check logs for `429` / `DiscordAPIError`. Transient limits resolve via heal queue backoff. Persistent limits → check message volume against server tier.

### Discord Server or Channel Deleted

- Capsule hashes and fractal IDs in PostgreSQL remain valid forever (sovereignty layer)
- Discord CDN attachment URLs return 404 — content lost unless IPFS was active
- New messages fail → heal queue accumulates → books eventually marked `failed`

**Recovery:** Create new Discord server/channel → update `NYANBOOK_WEBHOOK_URL` + bot permissions → re-queue failed books (SQL above).

### Bot Token Revoked Mid-Operation

Bots maintain persistent WebSocket connections. Revocation mid-operation disconnects only the affected bot; others keep running.

- Hermes/Thoth revoked → messages stop reaching Discord; books enter heal queue
- Idris revoked → AI audit writes go silent (AI still responds to users)
- Horus revoked → audit read/history disabled

**Recovery:** Rotate the token (see Secret Rotation → Discord Bot Tokens).

### Pinata JWT Expiry

No data loss — messages still go to PostgreSQL + Discord. New `ipfs_cid` values will be NULL. Startup log shows `⚠️ PINATA_JWT not set`.

**Recovery:** [pinata.cloud](https://pinata.cloud) → API Keys → new key → update `PINATA_JWT` → restart. Historical NULL CIDs are not retroactively pinned.

CIDs are content-addressed and provider-agnostic. Any CID pinned via Pinata can be re-pinned elsewhere using just the CID. The CID is the sovereignty anchor — not Pinata.

### Antifragile Storage — Why the Risk Is at the Pipe, Not the Silo

The instinct to fixate on IPFS vs Discord vs any single silo misses where the actual vulnerability sits.

**The pipe is the risk.** `routes/pipe.js` is the single ingest path where a message transitions from the source channel into the ledger. This is where packet integrity, breath-stamp sequence, sender fidelity, and idempotency must hold. Once a message clears the pipe and lands in the ledger, storage is just fan-out — a rail delivery problem, not an integrity problem.

**Storage is antifragile by outpipe fan-out.** Every outpipe a user adds is an independent failure domain with zero code change:

```
pipe.js (integrity boundary)
  └── ledger row (PostgreSQL)
  └── outpipe → Discord thread A       (geo-redundant, CDN-backed, no pin expiry)
  └── outpipe → Discord thread B       (cold backup server)
  └── outpipe → custom webhook N
  └── outpipe → custom webhook N+1
  └── monthly ZIP/email export         (air-gap, human-readable, no service dependency)
  └── outpipe → IPFS/Pinata            (additive when enterprise requires it)
```

The system gets more resilient as usage grows — each new outpipe is another copy. That is the antifragile property: adding users and books increases redundancy as a side effect of normal operation, not as a separate backup operation.

**Why Discord is sufficient as a base.** Discord runs Midjourney's entire creative corpus at scale — geo-redundant, CDN-backed, indefinite retention per server, no per-message storage fee. A message threaded to 10 Discord channels across independent servers is genuinely more durable than a single IPFS pin whose continuity depends on a billing cycle.

**IPFS is additive, not foundational.** When an enterprise or regulated customer requires cryptographic provenance with a content-addressed receipt, IPFS is another outpipe webhook. It can be wired at any time without touching the pipe. Deferring it until that customer exists is correct prioritisation — not a gap.

**Operational implication:** when diagnosing a message loss incident, start at the pipe (idempotency key, breath stamp, queue depth, channel ack) — not at the storage silo. If the pipe is intact, the fan-out has N chances to succeed.

---

## Observability

No Grafana/Prometheus. The observability stack:

- **Discord threads** — every inbound message is a timestamped audit trail. Gaps are visible.
- **Server logs** — pino JSON. Background tasks, heal events, bot lifecycle all logged with context.
- **`core.book_registry`** — `heal_status`, `heal_attempts`, `heal_error`, `next_heal_at` are queryable.
- **Automated backups** — when `BACKUP_DISCORD_CHANNEL_ID` is set, a weekly `pg_dump` snapshot is posted to that Discord channel every Sunday at 04:00 UTC. Each message includes tenant count, ledger row count, dump size, and UTC timestamp. Last-backup metadata is also visible at `GET /api/admin/backup/status` (requires login).

**Diagnostic queries:**
```sql
SELECT fractal_id, book_name, heal_status, heal_attempts, heal_error, next_heal_at
FROM core.book_registry
WHERE heal_status IN ('pending', 'healing', 'failed')
ORDER BY heal_attempts DESC;

SELECT message_fractal_id, ipfs_cid, created_at
FROM core.message_ledger
ORDER BY created_at DESC LIMIT 20;
```

---

## Backup / Restore

Isolated schemas per tenant (`tenant_1`, `tenant_2`, ...) + shared `core` schema.

```bash
# Full
pg_dump "$DATABASE_URL" > nyanbook_backup_$(date +%Y%m%d).sql

# Core only
pg_dump "$DATABASE_URL" --schema=core > core_backup_$(date +%Y%m%d).sql

# Single tenant
pg_dump "$DATABASE_URL" --schema=tenant_1 > tenant_1_backup_$(date +%Y%m%d).sql

# Restore
psql "$DATABASE_URL" < nyanbook_backup_20260101.sql
```

On Supabase free tier: Dashboard → Database → Backups for point-in-time recovery (daily backups included).

### Automated Backup

When `BACKUP_DISCORD_CHANNEL_ID` is set, the system automatically runs `pg_dump` every **Sunday at 04:00 UTC** and posts the compressed result (gzip) as a file attachment to that Discord channel. The Hermes bot token (`HERMES_TOKEN`) is used to post the file.

Each backup message includes:

| Field | Description |
|-------|-------------|
| Timestamp (UTC) | When the backup was taken |
| Tenants | Number of tenant schemas in the database |
| Ledger rows | Total row count in `core.message_ledger` |
| Dump size | Compressed file size in MB |
| Filename | `nyanbook_backup_<ISO-timestamp>.sql.gz` |

**Checking backup status:**
```
GET /api/admin/backup/status
```
Returns `lastSuccess`, `lastSize`, `lastStatus`, `tenantCount`, `ledgerRowCount`, and `messageId` (Discord message ID of the last posted backup). Requires a valid login session.

**Restoring from a Discord backup:**
1. Download the `.sql.gz` attachment from the backup channel.
2. Decompress and restore:
   ```bash
   gunzip nyanbook_backup_<timestamp>.sql.gz
   psql "$DATABASE_URL" < nyanbook_backup_<timestamp>.sql
   ```

**To trigger a manual backup** (e.g. before a major migration), call `runBackup(pool, hermesToken)` from `lib/backup.js` directly in a one-off script, or temporarily set `BACKUP_DISCORD_CHANNEL_ID` and restart the server on a Sunday at 04:00 UTC.

If `BACKUP_DISCORD_CHANNEL_ID` is not set, the backup is silently skipped and a `WARN` is logged — the feature is strictly opt-in.

---

## Appendix: Search Architecture

The AI pipeline uses a three-layer search cascade via `lib/tools/search-cascade.js`, followed by optional Firecrawl enrichment:

| Layer | Role | Cost |
|-------|------|------|
| **DDG enrichment** | Grounds general queries against live web before LLM reasoning. Free, no key, ~200ms. | $0 |
| **Brave fallback** | Cascades to Brave if DDG returns nothing. Requires `PLAYGROUND_BRAVE_API`. | Free tier |
| **Exa semantic fallback** | Cascades to Exa if DDG + Brave both return nothing. Requires `EXA_API_KEY`. Neural search. | Free (1k/mo) |
| **Firecrawl enrichment** | After cascade: replaces raw HTML snippets with clean Firecrawl markdown in-place. Requires `FIRECRAWL_API_KEY`. | Free (500/mo) |
| **Temporal volatility** | Classifies freshness: HIGH (prices, scores), MEDIUM (politics), LOW (philosophy, history). | $0 |
| **Two-pass audit** | LLM self-checks its answer (S2→S3). Confidence scoring catches hallucination. | In LLM calls |

**For forkers:** DDG is auto-plugged — web-grounded answers out of the box. Brave, Exa, and Firecrawl are optional (each key is independent; missing ones degrade gracefully). New providers plug into the cascade with zero orchestrator changes.

### Internals

- `cascade({ query, strategy, clientIp })` → `{ result, provider }`. Strategies: `ddg-first` or `brave-first`.
- `cascadeMulti()` — batch queries with rate limiting.
- Exa fires only when DDG + Brave both return null; lazy-required so startup has no overhead when `EXA_API_KEY` is absent.
- Firecrawl enrichment runs post-cascade in `pipeline-orchestrator.js` (S0 + S4 retry). `enrichUrls()` fetches cited URLs in parallel with per-URL timeout; `substituteEnrichedSnippets()` replaces descriptions in-place. `state.searchSourceUrls` is never modified — source-ascriber uses it for the `📚 Sources` footer.
- `classifyTemporalVolatility()` in `utils/preflight-router.js` — injected at `stepContextBuild` when search context exists.
- `utils/source-ascriber.js` — canonical `📚 Sources` attribution. Priority: `nyan-identity` → `psiEmaDirectOutput` → `seedMetricDirectOutput` → `forex` → search URLs → training data.
- DDG gating: default-on for `general` mode. Opted out: math exercises, creative writing, code debugging, greetings, single-word queries. Philosophy gets enrichment.

---

## Appendix: File Inventory

### `utils/`

```
utils/
├── message-capsule.js            — Cryptographic capsule builder
├── ipfs-pinner.js                — Pinata IPFS pinning
├── psi-EMA.js                    — φ-derived time series analysis
├── fetch-stock-prices.py         — Psi-EMA data fetcher (yfinance/pandas)
├── pipeline-orchestrator.js      — 7-stage AI pipeline (S-1 → S6)
├── groq-client.js                — LLM client: Groq → OpenRouter → Ollama three-tier cascade
├── firecrawl-enricher.js         — enrichUrls() + substituteEnrichedSnippets() for post-cascade context
├── two-pass-verification.js      — 2-pass hallucination correction
├── dashboard-audit-pipeline.js   — 4-stage hallucination correction
├── audit-context.js              — buildTsQuery() + fetchMessagesByKeywords() (FTS + ILIKE fallback)
├── seed-metric-calculator.js     — Real estate affordability (Seed Metric)
├── markdown-table-formatter.js   — Column-aligned markdown tables
└── language-detector.js          — Trigram + script language detection (ISO 639-1)
```

### `lib/tools/` (auto-discovered — drop a `.js` file to add a tool)

```
lib/tools/ (10 tools):
├── registry.js          — Auto-discovers on startup, getTool() + getManifest()
├── brave-search.js      — Brave API (cached, throttled)
├── duckduckgo.js        — DDG instant answers (cached, fallback)
├── exa.js               — Exa neural search (cascade tier 3, gated on EXA_API_KEY)
├── url-fetcher.js       — Fetch + extract readable content from URLs (cached)
├── github-reader.js     — GitHub repos, blobs, trees, raw files, Gists
├── pdf-analyzer.js      — PDF analysis via attachment cascade
├── entity-extractor.js  — Structured extraction (plates, currency, dates, emails, phones)
├── geo-lookup.js        — City↔country, abbreviations, currency→region (static)
├── forex.js             — Exchange rates via fawazahmed0 API
└── language-detector.js — Language detection (ISO 639-1 + confidence + FTS config)
```

### `lib/outpipes/`

```
lib/outpipes/
├── router.js      — Dispatches all outpipes; fetches media bytes once before the loop
├── fetch-bytes.js — Shared byte-fetch util (2xx + non-HTML guard, 10 s timeout)
├── base.js        — BaseOutpipe: shared helpers (buildSenderLabel, resolveMedia,
│                    postToDiscord with 2 000-char chunking via splitMessageIntoChunks)
├── webhook.js     — WebhookOutpipe extends BaseOutpipe
│                    Transport = HTTP POST to a URL; grammar resolved per request:
│                      • grammar='discord' → Discord payload (username/content/embeds/files[0])
│                        via base.postToDiscord (chunked, sender-labelled, media-embedded)
│                      • grammar='generic' → multipart/form-data raw bytes + metadata; HMAC-SHA256 optional
│                    resolveGrammar() prefers explicit config.grammar, falls back to URL sniff
├── discord.js     — DiscordOutpipe extends WebhookOutpipe
│                    IS-A webhook (same HTTP transport); pins grammar='discord' at construction.
│                    Add new HTTP grammars (Slack, Teams …) the same way — extend WebhookOutpipe,
│                    pin grammar, add a branch in WebhookOutpipe.deliver. Do NOT add transport classes.
└── email.js       — EmailOutpipe extends BaseOutpipe
                     Different transport (Resend SMTP API); attaches bytes inline when available.
```

**Transport vs grammar taxonomy:**

| Layer | Class | What it owns |
|-------|-------|--------------|
| Transport | `WebhookOutpipe` | HTTP POST to any URL |
| Grammar | `discord` / `generic` | Payload shape (resolved by `resolveGrammar()`) |
| Species | `DiscordOutpipe` | IS-A `WebhookOutpipe` with grammar pinned to `'discord'` |
| Transport | `EmailOutpipe` | Resend API (different transport entirely) |

**Discord 2 000-char chunking** lives in `base.postToDiscord` and is called by every Discord delivery path — `DiscordOutpipe.deliver`, `WebhookOutpipe.deliver` when grammar='discord', and `lib/discord-webhooks.createSendToLedger`. Callers never need to chunk manually.

> **Media sovereignty note:** BlueDream forwards raw bytes to webhook and email outpipes at delivery time — the subscriber receives a sovereign copy independent of Discord CDN. The message record (hashes, fractal IDs) is permanent. To keep the media files themselves beyond Discord CDN's lifetime, point an outpipe at storage you own.

### `lib/fetch-cache.js`

TTL cache: `braveCache` 3min, `duckduckgoCache` 5min, `urlCache` 10min, `exaCache` 5min.

---

## Dependency Security

### Pinning Policy

All `package.json` dependencies use **upper-bound semver ranges** (`>=current <next-major`) instead of bare `^` caret ranges. This allows patch and minor updates within the current major while blocking unexpected major-version jumps that could introduce breaking changes or unaudited code.

Example: `"axios": ">=1.14.0 <2.0.0"` — accepts any 1.x patch, blocks 2.x.

### Running the Security Check

```bash
npm run security
```

This runs `npm audit --audit-level=high` and exits non-zero if any high or critical CVEs are found. Run this after every `npm install` or dependency change. The underlying script is `scripts/security-check.sh`.

### Accepted / Mitigated CVEs

As of 2026-04-02, `npm audit` returns **0 vulnerabilities**. The following CVEs were resolved during the initial hardening pass:

| Package | CVE | Resolution |
|---------|-----|------------|
| `axios <=1.13.4` | GHSA-43fc-jf86-j433 (DoS via `__proto__` in mergeConfig) | Upgraded to `>=1.14.0` |
| `@xmldom/xmldom <0.8.12` | GHSA-wh4c-j3r5-mjhp (XML injection via CDATA) | Resolved via `discord.js` transitive update |
| `undici` (transitive via `@discordjs/rest`) | Moderate | Resolved via `discord.js >=14.26.0` |
| `express-rate-limit <8.3.0` | High | Upgraded to `>=8.3.2` |
| `path-to-regexp`, `minimatch`, `lodash`, `underscore` | Various | Resolved via transitive dependency upgrades |

If a new CVE appears, triage it here and either upgrade the pinned lower-bound or document the accepted risk with justification.

### When a New CVE Is Discovered

1. Run `npm audit` to identify the affected package and version range.
2. Bump the lower bound in `package.json` to the patched version (e.g. `>=1.14.0` → `>=1.15.0`).
3. Run `npm install` to update `package-lock.json`.
4. Run `npm run security` to confirm zero findings.
5. Document the CVE in the table above.
6. Commit both `package.json` and `package-lock.json`.

---

## Security Known Knowns

### Channel Trust Gradient

Each inpipe channel provides different identity guarantees. This is intentional design — not a gap to fill.

| channel | `msg.phone` field | `msg.email` field | verification level |
|---------|-------------------|-------------------|--------------------|
| twilio | E.164 phone, carrier-verified | n/a | Twilio signature + carrier + Meta (WhatsApp) |
| line | LINE user ID (reused in phone field) | n/a | LINE HMAC signature |
| telegram | Telegram user ID (reused in phone field) | n/a | Telegram secret token |
| email | n/a | self-claimed (sender header) | SPF/DKIM not validated in this system |
| webhook | caller-supplied (display only) | caller-supplied (display only) | agent-token (authenticates authorship, not identity) |

**Key invariant**: `msg.phone` means "carrier-verified E.164" only when `PHONE_CHANNELS.has(msg.channel)` is true (currently: `twilio`). For all other channels, the field is a platform-scoped identifier reused for routing convenience. This is enforced at two levels:

1. **Routing gate** (`processQueuedMessage`): webhook messages are short-circuited before `routeMessage` or any async handler runs.
2. **Write gates** (`handlePendingBookAsync`, `handleActiveBookAsync`): all `book_engaged_phones` inserts are wrapped in `if (PHONE_CHANNELS.has(msg.channel))` — non-phone channels never write to the phone engagement index.

LINE messages carry a platform user ID in `msg.phone` (not E.164) and have no dedicated routing branch — they reach the `routeMessage` else-branch, find nothing in `book_engaged_phones` (no E.164 match), and route to limbo. This is the safe failure mode for any non-phone channel that lacks a join code.

**Why webhook auth is authorship-not-identity by design**: the fractal ID in the URL is the write key. This authenticates *which book* the agent is writing to, not *who* the agent is. That is the correct model for a ledger — the book owner configures which agents may write to it by controlling the fractal ID. OTP or identity verification on the inpipe would invert the trust model and is an explicit anti-pattern for this system.

### Queue-Full TOCTOU (check-then-enqueue)

`routes/pipe.js` checks `totalQueueDepth() >= MAX_QUEUE_SIZE` and then calls `enqueueItem()` as a separate step. This is a check-then-act pattern — another enqueue could slip in between the check and the insert, briefly exceeding `MAX_QUEUE_SIZE`.

The route's early depth check is advisory, but acceptance is now authoritative:
`DeliveryCoordinator.enqueue` serializes the count, provider deduplication and
`core.message_queue` insertion in one transaction. A rejected enqueue does not
consume the provider identity.

All publishing inpipes and new outbox admissions share that queue's claims,
leases and destination/chunk receipts. The legacy outbox adapter only holds
unverifiable pending jobs; it cannot publish or prune evidence. Storage-only
generic ingress remains storage-only. See `docs/inpipe-ordering.md` for the
caller graph, recovery contract and mandatory old-worker drain/reconciliation.
