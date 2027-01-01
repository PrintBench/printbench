#!/bin/sh
set -eu
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=127.0.0.1' \
  -addext 'subjectAltName=IP:127.0.0.1' -keyout "$fixture/key.pem" -out "$fixture/cert.pem" 2>/dev/null
# The private parent directory stays accessible only to this CI user.
chmod 644 "$fixture/key.pem"
docker run --rm --network none --entrypoint node \
  -v "$fixture/key.pem:/fixture/key.pem:ro" -v "$fixture/cert.pem:/fixture/cert.pem:ro" \
  -v "$PWD/scripts/verify-agent.mjs:/fixture/verify-agent.mjs:ro" "$1" /fixture/verify-agent.mjs
