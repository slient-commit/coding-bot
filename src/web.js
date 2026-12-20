import { createServer } from 'node:http';
import { openDb } from './logger.js';

// Read-only tool: only needs the DB path + bind address, not the bot's secrets.
const dbPath = process.env.LOG_DB_PATH || './data/coding-bot.db';
const host = process.env.LOG_WEB_HOST || '127.0.0.1';
const port = Number(process.env.LOG_WEB_PORT || 8787);
const db = openDb(dbPath);

function sinceToIso(s) {
  if (!s) return null;
  const m = String(s).match(/^(\d+)([mhd])$/);
  if (!m) return s;
  const ms = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]] * Number(m[1]);
  return new Date(Date.now() - ms).toISOString();
}

function queryEvents(q) {
  const where = [], params = [];
  if (q.ref) { where.push('ref = ?'); params.push(q.ref); }
  if (q.repo) { where.push('repo = ?'); params.push(q.repo); }
  if (q.level) { where.push('level = ?'); params.push(q.level); }
  if (q.phase) { where.push('phase = ?'); params.push(q.phase); }
  const since = sinceToIso(q.since);
  if (since) { where.push('ts >= ?'); params.push(since); }
  const limit = Math.min(Number(q.limit) || 200, 1000);
  const sql =
    `SELECT ts, level, ref, repo, phase, message, detail FROM events` +
    (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
    ` ORDER BY id DESC LIMIT ${limit}`;
  return db.prepare(sql).all(...params);
}

// ponytail: single inline page, no build step, no framework — it's a log table
const PAGE = `<!doctype html><meta charset=utf-8><title>coding-bot logs</title>
<style>
body{font:13px/1.4 system-ui,monospace;margin:1rem;background:#111;color:#ddd}
form{margin-bottom:1rem}input{background:#222;color:#ddd;border:1px solid #444;padding:4px;margin-right:6px}
button{padding:4px 10px}table{border-collapse:collapse;width:100%}
td,th{padding:3px 8px;border-bottom:1px solid #333;text-align:left;vertical-align:top}
.error{color:#f66}.warn{color:#fc6}.ref{color:#6cf}pre{margin:0;white-space:pre-wrap;color:#999}
</style>
<h3>coding-bot logs</h3>
<form onsubmit="load();return false">
 <input name=ref placeholder=ticket/ref><input name=repo placeholder=repo>
 <input name=since placeholder="since (1h/30m/1d)" value=24h>
 <input name=level placeholder=level><button>filter</button>
</form>
<table><thead><tr><th>time<th>level<th>ref<th>repo<th>phase<th>message</tr></thead><tbody id=rows></tbody></table>
<script>
async function load(){
 const f=document.forms[0],p=new URLSearchParams();
 for(const k of['ref','repo','since','level'])if(f[k].value)p.set(k,f[k].value);
 const rows=await(await fetch('/api/events?'+p)).json();
 document.getElementById('rows').innerHTML=rows.map(r=>{
  let d='';try{const o=JSON.parse(r.detail||'{}');if(Object.keys(o).length)d='<tr><td colspan=6><pre>'+esc(JSON.stringify(o,null,1))+'</pre></td></tr>'}catch{}
  return '<tr class='+r.level+'><td>'+r.ts+'<td>'+r.level+'<td class=ref>'+(r.ref||'')+'<td>'+(r.repo||'')+'<td>'+(r.phase||'')+'<td>'+esc(r.message||'')+'</tr>'+d;
 }).join('');
}
function esc(s){return s.replace(/[<>&]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]))}
load();
</script>`;

createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/events') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(queryEvents(Object.fromEntries(url.searchParams))));
  } else {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(PAGE);
  }
}).listen(port, host, () => {
  console.log(`log viewer on http://${host}:${port} (localhost only)`);
});
