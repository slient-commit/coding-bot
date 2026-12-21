import { request } from 'node:https';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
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

  // Client identity: a .crt + .key pair (PEM) if given, else a .pfx bundle.
  const identity = r.keyPath
    ? { cert: readFileSync(r.certPath), key: readFileSync(r.keyPath) }
    : { pfx: readFileSync(r.certPath), passphrase: r.certPassword };

  // Trust the server cert via an explicit CA, else reuse the client .crt as the CA
  // (RavenDB often signs the server cert with the same certificate). .pfx can't be a CA.
  const ca = r.caPath ? readFileSync(r.caPath) : (r.keyPath ? readFileSync(r.certPath) : undefined);

  return new Promise((resolve, reject) => {
    const req = request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        ...identity,
        // RavenDB clusters use a private CA. Trust it via RAVENDB_CA_PATH (PEM), or set
        // RAVENDB_INSECURE=true to skip server verification (read-only tool on a trusted network).
        ca,
        rejectUnauthorized: !r.insecure,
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

// A RavenDB response "hit" = at least one document returned.
export function hasResults(parsed) {
  return Array.isArray(parsed?.Results) && parsed.Results.length > 0;
}

// One read call against a specific database.
function callForDb(cmd, arg, dbName) {
  const db = encodeURIComponent(dbName);
  if (cmd === 'get') return ravenRequest('GET', `/databases/${db}/docs?id=${encodeURIComponent(arg)}`);
  if (cmd === 'query') return ravenRequest('POST', `/databases/${db}/queries`, { Query: arg });
  return ravenRequest('GET', `/databases/${db}/collections/stats`); // collections
}

// Try databases in order: first "hit" wins; a missing/empty db falls through. Returns which db answered.
async function runFallback(dbs, cmd, arg, isHit) {
  const errors = [];
  let lastOk = null, lastDb = null;
  for (const dbName of dbs) {
    try {
      const raw = await callForDb(cmd, arg, dbName);
      let parsed; try { parsed = JSON.parse(raw); } catch { parsed = null; }
      if (isHit(parsed)) return { dbName, raw, empty: false };
      lastOk = raw; lastDb = dbName; // db exists but no match
    } catch (e) {
      errors.push(`${dbName}: ${e.message.split('\n')[0]}`);
    }
  }
  if (lastOk != null) return { dbName: lastDb, raw: lastOk, empty: true };
  throw new Error(`no result in any database (tried: ${dbs.join(', ')})\n${errors.join('\n')}`);
}

async function main() {
  // Pull out --db <name> from anywhere; the rest is: <cmd> [arg]
  const argv = process.argv.slice(2);
  let dbFlag;
  const i = argv.indexOf('--db');
  if (i !== -1) { dbFlag = argv[i + 1]; argv.splice(i, 2); }
  const [cmd, arg] = argv;

  if (!READ_COMMANDS.has(cmd)) {
    console.error(`refused: "${cmd || ''}" is not a read-only command. Allowed: ${[...READ_COMMANDS].join(', ')}`);
    process.exit(2);
  }
  if ((cmd === 'get' || cmd === 'query') && !arg) {
    console.error(`usage: raven ${cmd} "<${cmd === 'get' ? 'docId' : 'RQL'}>" [--db <DatabaseName>]`);
    process.exit(2);
  }

  // --db forces one database; otherwise search the configured list in order.
  const dbs = dbFlag ? [dbFlag] : config.ravendb?.databases || [];
  if (!dbs.length) {
    console.error('no database: pass --db <name> or set RAVENDB_DATABASE (comma-separated list)');
    process.exit(2);
  }
  const isHit = cmd === 'collections' ? () => true : hasResults; // collections: first db that responds

  try {
    const { dbName, raw, empty } = await runFallback(dbs, cmd, arg, isHit);
    console.log(`// database: ${dbName}${empty ? ' (no match — empty)' : ''}`);
    try { console.log(JSON.stringify(JSON.parse(raw), null, 2)); }
    catch { console.log(raw); }
  } catch (err) {
    console.error(err.message);
    if (/mac verify failure/i.test(err.message)) {
      console.error('hint: wrong PFX password. RavenDB client certs are usually password-less — ' +
        'leave RAVENDB_CERT_PASSWORD empty (or unset) unless you set one when exporting the cert.');
    }
    if (/unable to verify|self.signed|UNABLE_TO_VERIFY|DEPTH_ZERO/i.test(err.message)) {
      console.error('hint: cannot verify RavenDB\'s server certificate (private CA). Either set ' +
        'RAVENDB_CA_PATH to the cluster CA (PEM), or RAVENDB_INSECURE=true on a trusted network.');
    }
    process.exit(1);
  }
}

// Run only when invoked directly (not when imported, e.g. by tests for hasResults).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
