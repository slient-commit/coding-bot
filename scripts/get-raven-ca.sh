#!/usr/bin/env bash
# Fetch RavenDB's server certificate chain and save it as a PEM you can point
# RAVENDB_CA_PATH at. Run it anywhere that can reach the RavenDB host.
#
#   ./get-raven-ca.sh https://your-raven-host[:port]  [out.pem]
#
# Then in .env:  RAVENDB_CA_PATH=/opt/coding-bot/secrets/raven-ca.pem
set -euo pipefail

url="${1:?usage: get-raven-ca.sh <https://raven-host[:port]> [out.pem]}"
out="${2:-raven-ca.pem}"

hostport="${url#https://}"; hostport="${hostport#http://}"; hostport="${hostport%%/*}"
host="${hostport%%:*}"
port="${hostport##*:}"; [ "$port" = "$host" ] && port=443

echo "fetching certificate chain from $host:$port ..."
openssl s_client -connect "$host:$port" -servername "$host" -showcerts </dev/null 2>/dev/null \
  | awk '/-----BEGIN CERTIFICATE-----/{p=1} p{print} /-----END CERTIFICATE-----/{p=0}' \
  > "$out"

if [ ! -s "$out" ]; then
  echo "error: no certificates returned (wrong host/port, or TLS handshake failed)" >&2
  rm -f "$out"; exit 1
fi

echo "saved $(grep -c 'BEGIN CERTIFICATE' "$out") certificate(s) to: $out"
echo "copy it to the server and set RAVENDB_CA_PATH to its path."
