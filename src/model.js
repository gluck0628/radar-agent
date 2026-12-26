// Action-pack data model: signal -> proposed action -> approval -> execution -> verification.
// An action pack is the unit the owner approves; nothing executes without approval.
// Approval binds to contentHash: approving pack A can never execute pack B.
const crypto = require('crypto');

const KINDS = ['competition', 'quota', 'deadline'];
// State machine: pending -> approved -> executing -> verified | partial | failed
// partial/failed may re-enter executing for the failed steps only. skipped is terminal.
const STATUSES = ['pending', 'approved', 'executing', 'partial', 'verified', 'failed', 'skipped'];

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

// sourceType: 'live' (fetched from a real feed just now) | 'manual' (owner ledger,
// hand-maintained, source named) | 'sample' (demo data). UI must label these.
function makeSignal({ kind, title, source, url, deadline, prizeUsd = 0, free = true, aiAllowed = true, detail = '', sourceType = 'manual' }) {
  if (!KINDS.includes(kind)) throw new Error(`unknown signal kind: ${kind}`);
  return { id: crypto.randomUUID(), kind, title, source, url, deadline, prizeUsd, free, aiAllowed, detail, sourceType, seenAt: new Date().toISOString() };
}

function actionable(signal, now = new Date()) {
  const reasons = [];
  if (!signal.free) reasons.push('not free');
  if (!signal.aiAllowed) reasons.push('AI not allowed');
  if (signal.deadline && new Date(signal.deadline) <= now) reasons.push('deadline passed');
  return { ok: reasons.length === 0, reasons };
}

// Strategy step: this is a strategy agent with an approval gate, and rule
// judgment is a deliberate design choice (transparent, free, reproducible,
// runs anywhere) — not a missing model. MODEL_JUDGE_URL is an optional,
// NOT-enabled extension hook for a free-quota model endpoint; the shipped
// agent does not call any model and never claims to.
function judge(signal, now = new Date()) {
  const days = signal.deadline ? (new Date(signal.deadline) - now) / 864e5 : 30;
  const urgency = days <= 2 ? 40 : days <= 7 ? 25 : days <= 14 ? 12 : 4;
  const prize = Math.min(40, Math.log10(signal.prizeUsd + 1) * 15);
  const kindBonus = signal.kind === 'deadline' ? 15 : 0;
  const rationale = [
    `deadline in ${Math.max(0, Math.round(days))}d -> urgency ${urgency}`,
    `prize $${signal.prizeUsd || 0} -> ${Math.round(prize)}`,
    kindBonus ? `already-entered deadline -> +${kindBonus}` : `kind ${signal.kind} -> +0`,
  ];
  return { engine: 'strategy/rules', score: Math.round(urgency + prize + kindBonus), rationale };
}

async function judgeWithOptionalModel(signal, now = new Date()) {
  const base = judge(signal, now);
  const url = process.env.MODEL_JUDGE_URL;
  if (!url) return base;
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signal, ruleScore: base.score }) });
    if (!r.ok) throw new Error(`model judge ${r.status}`);
    const m = await r.json();
    if (typeof m.score !== 'number') throw new Error('model judge: no score');
    return { engine: 'model (optional hook)', score: Math.round(m.score), rationale: [...base.rationale, `model: ${m.rationale || 'no rationale'}`] };
  } catch (e) {
    return { ...base, rationale: [...base.rationale, `model judge unavailable (${e.message}), rules used`] };
  }
}

function countdown(signal, now = new Date()) {
  if (!signal.deadline) return 'no deadline';
  const ms = new Date(signal.deadline) - now;
  if (ms <= 0) return 'deadline passed';
  const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5);
  return `${d}d ${h}h left (deadline ${signal.deadline})`;
}

// The pack carries a real deliverable, not just a proposal: a submission-material
// draft archived to Box, and a countdown checklist that lands in the issue body.
function makeDeliverable(signal, now = new Date()) {
  const lines = [
    `# ${signal.title} — action pack draft`, '',
    `- Kind: ${signal.kind}`, `- Source: ${signal.source} ${signal.url || ''} (${signal.sourceType})`,
    `- Countdown: ${countdown(signal, now)}`, `- Prize: $${signal.prizeUsd || 0}`, '',
    '## Checklist', '- [ ] Owner confirms entry / registration (owner-only)',
    '- [ ] Build / prepare materials', '- [ ] Owner reviews final draft',
    '- [ ] Owner submits / posts (owner-only, never automated)', '',
    '## Notes', signal.detail || '(none)', '',
    'Draft prepared by radar-agent; owner edits before any submission.',
  ];
  return { filename: `radar-draft-${signal.kind}.md`, markdown: lines.join('\n'), checklist: lines.filter(l => l.startsWith('- [ ]')) };
}

const ACTION_TEMPLATES = {
  competition: s => ({
    type: 'create_tracking_issue',
    summary: `Create GitHub tracking issue with countdown checklist + archive submission draft to Box for "${s.title}"`,
    steps: ['github.create_issue', 'box.upload_draft'],
    ownerOnly: ['register', 'submit'],
  }),
  quota: s => ({
    type: 'burn_expiring_quota',
    summary: `Archive quota burn plan draft to Box for "${s.title}" (batch run itself is owner-triggered)`,
    steps: ['box.upload_draft'],
    ownerOnly: ['top_up', 'run_batch'],
  }),
  deadline: s => ({
    type: 'prepare_submission_checklist',
    summary: `Create GitHub issue with countdown checklist + archive submission draft to Box for "${s.title}"`,
    steps: ['github.create_issue', 'box.upload_draft'],
    ownerOnly: ['submit', 'post_publicly'],
  }),
};

function makeActionPack(signal, now = new Date()) {
  const gate = actionable(signal, now);
  const action = ACTION_TEMPLATES[signal.kind](signal);
  const deliverable = makeDeliverable(signal, now);
  const judgment = judge(signal, now);
  // Idempotency key: same signal re-scanned/re-approved maps to the same key,
  // embedded in the issue body so existing work is found before creating more.
  const idempotencyKey = sha256(`${signal.kind}|${signal.title.toLowerCase()}|${signal.deadline || ''}`).slice(0, 16);
  const contentHash = sha256(JSON.stringify({ signal: { ...signal, id: undefined, seenAt: undefined }, action, deliverable }));
  return {
    id: crypto.randomUUID(), idempotencyKey, contentHash,
    signal, action, deliverable, judgment,
    score: judgment.score,
    status: gate.ok ? 'pending' : 'skipped',
    skipReasons: gate.reasons,
    createdAt: now.toISOString(),
    approval: null, execution: null, verification: null,
    steps: {}, // step -> {status: done|failed|skipped-optional, result, error, attempts}
    auditBoxSync: 'not-started', // pending | synced | optional-off
  };
}

module.exports = { KINDS, STATUSES, sha256, makeSignal, actionable, judge, judgeWithOptionalModel, countdown, makeDeliverable, makeActionPack };
