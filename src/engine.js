// Engine: scan -> action packs -> owner approval gate -> execute -> read-back
// verification -> audit. Approval requires the owner token (env-injected,
// never hardcoded) AND the pack's contentHash, so approving A cannot run B.
// Execution is idempotent and resumable: state machine
// pending -> approved -> executing -> verified | partial | failed, per-step
// results persisted, retries touch failed steps only, double-clicks join the
// in-flight run. Audit is append-written locally FIRST (traceable, not
// "replayable"); the Box copy is a sync that may lag as 'pending'.
// Box is optional: with box=null the loop still closes on GitHub + local audit.
const fs = require('fs');
const crypto = require('crypto');
const { makeActionPack } = require('./model');
const { collect } = require('./providers');
const { issueTitle } = require('./executors');

function tokenOk(expected, given) {
  if (!expected || !given) return false;
  const a = Buffer.from(String(expected)), b = Buffer.from(String(given));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

class RadarEngine {
  // approvalToken: owner identity token, injected via env by server.js.
  // auditFile: local JSONL path, appended before any external sync.
  constructor({ providers, github, box = null, approvalToken = null, auditFile = null }) {
    this.providers = providers; this.github = github; this.box = box;
    this.approvalToken = approvalToken; this.auditFile = auditFile;
    this.packs = new Map(); this.audit = []; this.inflight = new Map();
  }
  // Every entry is traceable: input/hash/external id/timestamp/operator.
  log(event, pack, detail = {}, operator = 'agent') {
    const entry = {
      at: new Date().toISOString(), event, operator,
      packId: pack ? pack.id : null,
      idempotencyKey: pack ? pack.idempotencyKey : null,
      contentHash: pack ? pack.contentHash : null,
      input: detail.input || null, externalId: detail.externalId || null,
      detail,
    };
    this.audit.push(entry);
    if (this.auditFile) fs.appendFileSync(this.auditFile, JSON.stringify(entry) + '\n');
    return entry;
  }
  async scan(now = new Date()) {
    const { signals, errors } = await collect(this.providers);
    for (const e of errors) this.log('provider_error', null, e);
    const packs = signals.map(s => makeActionPack(s, now)).sort((a, b) => b.score - a.score);
    for (const p of packs) {
      const existing = [...this.packs.values()].find(x => x.idempotencyKey === p.idempotencyKey);
      if (existing) { this.log('signal_duplicate_skipped', existing, { title: p.signal.title }); continue; }
      this.packs.set(p.id, p);
      this.log(p.status === 'skipped' ? 'signal_filtered' : 'action_pack_created', p,
        { input: { title: p.signal.title, kind: p.signal.kind, source: p.signal.source, sourceType: p.signal.sourceType },
          score: p.score, judgment: p.judgment, skipReasons: p.skipReasons });
    }
    return packs;
  }
  approve(packId, { token, hash, by = 'owner' } = {}) {
    const p = this.mustGet(packId);
    if (!tokenOk(this.approvalToken, token)) {
      this.log('approval_rejected_token', p, {}, by);
      throw new Error('approval gate: invalid owner token');
    }
    if (hash !== p.contentHash) {
      this.log('approval_rejected_hash', p, { input: { givenHash: hash || null } }, by);
      throw new Error('approval gate: content hash mismatch (pack changed since review)');
    }
    if (p.status !== 'pending') throw new Error(`cannot approve pack in status ${p.status}`);
    p.status = 'approved';
    p.approval = { by, at: new Date().toISOString(), contentHash: p.contentHash };
    this.log('approved', p, { input: { contentHash: p.contentHash } }, by);
    return p;
  }
  skip(packId, { token, by = 'owner' } = {}) {
    const p = this.mustGet(packId);
    if (!tokenOk(this.approvalToken, token)) throw new Error('approval gate: invalid owner token');
    p.status = 'skipped'; this.log('skipped_by_owner', p, {}, by);
    return p;
  }
  // Double-click / concurrent-call guard: join the in-flight execution.
  execute(packId) {
    if (this.inflight.has(packId)) return this.inflight.get(packId);
    const run = this.executeOnce(packId).finally(() => this.inflight.delete(packId));
    this.inflight.set(packId, run);
    return run;
  }
  async executeOnce(packId) {
    const p = this.mustGet(packId);
    if (p.status === 'verified') return p; // idempotent: already done, no new external calls
    if (!['approved', 'partial', 'failed'].includes(p.status))
      throw new Error(`approval gate: pack is ${p.status}, not approved`);
    if (!p.approval || p.approval.contentHash !== p.contentHash)
      throw new Error('approval gate: approval not bound to current content hash');
    p.status = 'executing';
    this.log('execution_started', p, { input: { steps: p.action.steps } });
    for (const step of p.action.steps) {
      const prev = p.steps[step];
      if (prev && prev.status === 'done') continue; // retry touches failed steps only
      const attempts = (prev ? prev.attempts : 0) + 1;
      try {
        let result;
        if (step === 'github.create_issue') {
          result = await this.github.createIssue(p); // executor checks existing marker first
        } else if (step === 'box.upload_draft') {
          if (!this.box) { // true downgrade: Box off, GitHub + local audit still close the loop
            p.steps[step] = { status: 'skipped-optional', attempts, at: new Date().toISOString() };
            this.log('step_skipped_box_optional_off', p, { input: { step } });
            continue;
          }
          result = await this.box.uploadText(p.deliverable.filename, p.deliverable.markdown);
        } else throw new Error(`unknown step ${step}`);
        p.steps[step] = { status: 'done', attempts, result, at: new Date().toISOString() };
        this.log('step_executed', p, { input: { step }, externalId: result.issueNumber || result.fileId, detail: { step, result } });
      } catch (e) {
        p.steps[step] = { status: 'failed', attempts, error: String(e.message || e), at: new Date().toISOString() };
        this.log('step_failed', p, { input: { step }, detail: { step, error: p.steps[step].error } });
      }
    }
    const done = p.action.steps.filter(s => ['done', 'skipped-optional'].includes(p.steps[s].status));
    const failed = p.action.steps.filter(s => p.steps[s].status === 'failed');
    p.execution = { at: new Date().toISOString(), steps: p.steps };
    if (failed.length && done.length) p.status = 'partial';
    else if (failed.length) p.status = 'failed';
    else {
      // Read-back verification with field-level comparison, not mere existence.
      const checks = {};
      const gh = p.steps['github.create_issue'];
      if (gh && gh.status === 'done') {
        const v = await this.github.verifyIssue(gh.result.issueNumber);
        checks.github = { ...v, titleMatch: v.title === issueTitle(p),
          markerMatch: (v.body || '').includes(`radar-idempotency:${p.idempotencyKey}`),
          checklistMatch: (v.body || '').includes('## Checklist') };
        checks.github.ok = v.exists && checks.github.titleMatch && checks.github.markerMatch && checks.github.checklistMatch;
      }
      const bx = p.steps['box.upload_draft'];
      if (bx && bx.status === 'done') {
        const v = await this.box.verifyFile(bx.result.fileId);
        checks.box = { ...v, nameMatch: v.name === bx.result.fileName,
          sha1Match: v.sha1 ? v.sha1 === bx.result.sha1 : null,
          sizeMatch: v.size === bx.result.size };
        checks.box.ok = v.exists && checks.box.nameMatch && (checks.box.sha1Match ?? checks.box.sizeMatch);
      }
      const ok = Object.values(checks).every(c => c.ok);
      p.verification = { at: new Date().toISOString(), checks, ok };
      p.status = ok ? 'verified' : 'failed';
      this.log(ok ? 'verified' : 'verification_failed', p, { detail: checks });
    }
    if (p.status === 'partial' || p.status === 'failed')
      this.log(p.status === 'partial' ? 'execution_partial' : 'execution_failed', p,
        { detail: { failedSteps: failed, doneSteps: done } });
    await this.syncAuditToBox(p);
    return p;
  }
  // Local audit already landed (append write in log()). Box copy may lag.
  async syncAuditToBox(p) {
    if (!this.box) { p.auditBoxSync = 'optional-off'; return; }
    try {
      const r = await this.box.uploadJson(`radar-audit-${p.idempotencyKey}.json`,
        this.audit.filter(a => a.packId === p.id));
      p.auditBoxSync = 'synced';
      this.log('audit_synced_to_box', p, { externalId: r.fileId });
    } catch (e) {
      p.auditBoxSync = 'pending';
      this.log('audit_box_sync_pending', p, { detail: { error: String(e.message || e) } });
    }
  }
  mustGet(id) { const p = this.packs.get(id); if (!p) throw new Error(`unknown pack ${id}`); return p; }
  brief() {
    const packs = [...this.packs.values()].sort((a, b) => b.score - a.score);
    return {
      generatedAt: new Date().toISOString(),
      counts: packs.reduce((m, p) => ((m[p.status] = (m[p.status] || 0) + 1), m), {}),
      boxOptionalOff: !this.box,
      packs, audit: this.audit,
    };
  }
}
module.exports = { RadarEngine, tokenOk };
