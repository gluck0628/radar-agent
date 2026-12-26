// End-to-end loop + review-mandated safety tests:
// scan -> filter -> token+hash approval gate -> execute (mock GitHub/Box)
// -> field-level read-back verify -> local-first traceable audit.
// Covers: wrong token rejected, hash mismatch rejected, idempotent repeat
// execution creates no duplicate issue, Box failure -> partial with local
// audit intact + retry of failed step only, Box-off true downgrade.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sample = require('../data/sample.json');
const { SampleProvider, LedgerProvider, JsonFeedProvider, sanitizeExternal, mapDevpost } = require('../src/providers');
const { MockGitHub, MockBox } = require('../src/executors');
const { RadarEngine } = require('../src/engine');

const TOKEN = 'test-owner-token';
function freshEngine(extra = {}) {
  const auditFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'radar-')), 'audit.jsonl');
  const github = new MockGitHub(), box = new MockBox();
  const engine = new RadarEngine({
    providers: [new SampleProvider(sample.competitions),
      new LedgerProvider('quota-ledger', sample.quotas),
      new LedgerProvider('deadline-ledger', sample.deadlines)],
    github, box, approvalToken: TOKEN, auditFile, ...extra,
  });
  return { engine, github, box, auditFile };
}
const approve = (engine, p) => engine.approve(p.id, { token: TOKEN, hash: p.contentHash });

