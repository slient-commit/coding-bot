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

// Which database to hit: --db flag wins, else the optional RAVENDB_DATABASE default.
function db(name) {
  const chosen = name || config.ravendb?.database;
  if (!chosen) throw new Error('no database: pass --db <name> (or set RAVENDB_DATABASE)');
  return encodeURIComponent(chosen);
}

// --- read-only operations (each scoped to a database) ---
const ops = {
  // get <docId>
  get: (id, dbName) => ravenRequest('GET', `/databases/${db(dbName)}/docs?id=${encodeURIComponent(id)}`),
  // query "<RQL>"  (POST is a read in RavenDB's query API)
  query: (rql, dbName) => ravenRequest('POST', `/databases/${db(dbName)}/queries`, { Query: rql }),
  // collections — names + counts
  collections: (_arg, dbName) => ravenRequest('GET', `/databases/${db(dbName)}/collections/stats`),
};

async function main() {
  // Pull out --db <name> from anywhere; the rest is: <cmd> [arg]
  const argv = process.argv.slice(2);
  let dbName;
  const i = argv.indexOf('--db');
  if (i !== -1) { dbName = argv[i + 1]; argv.splice(i, 2); }
  const [cmd, arg] = argv;

  if (!READ_COMMANDS.has(cmd)) {
    console.error(`refused: "${cmd || ''}" is not a read-only command. Allowed: ${[...READ_COMMANDS].join(', ')}`);
    process.exit(2);
  }
  if ((cmd === 'get' || cmd === 'query') && !arg) {
    console.error(`usage: raven ${cmd} "<${cmd === 'get' ? 'docId' : 'RQL'}>" --db <DatabaseName>`);
    process.exit(2);
  }
  try {
    const out = await ops[cmd](arg, dbName);
    // Pretty-print JSON when possible.
    try { console.log(JSON.stringify(JSON.parse(out), null, 2)); }
    catch { console.log(out); }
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

main();
