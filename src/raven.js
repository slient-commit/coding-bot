import { request } from 'node:https';
import { readFileSync } from 'node:fs';
import { config } from './config.js';

// Read-only RavenDB client over HTTPS + a PFX client certificate.
// The model calls this from its shell to inspect real data while coding/migrating.
// Only read verbs are exposed; anything else is refused (defense in depth — also give
// the certificate RavenDB read-only clearance).

const READ_COMMANDS = new Set(['get', 'query', 'collections']);

function ravenRequest(method, path, body) {
  const r = config.ravendb;
  if (!r) throw new Error('RavenDB not configured (set RAVENDB_URL / RAVENDB_CERT_PATH / RAVENDB_CERT_PASSWORD)');
  const url = new URL(r.url + path);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        pfx: readFileSync(r.certPath),
        passphrase: r.certPassword,
        headers: body ? { 'Content-Type': 'application/json' } : {},
      },
      res => {
        let data = '';
        res.on('data', d => (data += d));
        res.on('end', () =>
          res.statusCode < 400
            ? resolve(data)
            : reject(new Error(`RavenDB ${method} ${path} → ${res.statusCode} ${data}`)),
        );
      },
    );
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function db() {
  const name = config.ravendb?.database;
  if (!name) throw new Error('No database set (RAVENDB_DATABASE, or pass --db is not supported — set the env)');
  return encodeURIComponent(name);
}

// --- read-only operations ---
const ops = {
  // get <docId>
  get: id => ravenRequest('GET', `/databases/${db()}/docs?id=${encodeURIComponent(id)}`),
  // query "<RQL>"  (POST is a read in RavenDB's query API)
  query: rql => ravenRequest('POST', `/databases/${db()}/queries`, { Query: rql }),
  // collections — names + counts
  collections: () => ravenRequest('GET', `/databases/${db()}/collections/stats`),
};

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (!READ_COMMANDS.has(cmd)) {
    console.error(`refused: "${cmd || ''}" is not a read-only command. Allowed: ${[...READ_COMMANDS].join(', ')}`);
    process.exit(2);
  }
  if ((cmd === 'get' || cmd === 'query') && !arg) {
    console.error(`usage: raven ${cmd} "<${cmd === 'get' ? 'docId' : 'RQL'}>"`);
    process.exit(2);
  }
  try {
    const out = await ops[cmd](arg);
    // Pretty-print JSON when possible.
    try { console.log(JSON.stringify(JSON.parse(out), null, 2)); }
    catch { console.log(out); }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

main();
