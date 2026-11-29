#!/usr/bin/env sh
set -eu
umask 077

# Usage: sh infrastructure/scripts/generate-mqtt-dev-certificates.sh [new-directory]
broker_dir=$(CDPATH= cd -- "$(dirname -- "$0")/../docker/mosquitto" && pwd)
output="${1:-$broker_dir/tls-dev}"
mkdir -- "$output"
trap 'rm -rf -- "$output"' EXIT

cat > "$output/openssl.cnf" <<'OPENSSL'
[req]
distinguished_name = subject

[subject]

[ca]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash

[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost,DNS:mosquitto,IP:127.0.0.1,IP:::1
OPENSSL

openssl genrsa -out "$output/ca.key" 2048
openssl req -new -x509 -sha256 -days 7 -key "$output/ca.key" \
  -subj '/CN=SocietyOS MQTT development CA' -config "$output/openssl.cnf" -extensions ca \
  -out "$output/ca.crt"
openssl genrsa -out "$output/server.key" 2048
openssl req -new -sha256 -key "$output/server.key" -subj '/CN=localhost' \
  -config "$output/openssl.cnf" -out "$output/server.csr"
openssl x509 -req -sha256 -days 7 -in "$output/server.csr" \
  -CA "$output/ca.crt" -CAkey "$output/ca.key" -CAcreateserial \
  -extfile "$output/openssl.cnf" -extensions server -out "$output/server.crt"

chmod 644 "$output/ca.crt" "$output/server.crt"
rm -f -- "$output/ca.key" "$output/ca.srl" "$output/server.csr" "$output/openssl.cnf"
trap - EXIT
printf 'Created local MQTT certificates in %s\n' "$output"
