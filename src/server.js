// Web UI + JSON API. On a Sprite, register as service `http` on port 8080.
// Connectors: GITHUB_GATEWAY_URL (+GITHUB_REPO) enables live GitHub;
// BOX_GATEWAY_URL (+BOX_FOLDER_ID, BOX_UPLOAD_URL) enables Box — Box is
// optional and only enabled once its upload path is verified (see executors).
// FEED_URL adds the one live signal source; sample/ledger rows stay labeled.
// APPROVAL_TOKEN (env only, never hardcoded) gates approve/skip: the UI asks
// the owner for it and sends it + the pack contentHash with every approval.
// AUDIT_FILE: local append-only audit JSONL (default ./audit.jsonl).
const http = require('http');
const path = require('path');
const sample = require('../data/sample.json');
const { SampleProvider, LedgerProvider, JsonFeedProvider, mapDevpost } = require('./providers');
const { GitHubExecutor, BoxExecutor, MockGitHub, MockBox } = require('./executors');
const { RadarEngine } = require('./engine');

const ghLive = !!process.env.GITHUB_GATEWAY_URL;
const boxLive = !!process.env.BOX_GATEWAY_URL;
const providers = [];
if (process.env.FEED_URL) {
  const isDevpost = process.env.FEED_URL.includes('devpost.com/api/hackathons');
  providers.push(new JsonFeedProvider(isDevpost ? 'devpost-live' : 'live-feed', process.env.FEED_URL,
    isDevpost ? mapDevpost : (x => x))); // external rows sanitized in provider
}
providers.push(new SampleProvider(sample.competitions),
  new LedgerProvider('quota-ledger', sample.quotas),
  new LedgerProvider('deadline-ledger', sample.deadlines));

const engine = new RadarEngine({
  providers,
  github: ghLive ? new GitHubExecutor(process.env.GITHUB_GATEWAY_URL, process.env.GITHUB_REPO || '') : new MockGitHub(),
  // No Box gateway configured -> Box off (true downgrade), not a silent mock.
  // Mock Box only when explicitly requested for local demo: MOCK_BOX=1.
  box: boxLive
    ? new BoxExecutor(process.env.BOX_GATEWAY_URL, { folderId: process.env.BOX_FOLDER_ID || '0', uploadUrl: process.env.BOX_UPLOAD_URL || null })
    : (process.env.MOCK_BOX === '1' ? new MockBox() : null),
  approvalToken: process.env.APPROVAL_TOKEN || null,
  auditFile: process.env.AUDIT_FILE || path.join(__dirname, '..', 'audit.jsonl'),
});
const mode = { github: ghLive ? 'LIVE' : 'MOCK', box: boxLive ? 'LIVE' : (engine.box ? 'MOCK' : 'OFF (optional)'),
  liveFeed: !!process.env.FEED_URL, approvalTokenSet: !!process.env.APPROVAL_TOKEN };

