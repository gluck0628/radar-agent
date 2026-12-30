# Radar Agent — Fly.io Hack-mas 2026

## Demo (88 seconds, self-contained)

**[Watch the demo video](demo/radar-agent-demo-v2.mp4)** — no live link
needed. It shows the full loop: live Devpost scan (25 packs = 20 live +
5 labeled sample/manual) → wrong-token approval rejected and audited →
token+hash approval → GitHub issue + Box archive (execution steps recorded
with a labeled mock connector) → field-level read-back `verified` → audit
trail. The closing evidence frames are from the real Sprite run:
cloud-pasture tracking issues #1/#2 (early) and #3 (in-window), Box file
sha1s, health LIVE.

A personal **strategy agent with an approval gate** that lives on a Fly.io
Sprite. It scans three kinds of signals — new free competitions (live Devpost
feed), expiring free quotas and key dates for contests already entered
(owner-ledger `manual` rows; demo rows labeled `sample`) — and
judges each with transparent rules. **Rule judgment is a design choice**
(transparent, reproducible, free, runs anywhere); the shipped agent calls
no model and never claims to. `MODEL_JUDGE_URL` is an optional extension
hook, **not enabled**. Each signal becomes an **action
pack** carrying a real draft (submission-material draft + countdown
checklist). After the owner approves **with their token, bound to the
pack's content hash**, it executes: creates a GitHub tracking issue and
archives the draft to Box, both through Sprites connectors (provider
credentials never enter the Sprite; the owner's approval token lives
only in the Sprite env), then **verifies by reading back** (issue
title/marker/checklist, Box name + sha1). Execution is idempotent and
resumable (pending → approved → executing → verified | partial | failed);
the audit log is append-written locally first and is traceable (input,
hash, external id, timestamp, operator), with the Box copy syncing after.
Box is optional: if its upload path can't be verified, the loop still
closes on GitHub + local audit. Registering, submitting and posting stay
owner-only, always.

Signals are labeled by origin in the UI: `live` (fetched from FEED_URL at
scan time), `manual` (owner ledger, source named), `sample` (demo data).
The live source is the **Devpost public hackathons API**
(`FEED_URL=https://devpost.com/api/hackathons?status[]=open&per_page=20`).
External feed content is untrusted: fields are whitelisted, lengths capped,
URLs must be https, marker injection stripped — a feed can only propose a
pack; execution still needs owner token+hash approval. Scheduled scans run
via a Sprites automation (daily 09:00 Asia/Shanghai) that wakes the Sprite
and POSTs `/api/scan` (creates packs only, never executes), since in-process
timers do not run while the Sprite sleeps.

## Run

```sh
APPROVAL_TOKEN=<owner-token> MOCK_BOX=1 node src/server.js   # UI + API on :8080 (mock connectors)
node test/run.js                                             # loop + safety assertions
```

Go live on a Sprite (after adding GitHub connector in the Fly dashboard,
granting this Sprite access, and verifying Box upload in the Gateway
Playground before enabling it):

```sh
APPROVAL_TOKEN=<owner-token> \
GITHUB_GATEWAY_URL=http://sprite.internal/v1/gateway/github/<connection_id> \
GITHUB_REPO=<owner>/<repo> \
BOX_GATEWAY_URL=http://sprite.internal/v1/gateway/box/<connection_id> \
BOX_FOLDER_ID=<parent_folder_id> BOX_UPLOAD_URL=<verified upload endpoint> \
FEED_URL=<live signal feed> node src/server.js
```

Omit the `BOX_*` variables to run with Box off. `MODEL_JUDGE_URL` is an
optional, not-enabled extension hook; strategy/rules judgment is the design.

## Layout

- `src/model.js` — signal/action-pack model, hard filters, rule judgment (+ optional model hook), deliverable draft, idempotency key + content hash
- `src/providers.js` — one adapter per source (live JSON feed, sample, owner ledgers), sourceType labeling, dedupe
- `src/executors.js` — GitHub/Box gateway clients (Box: configurable upload endpoint, multipart attributes-first, unique names) + mocks
- `src/engine.js` — scan → token+hash approval gate → idempotent execute → field-level read-back verification → local-first audit
- `src/server.js` — dense dashboard UI + JSON API (`/`, `/api/brief`, `/health`)
- `data/sample.json` — demo signals, labeled `sample`/`manual` in the UI

Built during Fly.io Hack-mas 2026 (Dec 26, 2026 – Jan 1, 2027).
Architecture references: FareBot (MIT) provider layering, pewpew-watcher
(MIT) platform-adapter + dedupe pattern. Original code, MIT.

## Why Box (partner track)

Box is not a decorative second connector — it is where the agent's
**paper trail** lives. Every approved action pack archives its
submission-material draft to Box, and the traceable audit log (input,
content hash, external id, timestamp, operator) syncs to Box after the
local append-write, so the record of *what the agent did and that a valid approval
token bound to the content hash authorized it* survives the Sprite and is readable outside it. GitHub issues are the
working checklist; Box is the evidence locker. Both run through Sprites
connectors: provider OAuth credentials stay in the Fly organization
and never enter the Sprite (only the owner's approval token is in
the Sprite env), and read-back verification compares the Box file name
and sha1 before a pack may call itself `verified`. If Box is unavailable
the loop still closes on GitHub + local audit — Box strengthens the
record, it never blocks the work.
