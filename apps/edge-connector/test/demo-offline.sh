#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
name="edge-offline-$$"
stage=$(mktemp -d)
cleanup() {
  docker rm -f "$name-runner" "$name-api" "$name-db" "$name-redis" "$name-mqtt" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  if [[ -z "${EDGE_DEMO_IMAGE:-}" ]]; then docker image rm "$name" >/dev/null 2>&1 || true; fi
  rm -rf "$stage"
}
trap cleanup EXIT
mkdir -p "$stage/prisma"
while IFS= read -r file; do
  target="$stage/prisma/${file#apps/api/prisma/}"
  mkdir -p "$(dirname "$target")"
  cp "$file" "$target"
done < <(git ls-files 'apps/api/prisma/schema.prisma' 'apps/api/prisma/migrations/*.sql' 'apps/api/prisma/migrations/migration_lock.toml')
if [[ -z "${EDGE_DEMO_IMAGE:-}" ]]; then
  for file in package.json pnpm-lock.yaml pnpm-workspace.yaml apps/{api,device-simulator,edge-connector,web,mobile}/package.json packages/shared-types/package.json; do
    mkdir -p "$stage/build/$(dirname "$file")"
    cp "$file" "$stage/build/$file"
  done
  cp -R "$stage/prisma" "$stage/build/apps/api/prisma"
  cat > "$stage/build/Dockerfile" <<'DOCKERFILE'
FROM node:24-bookworm
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @societyos/api --filter @societyos/edge-connector --filter @societyos/device-simulator
RUN pnpm --filter @societyos/api exec prisma generate
DOCKERFILE
  docker build -t "$name" "$stage/build"
fi
demo_image=${EDGE_DEMO_IMAGE:-$name}
api_image=${EDGE_DEMO_API_IMAGE:-$demo_image}
root=$PWD
pnpm --filter @societyos/api build
docker network create "$name" >/dev/null
docker run -d --name "$name-db" --network "$name" -e POSTGRES_PASSWORD=demo -e POSTGRES_DB=societyos postgres:17-alpine >/dev/null
docker run -d --name "$name-redis" --network "$name" redis:7-alpine >/dev/null
printf '%s\n' 'listener 1883' 'allow_anonymous true' > "$stage/mosquitto.conf"
docker run -d --name "$name-mqtt" --network "$name" --network-alias edge-mqtt \
  -v "$stage/mosquitto.conf:/demo-mosquitto.conf:ro" eclipse-mosquitto:2 mosquitto -c /demo-mosquitto.conf >/dev/null

db() { docker exec -i "$name-db" psql -X -U postgres -d societyos -v ON_ERROR_STOP=1 "$@"; }
for i in {1..45}; do
  if db -Atc 'SELECT 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
db -Atc 'SELECT 1' >/dev/null
token=throwaway-edge-demo-device-token-2026
credential_key=throwaway-edge-demo-credential-key-2026
docker run -d --name "$name-api" --network "$name" -w /app/apps/api \
  -v "$root/apps/api/dist:/app/apps/api/dist:ro" -v "$stage/prisma:/app/apps/api/prisma:ro" \
  -e NODE_ENV=development -e "DATABASE_URL=postgresql://postgres:demo@$name-db:5432/societyos?schema=public" \
  -e "REDIS_URL=redis://$name-redis:6379" -e "MQTT_URL=mqtt://$name-mqtt:1883" \
  -e "CREDENTIAL_HMAC_KEY=$credential_key" -e PAYMENTS_MOCK_MODE=true \
  "$api_image" sh -c 'node_modules/.bin/prisma migrate deploy && exec node dist/main.js' >/dev/null
ready() {
  docker exec "$name-api" node -e 'fetch("http://127.0.0.1:4000/api/v1/readyz").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'
}
for i in {1..45}; do
  if ready >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! ready; then docker logs --tail 22 "$name-api"; exit 1; fi