const page = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Radar Agent</title>
<style>body{font-family:system-ui;background:#0b1020;color:#e8ecf8;margin:0;padding:20px}main{max-width:900px;margin:auto}
h1{font-size:30px;margin:0}.sub{color:#9fb0d8}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:16px 0}
.stat{background:#151b33;border:1px solid #2a3560;border-radius:12px;padding:12px}.stat b{font-size:26px;display:block}
.card{background:#151b33;border:1px solid #2a3560;border-radius:14px;padding:16px;margin:12px 0}
.badge{float:right;padding:2px 10px;border-radius:99px;background:#24305c;font-size:13px}
.verified{background:#14532d}.skipped{background:#4a2b2b}.failed{background:#7f1d1d}.partial{background:#713f12}
.src{padding:1px 8px;border-radius:99px;font-size:12px;background:#334155}.src.live{background:#14532d}.src.sample{background:#713f12}
button{background:#2563eb;color:#fff;border:0;border-radius:10px;padding:9px 16px;cursor:pointer;margin-right:8px}
button.skip{background:#334155}button:disabled{opacity:.5}pre{background:#0d1328;border-radius:12px;padding:14px;overflow:auto;font-size:13px}
a{color:#7dd3fc}.score{color:#fbbf24;font-weight:700}input{background:#0d1328;color:#e8ecf8;border:1px solid #2a3560;border-radius:8px;padding:8px}</style></head><body><main>
<h1>🛰️ Radar Agent</h1><p class="sub">Strategy agent with an approval gate: scans signals, judges by transparent rules (a design choice — no model is called), prepares a draft you can check, executes only after your approval, then verifies by reading back.
<span id="mode"></span></p>
<p><label>Owner approval token <input id="token" type="password" placeholder="required to approve"></label></p>
<div class="grid" id="stats"></div><div id="packs"></div>
<h2>Audit log (traceable, local-first)</h2><pre id="audit"></pre></main>
<script>
async function api(p,m,body){const r=await fetch(p,{method:m||'GET',headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined});return r.json();}
let packsById={};
async function act(id,what,btn){btn.disabled=true;const p=packsById[id];
 const r=await api('/api/packs/'+id+'/'+what,'POST',{token:token.value,hash:p?p.contentHash:null});
 if(r.error)alert(r.error);render();}
async function render(){const b=await api('/api/brief');packsById={};b.packs.forEach(p=>packsById[p.id]=p);
mode.textContent='· GitHub '+b.mode.github+' · Box '+b.mode.box+' · live feed '+(b.mode.liveFeed?'on':'off (sample/manual labeled)');
stats.innerHTML=Object.entries(b.counts).map(([k,v])=>'<div class=stat><b>'+v+'</b>'+k+'</div>').join('')
 +'<div class=stat><b>'+b.audit.length+'</b>audit events</div>';
packs.innerHTML=b.packs.map(p=>'<div class=card><span class="badge '+p.status+'">'+p.status+'</span>'
 +'<b>'+p.signal.title+'</b> <span class=score>score '+p.score+'</span> <span class="src '+p.signal.sourceType+'">'+p.signal.sourceType+'</span><br>'
 +p.signal.kind+' · deadline '+(p.signal.deadline||'n/a')+' · prize $'+(p.signal.prizeUsd||0)+' · source '+p.signal.source+'<br>'
 +'<span class=sub>'+p.action.summary+'</span><br>'
 +'<span class=sub>strategy ('+p.judgment.engine+'): '+p.judgment.rationale.join('; ')+'</span><br>'
 +(p.skipReasons.length?'filtered: '+p.skipReasons.join(', ')+'<br>':'')
 +(p.verification?'verification: '+JSON.stringify(p.verification.checks)+'<br>':'')
 +(p.auditBoxSync?'audit Box sync: '+p.auditBoxSync+'<br>':'')
 +(p.status==='pending'?'<button onclick="act(\\''+p.id+'\\',\\'approve-execute\\',this)">Approve & execute</button><button class=skip onclick="act(\\''+p.id+'\\',\\'skip\\',this)">Skip</button>':'')
 +((p.status==='partial'||p.status==='failed')?'<button onclick="act(\\''+p.id+'\\',\\'retry\\',this)">Retry failed steps</button>':'')
 +'</div>').join('');
audit.textContent=b.audit.map(a=>a.at+'  '+a.event+'  '+(a.operator||'')).join('\\n');}
render();
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(body); };
  const readBody = () => new Promise(resolve => {
    let d = ''; req.on('data', c => d += c); req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
  });
  try {
    if (req.url === '/') return send(200, page, 'text/html');
    if (req.url === '/health') return send(200, JSON.stringify({ ok: true, mode }));
    if (req.url === '/api/brief') return send(200, JSON.stringify({ ...engine.brief(), mode }));
    if (req.url === '/api/scan' && req.method === 'POST') {
      // Wake/scheduled scan (Sprites automation): creates packs only,
      // never executes — approval gate untouched.
      const before = engine.packs.size;
      await engine.scan();
      return send(200, JSON.stringify({ ok: true, packsBefore: before, packsAfter: engine.packs.size, counts: engine.brief().counts }));
    }
    const m = req.url.match(/^\/api\/packs\/([\w-]+)\/(approve-execute|skip|retry)$/);
    if (m && req.method === 'POST') {
      const { token, hash } = await readBody();
      let pack;
      if (m[2] === 'skip') pack = engine.skip(m[1], { token });
      else if (m[2] === 'retry') pack = await engine.execute(m[1]); // approval already bound; failed steps only
      else pack = await engine.execute(engine.approve(m[1], { token, hash }).id);
      return send(200, JSON.stringify(pack));
    }
    return send(404, JSON.stringify({ error: 'not found' }));
  } catch (e) { return send(400, JSON.stringify({ error: String(e.message || e) })); }
});

if (require.main === module) {
  engine.scan().then(() => server.listen(process.env.PORT || 8080,
    () => console.log(`radar-agent on :${process.env.PORT || 8080} mode=${JSON.stringify(mode)}`)));
}
module.exports = { server, engine, mode };
