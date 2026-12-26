// Signal-source adapters (FareBot providers/ pattern: one adapter per source,
// uniform fetch() -> Signal[]). Every signal carries sourceType so the UI can
// label it honestly: 'live' = fetched from a real feed at scan time,
// 'manual' = owner-maintained ledger (source named), 'sample' = demo data.
// At least one live source is required for a real deployment (FEED_URL);
// ledgers/sample never masquerade as live.
const { makeSignal, KINDS } = require('./model');

// External feed content is UNTRUSTED: it may only propose a signal, never
// drive execution (execution still needs owner token+hash approval).
// Whitelist fields, cap lengths, require https URLs, strip marker/comment
// injection so a feed cannot forge an idempotency marker or break the issue.
function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/<!--|-->|radar-idempotency:/gi, '')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
function sanitizeExternal(x) {
  if (!x || typeof x !== 'object') return null;
  const title = cleanText(x.title, 160);
  if (!title) return null;
  let url = '';
  try { const u = new URL(String(x.url || '')); if (u.protocol === 'https:' && u.href.length <= 500) url = u.href; } catch {}
  let deadline = null;
  if (x.deadline) { const d = new Date(x.deadline); if (!isNaN(d) && d.getFullYear() < 2100) deadline = d.toISOString(); }
  const prize = Number(x.prizeUsd);
  return {
    kind: KINDS.includes(x.kind) ? x.kind : 'competition',
    title, source: cleanText(x.source, 60) || 'live-feed', url, deadline,
    prizeUsd: Number.isFinite(prize) ? Math.min(1e7, Math.max(0, prize)) : 0,
    free: x.free === true, aiAllowed: x.aiAllowed === true,
    detail: cleanText(x.detail, 500),
  };
}

// Devpost public hackathons API mapper (the live FEED_URL source).
// free/aiAllowed are NOT in the feed: proposed as true for owner review,
// detail says verify official rules before entry. Approval gate decides.
function mapDevpost(x) {
  const dates = String(x.submission_period_dates || '');
  const end = dates.includes(' - ') ? dates.split(' - ').pop() : '';
  const prize = parseFloat(String(x.prize_amount || '').replace(/<[^>]*>/g, '').replace(/[^0-9.]/g, '')) || 0;
  const themes = (x.themes || []).map(t => t.name).join('/');
  return {
    kind: 'competition', title: x.title,
    source: `Devpost${x.organization_name ? ' · ' + x.organization_name : ''}`,
    url: x.url || '', deadline: end || null, prizeUsd: prize,
    free: true, aiAllowed: true,
    detail: `${x.open_state || ''} · ${x.time_left_to_submission || ''} · ${themes} · ${x.registrations_count || 0} registrations. External live feed: verify official rules, entry fee and AI policy before entering.`,
  };
}

class SampleProvider {
  constructor(rows) { this.rows = rows; this.name = 'sample'; }
  async fetch() { return this.rows.map(r => makeSignal({ ...r, sourceType: 'sample' })); }
}

// The live source: fetches a JSON feed of opportunities at scan time and maps
// fields. Failures surface as provider errors, never silently as empty live data.
class JsonFeedProvider {
  constructor(name, url, map) { this.name = name; this.url = url; this.map = map; }
  async fetch() {
    const r = await fetch(this.url, { headers: { 'user-agent': 'radar-agent' } });
    if (!r.ok) throw new Error(`${this.name} feed ${r.status}`);
    const data = await r.json();
    const rows = Array.isArray(data) ? data : (data.items || data.hackathons || data.results || []);
    return rows.slice(0, 50).map(x => sanitizeExternal(this.map(x))).filter(Boolean)
      .map(x => makeSignal({ ...x, sourceType: 'live' }));
  }
}

// Owner-maintained ledgers: quota expiries and entered-contest key dates.
// Hand-maintained by design; each entry names its source.
class LedgerProvider {
  constructor(name, entries) { this.name = name; this.entries = entries; }
  async fetch() { return this.entries.map(e => makeSignal({ ...e, sourceType: 'manual' })); }
}

async function collect(providers) {
  const signals = [], errors = [];
  for (const p of providers) {
    try { signals.push(...await p.fetch()); }
    catch (e) { errors.push({ provider: p.name, error: String(e.message || e) }); }
  }
  // Dedupe by kind+title+deadline (pewpew-watcher: same program, report once).
  // Live wins over manual/sample for the same signal.
  const rank = { live: 0, manual: 1, sample: 2 };
  signals.sort((a, b) => rank[a.sourceType] - rank[b.sourceType]);
  const seen = new Set(), deduped = [];
  for (const s of signals) {
    const key = `${s.kind}|${s.title.toLowerCase()}|${s.deadline || ''}`;
    if (!seen.has(key)) { seen.add(key); deduped.push(s); }
  }
  return { signals: deduped, errors };
}

module.exports = { SampleProvider, JsonFeedProvider, LedgerProvider, collect, sanitizeExternal, mapDevpost };