read -r token_hash valid_hash expires_hash < <(node -e '
  const {createHash, createHmac} = require("node:crypto");
  const [token, key] = process.argv.slice(1);
  const hash = (pin) => createHmac("sha256", "v1:" + key).update(pin).digest("hex");
  console.log(createHash("sha256").update(token).digest("hex"), hash("112233"), hash("223344"));
' "$token" "$credential_key")
id=0a000000-0000-4000-8000-00000000000
expiry=$(db -Atq -v tok="$token_hash" -v good="$valid_hash" -v soon="$expires_hash" <<SQL
INSERT INTO "Society"(id,name,slug,"updatedAt") VALUES ('${id}4','Demo','demo',now());
INSERT INTO "User"(id,name,email,"passwordHash","updatedAt") VALUES ('${id}5','Demo','demo@example.invalid','unusable',now());
INSERT INTO "Building"(id,"societyId",name) VALUES ('${id}6','${id}4','Demo');
INSERT INTO "Flat"(id,"buildingId","flatNumber") VALUES ('${id}7','${id}6','1');
INSERT INTO "Visitor"(id,"societyId",name,category) VALUES ('${id}8','${id}4','Demo','FRIEND');
INSERT INTO "Device"(id,"societyId","deviceUid",name) VALUES ('${id}0','${id}4','edge-demo','Demo Edge');
INSERT INTO "DeviceCredential"(id,"deviceId","tokenHash","keyId") VALUES (gen_random_uuid(),'${id}0',:'tok','v1');
INSERT INTO "AccessPoint"(id,"societyId",name,type) VALUES ('${id}1','${id}4','Entry','DOOR_LOCK'), ('${id}2','${id}4','Exit A','DOOR_LOCK'), ('${id}3','${id}4','Exit B','DOOR_LOCK');
INSERT INTO "DeviceAccessPoint"(id,"deviceId","accessPointId") SELECT gen_random_uuid(),'${id}0',id FROM "AccessPoint";
INSERT INTO "VisitorPass"(id,"societyId","flatId","hostUserId","visitorId",status,category,"validFrom","validUntil")
  VALUES ('${id}9','${id}4','${id}7','${id}5','${id}8','ACTIVE','FRIEND',now()-interval '1 minute',now()+interval '1 hour'),
         ('${id}a','${id}4','${id}7','${id}5','${id}8','ACTIVE','FRIEND',now()-interval '1 minute',now()+interval '12 seconds');
INSERT INTO "VisitorPassAccessPoint"(id,"passId","accessPointId") SELECT gen_random_uuid(),id,'${id}1' FROM "VisitorPass";
INSERT INTO "VisitorPassCredential"(id,"passId",type,"credentialHash","keyId","societyId")
  VALUES (gen_random_uuid(),'${id}9','PIN',:'good','v1','${id}4'), (gen_random_uuid(),'${id}a','PIN',:'soon','v1','${id}4');
SELECT (extract(epoch from "validUntil") * 1000)::bigint FROM "VisitorPass" WHERE id = '${id}a';
SQL
)
docker run --rm --name "$name-runner" --network "$name" \
  -v "$root/apps/edge-connector/src:/app/apps/edge-connector/src:ro" \
  -v "$root/apps/device-simulator/src:/app/apps/device-simulator/src:ro" \
  -v "$root/apps/edge-connector/test/demo-offline.mjs:/app/demo.mjs:ro" \
  "$demo_image" node /app/demo.mjs "$name-api" "$token" "$credential_key" "$expiry"
actual=$(db -Atc "SELECT (SELECT count(*) FROM \"AccessEvent\" WHERE source = 'OFFLINE_EDGE_CONTROLLER'), (SELECT \"usedCount\" FROM \"VisitorPass\" WHERE id = '${id}9'), (SELECT count(*) FROM \"SecurityAlert\" WHERE type = 'OFFLINE_PASS_USE_CONFLICT')")
[[ "$actual" = '8|1|1' ]] || { echo "unexpected ledger/use/alert counts: $actual"; exit 1; }
echo 'PostgreSQL verified 8 access events, 1 pass redemption, and 1 use-conflict alert.'
