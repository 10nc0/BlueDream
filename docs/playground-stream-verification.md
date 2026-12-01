# Playground streaming verification

The overlap came from `.audit-badge-placeholder { height: 0 }`: the draft status
occupied no layout height, so the answer rendered over it. Nonempty status now
occupies normal flow; message bubbles cannot shrink into neighbouring replies.

Offline regression command:
`node --test tests/test-playground-render-stream.js tests/test-playground-latency.js tests/test-playground-stream-capacity.js`

Also run `node tests/test-playground-progress.js`.
Coverage includes split UTF-8/SSE frames, authoritative final replacement, explicit
incomplete-stream failure, confidence-footer removal, and stale/cancelled requests.
The cancellation regression executes the actual send handler with a transport
that deliberately ignores abort, including an older request finishing during a
new one. A separate regression fences late warmup replies.

Browser verification used intercepted API fixtures, not a paid LLM request:
1280×800 and 390×844, 18px pending label above the reply, wrapped long URL,
one final Verified badge without percentages, Markdown, identical copy/history,
New Chat cancellation, a fresh subsequent response and explicit EOF failure.
Screenshots are in `generated-artifacts/task330-*.png` (excluded from Git/deployment).

No shared-database queries/writes, live model calls, messaging, restarts or
publishing were performed for this repair. Backend/provider answer quality and
production integration remain unverified. Rendering deliberately omits standalone
model-authored confidence metadata; audit metadata/decisions remain unchanged.