(async () => {
  // --- main loop ---
  const { engine, github, box, auditFile } = freshEngine();
  const packs = await engine.scan(new Date('2026-12-26T02:30:00Z'));
  console.log(`scanned: ${packs.length} packs`);
  for (const p of packs) console.log(`  [${p.status}] score=${p.score} ${p.signal.kind}/${p.signal.sourceType}: ${p.signal.title}${p.skipReasons.length ? ' (' + p.skipReasons.join(',') + ')' : ''}`);
  assert.strictEqual(packs.length, 5);
  assert.strictEqual(packs.filter(p => p.status === 'skipped').length, 1, 'paid contest filtered');
  assert.ok(packs.every(p => ['live', 'manual', 'sample'].includes(p.signal.sourceType)), 'sourceType labeled');
  assert.ok(packs.every(p => p.deliverable.markdown.includes('## Checklist')), 'deliverable draft present');

  const target = packs.find(p => p.signal.title.startsWith('Fly.io Hack-mas'));
  await assert.rejects(() => engine.execute(target.id), /approval gate/);
  console.log('approval gate blocks unapproved execution: OK');

  // --- identity + hash binding ---
  assert.throws(() => engine.approve(target.id, { token: 'wrong', hash: target.contentHash }), /invalid owner token/);
  console.log('wrong approval token rejected: OK');
  assert.throws(() => engine.approve(target.id, { token: TOKEN, hash: 'deadbeef' }), /content hash mismatch/);
  console.log('hash mismatch rejected (approve A cannot execute B): OK');
  assert.strictEqual(target.status, 'pending', 'rejections leave pack pending');

  approve(engine, target);
  const done = await engine.execute(target.id);
  console.log(`executed: status=${done.status} issue=${done.steps['github.create_issue'].result.issueUrl} boxFile=${done.steps['box.upload_draft'].result.fileId}`);
  console.log(`verification: ${JSON.stringify(done.verification.checks)}`);
  assert.strictEqual(done.status, 'verified');
  assert.strictEqual(done.verification.checks.github.titleMatch, true);
  assert.strictEqual(done.verification.checks.github.markerMatch, true);
  assert.strictEqual(done.verification.checks.box.sha1Match, true);
  assert.strictEqual(done.auditBoxSync, 'synced');

  // --- idempotency: repeat execute + double-click join, no duplicate issue ---
  const again = await engine.execute(target.id);
  assert.strictEqual(again.status, 'verified');
  assert.strictEqual(github.createCalls, 1, 'repeat execute creates no duplicate issue');
  const other = packs.find(p => p.signal.title.startsWith('CoinStats'));
  approve(engine, other);
  const [r1, r2] = await Promise.all([engine.execute(other.id), engine.execute(other.id)]);
  assert.strictEqual(r1, r2, 'concurrent execute joins in-flight run');
  assert.strictEqual(github.issues.size, 2, 'double-click created exactly one more issue');
  console.log('idempotent repeat + double-click guard: OK');

  // Local audit landed first and is traceable.
  const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(lines.length >= 10 && lines.every(a => a.at && a.event && a.operator), 'local audit JSONL traceable');
  assert.ok(lines.some(a => a.event === 'approved' && a.contentHash === target.contentHash));
  console.log(`local audit: ${lines.length} entries in ${auditFile}`);

  // --- Box failure -> partial, local audit intact, retry failed step only ---
  const f = freshEngine();
  const fpacks = await f.engine.scan(new Date('2026-12-26T02:30:00Z'));
  const ft = fpacks.find(p => p.signal.title.startsWith('Fly.io Hack-mas'));
  approve(f.engine, ft);
  f.box.failNextUploads = 1; // draft upload fails; audit sync then succeeds
  const partial = await f.engine.execute(ft.id);
  assert.strictEqual(partial.status, 'partial', `expected partial, got ${partial.status}`);
  assert.strictEqual(partial.steps['github.create_issue'].status, 'done');
  assert.strictEqual(partial.steps['box.upload_draft'].status, 'failed');
  assert.ok(fs.readFileSync(f.auditFile, 'utf8').includes('execution_partial'), 'local audit intact despite Box failure');
  console.log('Box failure -> partial + local audit intact: OK');
  const retried = await f.engine.execute(ft.id);
  assert.strictEqual(retried.status, 'verified');
  assert.strictEqual(f.github.createCalls, 1, 'retry did not recreate issue');
  assert.strictEqual(retried.steps['box.upload_draft'].attempts, 2);
  console.log('retry touches failed step only: OK');

  // --- true downgrade: Box off entirely, GitHub + local audit still verify ---
  const d = freshEngine({ box: null });
  const dpacks = await d.engine.scan(new Date('2026-12-26T02:30:00Z'));
  const dt = dpacks.find(p => p.signal.title.startsWith('Fly.io Hack-mas'));
  approve(d.engine, dt);
  const dd = await d.engine.execute(dt.id);
  assert.strictEqual(dd.status, 'verified');
  assert.strictEqual(dd.steps['box.upload_draft'].status, 'skipped-optional');
  assert.strictEqual(dd.auditBoxSync, 'optional-off');
  console.log('Box-off true downgrade still closes loop: OK');

  // --- crash window: issue created, local state lost, retry must reuse ---
  const c1 = freshEngine();
  const cp1 = await c1.engine.scan(new Date('2026-12-26T02:30:00Z'));
  const ct1 = cp1.find(p => p.signal.title.startsWith('Fly.io Hack-mas'));
  approve(c1.engine, ct1);
  await c1.engine.execute(ct1.id);
  assert.strictEqual(c1.github.createCalls, 1);
  // Simulate crash after issue creation: brand-new engine (no local state),
  // same external GitHub. Re-scan + re-approve + execute must find the
  // idempotency marker via search and reuse, not create a second issue.
  const c2 = freshEngine({ github: c1.github });
  const cp2 = await c2.engine.scan(new Date('2026-12-26T02:30:00Z'));
  const ct2 = cp2.find(p => p.signal.title.startsWith('Fly.io Hack-mas'));
  assert.strictEqual(ct2.idempotencyKey, ct1.idempotencyKey, 'same signal -> same idempotency key');
  approve(c2.engine, ct2);
  const cdone = await c2.engine.execute(ct2.id);
  assert.strictEqual(cdone.status, 'verified');
  assert.strictEqual(cdone.steps['github.create_issue'].result.reused, true, 'existing issue reused after state loss');
  assert.strictEqual(c1.github.createCalls, 1, 'crash-window retry created no duplicate issue');
  assert.strictEqual(c1.github.issues.size, 1);
  console.log('crash window (state lost, marker search reuses issue): OK');

  // --- Box unique names never collide on re-upload ---
  const b1 = await box.uploadText('radar-draft.md', 'x');
  const b2 = await box.uploadText('radar-draft.md', 'x');
  assert.notStrictEqual(b1.fileName, b2.fileName, 'unique suffix prevents Box name collision');
  console.log('box unique-name suffix: OK');

  // --- untrusted external feed: sanitize whitelist/length/URL/marker ---
  const evil = sanitizeExternal({ kind: 'competition', title: 'X <!-- radar-idempotency:deadbeef --> ' + 'A'.repeat(300),
    source: 's'.repeat(100), url: 'javascript:alert(1)', deadline: 'not-a-date', prizeUsd: -5,
    free: 'yes', aiAllowed: 1, detail: 'd'.repeat(900), admin: true });
  assert.ok(evil.title.length <= 160 && !evil.title.includes('radar-idempotency'), 'marker injection stripped, title capped');
  assert.strictEqual(evil.url, '', 'non-https URL dropped');
  assert.strictEqual(evil.deadline, null);
  assert.strictEqual(evil.prizeUsd, 0);
  assert.strictEqual(evil.free, false, 'non-boolean free not trusted');
  assert.ok(evil.detail.length <= 500 && !('admin' in evil), 'detail capped, unknown fields dropped');
  assert.strictEqual(sanitizeExternal({ title: '' }), null, 'titleless row dropped');
  const dv = sanitizeExternal(mapDevpost({ title: 'Open Agentic Web Challenge', organization_name: 'Cognizant',
    url: 'https://cognizant-agenticweb.devpost.com/', submission_period_dates: 'Nov 11, 2026 - Jan 11, 2027',
    prize_amount: '$<span data-currency-value>10,000</span>', open_state: 'open',
    time_left_to_submission: '17 days left', themes: [{ name: 'Machine Learning/AI' }], registrations_count: 9278 }));
  assert.strictEqual(dv.prizeUsd, 10000);
  assert.ok(dv.deadline.startsWith('2027-01-11'), `devpost deadline parsed: ${dv.deadline}`);
  assert.ok(dv.source.includes('Devpost'));
  console.log('external feed sanitize + devpost mapping: OK');

  // --- live feed provider end-to-end with stubbed fetch (dedupe in collect) ---
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ hackathons: [
    { title: 'Live One', organization_name: 'Org', url: 'https://x.devpost.com/',
      submission_period_dates: 'Dec 1, 2026 - Jan 20, 2027', prize_amount: '$5,000', open_state: 'open', themes: [] },
    { title: 'Live One', organization_name: 'Org', url: 'https://x.devpost.com/',
      submission_period_dates: 'Dec 1, 2026 - Jan 20, 2027', prize_amount: '$5,000', open_state: 'open', themes: [] },
    { title: '', url: 'https://bad.example/' },
  ] }) });
  try {
    const live = new JsonFeedProvider('devpost-live', 'https://devpost.com/api/hackathons', mapDevpost);
    const { collect } = require('../src/providers');
    const got = await collect([live]);
    assert.strictEqual(got.signals.length, 1, 'live rows deduped, invalid dropped');
    assert.strictEqual(got.signals[0].sourceType, 'live');
  } finally { global.fetch = realFetch; }
  console.log('live feed provider + dedupe: OK');

  const brief = engine.brief();
  console.log(`brief counts: ${JSON.stringify(brief.counts)}`);
  console.log('audit trail:');
  for (const a of brief.audit) console.log(`  ${a.at} ${a.event} ${a.packId ? a.packId.slice(0, 8) : '-'} by=${a.operator}`);
  console.log('ALL TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
