// Executors: the only code that touches the outside world, and only after
// owner approval. On a Sprite these call the Sprites connector gateway
// (http://sprite.internal/v1/gateway/<provider>/<connection_id>/<path>);
// the credential stays in Fly's gateway and never enters the Sprite.
// Box is OPTIONAL: if its connector path cannot be verified on day one,
// the engine runs GitHub + local audit only (see engine.js), no fake fallback.
const crypto = require('crypto');
const { countdown } = require('./model');

function sha1(s) { return crypto.createHash('sha1').update(s).digest('hex'); }
// Unique suffix so re-uploads never collide with an existing Box name (409).
function uniqueName(name) {
  const dot = name.lastIndexOf('.');
  const suffix = `-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  return dot > 0 ? name.slice(0, dot) + suffix + name.slice(dot) : name + suffix;
}

class GatewayClient {
  constructor(baseUrl) { this.baseUrl = baseUrl.replace(/\/$/, ''); }
  async call(method, path, body) {
    const r = await fetch(this.baseUrl + path, {
      method,
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'radar-agent' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error(`gateway ${method} ${path} -> ${r.status}`);
    return r.json();
  }
  async callForm(url, form) {
    const r = await fetch(url, { method: 'POST', headers: { accept: 'application/json', 'user-agent': 'radar-agent' }, body: form });
    if (!r.ok) throw new Error(`gateway POST ${url} -> ${r.status}`);
    return r.json();
  }
}

function issueTitle(pack) { return `[radar] ${pack.signal.title}`; }
function issueBody(pack) {
  const s = pack.signal;
  return [
    `<!-- radar-idempotency:${pack.idempotencyKey} -->`,
    `**Kind:** ${s.kind}`, `**Source:** ${s.source} ${s.url || ''} (${s.sourceType})`,
    `**Countdown:** ${countdown(s)}`, `**Prize:** $${s.prizeUsd || 0}`,
    `**Strategy (${pack.judgment.engine}, score ${pack.score}):** ${pack.judgment.rationale.join('; ')}`,
    `Rule-based strategy judgment is a design choice (transparent, reproducible); no model is called. Execution required owner approval bound to the pack content hash.`,
    `**Proposed action:** ${pack.action.summary}`,
    `**Owner-only steps (never automated):** ${pack.action.ownerOnly.join(', ')}`,
    '', '## Checklist', ...pack.deliverable.checklist, '', s.detail || '',
  ].join('\n');
}

class GitHubExecutor {
  // gatewayBaseUrl e.g. http://sprite.internal/v1/gateway/github/<connection_id>
  constructor(gatewayBaseUrl, repo) { this.gw = new GatewayClient(gatewayBaseUrl); this.repo = repo; }
  // Idempotency: find an existing issue carrying this pack's marker first.
  async findExisting(pack) {
    const q = encodeURIComponent(`repo:${this.repo} "radar-idempotency:${pack.idempotencyKey}"`);
    const res = await this.gw.call('GET', `/search/issues?q=${q}`);
    const hit = (res.items || [])[0];
    return hit ? { issueNumber: hit.number, issueUrl: hit.html_url, reused: true } : null;
  }
  async createIssue(pack) {
    const existing = await this.findExisting(pack);
    if (existing) return existing;
    const issue = await this.gw.call('POST', `/repos/${this.repo}/issues`, {
      title: issueTitle(pack), body: issueBody(pack), labels: ['radar', pack.signal.kind],
    });
    return { issueNumber: issue.number, issueUrl: issue.html_url, reused: false };
  }
  async verifyIssue(number) {
    const issue = await this.gw.call('GET', `/repos/${this.repo}/issues/${number}`);
    return { exists: !!issue.number, state: issue.state, title: issue.title, body: issue.body || '' };
  }
}

class BoxExecutor {
  // Box upload is NOT the plain API host: real uploads go to a separate upload
  // domain (upload.box.com) at /api/2.0/files/content as multipart, and the
  // `attributes` part MUST precede the `file` part or Box returns 400.
  // Whether the Sprites gateway forwards to the upload domain is UNVERIFIED:
  // uploadUrl is fully configurable (BOX_UPLOAD_URL) and must be proven on
  // connect day via Gateway Playground / `sprite-env connectors find box`
  // (parent folder id + name-conflict behavior included). If it cannot be
  // proven, Box is switched off entirely (engine treats it as optional).
  constructor(gatewayBaseUrl, { folderId = '0', uploadUrl = null } = {}) {
    this.gw = new GatewayClient(gatewayBaseUrl);
    this.folderId = folderId;
    this.uploadUrl = uploadUrl || `${this.gw.baseUrl}/api/2.0/files/content`;
  }
  async uploadText(name, text) {
    const finalName = uniqueName(name);
    const form = new FormData();
    // Order matters: attributes first, file second.
    form.append('attributes', JSON.stringify({ name: finalName, parent: { id: this.folderId } }));
    form.append('file', new Blob([text], { type: 'text/plain' }), finalName);
    const file = await this.gw.callForm(this.uploadUrl, form);
    const entry = (file.entries && file.entries[0]) || file;
    return { fileId: entry.id, fileName: entry.name || finalName, sha1: sha1(text), size: Buffer.byteLength(text) };
  }
  async uploadJson(name, obj) { return this.uploadText(name, JSON.stringify(obj, null, 2)); }
  async verifyFile(fileId) {
    const f = await this.gw.call('GET', `/2.0/files/${fileId}`);
    return { exists: !!f.id, name: f.name, size: f.size, sha1: f.sha1 || null };
  }
}

// Mocks: same interface, in-memory, used until connectors are wired.
// failNextBoxUploads lets tests exercise partial failure + retry.
class MockGitHub {
  constructor() { this.issues = new Map(); this.n = 0; this.createCalls = 0; }
  async findExisting(pack) {
    for (const i of this.issues.values())
      if (i.body.includes(`radar-idempotency:${pack.idempotencyKey}`))
        return { issueNumber: i.number, issueUrl: `mock://github/issues/${i.number}`, reused: true };
    return null;
  }
  async createIssue(pack) {
    const existing = await this.findExisting(pack);
    if (existing) return existing;
    this.createCalls++;
    const number = ++this.n;
    this.issues.set(number, { number, title: issueTitle(pack), body: issueBody(pack), state: 'open' });
    return { issueNumber: number, issueUrl: `mock://github/issues/${number}`, reused: false };
  }
  async verifyIssue(number) {
    const i = this.issues.get(number);
    return { exists: !!i, state: i && i.state, title: i && i.title, body: (i && i.body) || '' };
  }
}
class MockBox {
  constructor() { this.files = new Map(); this.n = 0; this.failNextUploads = 0; }
  async uploadText(name, text) {
    if (this.failNextUploads > 0) { this.failNextUploads--; throw new Error('mock box upload failed (injected)'); }
    const finalName = uniqueName(name);
    const id = `mock-box-${++this.n}`;
    const rec = { id, name: finalName, size: Buffer.byteLength(text), sha1: sha1(text) };
    this.files.set(id, rec);
    return { fileId: id, fileName: finalName, sha1: rec.sha1, size: rec.size };
  }
  async uploadJson(name, obj) { return this.uploadText(name, JSON.stringify(obj, null, 2)); }
  async verifyFile(fileId) {
    const f = this.files.get(fileId);
    return { exists: !!f, name: f && f.name, size: f && f.size, sha1: f && f.sha1 };
  }
}

module.exports = { GatewayClient, GitHubExecutor, BoxExecutor, MockGitHub, MockBox, issueTitle, issueBody, uniqueName, sha1 };
