<div align="center">

<img src="apps/web/public/icons/icon.svg" width="92" alt="SocietyOS gate and shield mark" />

<h1>SocietyOS</h1>

<p><strong>Residential society management and gate access control,<br />in one auditable system.</strong></p>

<p><sub>Every arrival accounted for — from the resident's invitation to the controller's acknowledgement.</sub></p>

[![CI](https://github.com/underratedgitter/SocietyOS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/underratedgitter/SocietyOS/actions/workflows/ci.yml)
![Version](https://img.shields.io/badge/version-1.0.0-e5a33c?style=flat-square&labelColor=0d2a24)
![License](https://img.shields.io/badge/license-proprietary-b84737?style=flat-square&labelColor=0d2a24)
![Node](https://img.shields.io/badge/node-22%2B-2d7a61?style=flat-square&labelColor=0d2a24)
![pnpm](https://img.shields.io/badge/pnpm-12.15-e5a33c?style=flat-square&labelColor=0d2a24)

[Product](#product) · [Architecture](#architecture) · [Quick start](#quick-start) · [Demo accounts](#demo-accounts) · [Documentation](#documentation)

</div>

<img src="docs/assets/screenshots/login.jpg" alt="SocietyOS sign-in: 'Every arrival, accounted for.'" width="100%" />

SocietyOS is a multi-tenant platform for gated residential communities. Residents issue time-limited visitor passes as a six-digit PIN or a high-entropy QR token. Guards, a full-screen kiosk, virtual controllers and biometric terminals verify those credentials server-side. Every decision lands in an append-only access log, and every gate command is signed.

It ships as a pnpm workspace: a Next.js web app, a NestJS modular monolith, an Expo mobile app, an on-premise edge connector for vendor biometric software, and a device simulator that speaks the real controller protocol.

## Product

**One system, four vantage points.** The platform operator onboards a society; the administrator runs the estate; the resident manages arrivals and community life; the guard sees the gate.

| Gate & access | Community & billing |
| --- | --- |
| **Visitor passes** — PIN or QR, arrival windows, gate scoping, per-pass use limits and revocable credentials. <br /><br />**Approval policy** — per-category rules. Deliveries and cabs can require resident approval before credentials are minted. <br /><br />**Atomic redemption** — the pass is consumed inside the database transaction that records the decision. Concurrent scans cannot double-spend. <br /><br />**Signed gate commands** — HMAC-signed, nonce-bound, 30-second commands over MQTT, with signed acknowledgements and gate state.<br /><br />**Offline edge control** — the connector keeps a bounded, encrypted snapshot: exit fails safe, entry fails secure, emergency egress latches until reset. | **Notice board** — society and building announcements, with resident privacy acknowledgement. <br /><br />**Helpdesk & maintenance** — resident tickets with admin triage and status history. <br /><br />**Amenities** — bookable shared spaces with capacity and time-slot rules. <br /><br />**Polls** — single or multiple choice, society / building / owners audiences, one editable ballot per resident. <br /><br />**Expenses & dues** — expense ledger with category totals and CSV export; maintenance invoices settled online or recorded manually. <br /><br />**Relatives & frequent visitors** — a resident directory for one-click pass issuance. |

**Built for the realities of a gate.** A guard console that also works as a kiosk. A mobile app for residents. A device API for controllers that were never designed to talk to the cloud. And an edge connector for biometric software that only speaks to a local database.

## A look inside

<table>
  <tr>
    <td width="50%"><a href="docs/assets/screenshots/admin.jpg"><img src="docs/assets/screenshots/admin.jpg" alt="Admin command view with live gate state, pass stats and approval queue" /></a></td>
    <td width="50%"><a href="docs/assets/screenshots/resident.jpg"><img src="docs/assets/screenshots/resident.jpg" alt="Resident visitors workspace with active, upcoming and archived passes" /></a></td>
  </tr>
  <tr>
    <td align="center"><sub><strong>Admin command view</strong> — gate health, throughput and the approval queue</sub></td>
    <td align="center"><sub><strong>Resident workspace</strong> — invite, approve and revoke from one ledger</sub></td>
  </tr>
  <tr>
    <td width="50%"><a href="docs/assets/screenshots/guard.jpg"><img src="docs/assets/screenshots/guard.jpg" alt="Guard console with gate visualization, credential verification and controller telemetry" /></a></td>
    <td width="50%"><a href="docs/assets/screenshots/kiosk.jpg"><img src="docs/assets/screenshots/kiosk.jpg" alt="Full-screen gate kiosk with PIN keypad and gate visualizer" /></a></td>
  </tr>
  <tr>
    <td align="center"><sub><strong>Guard console</strong> — verify, watch the barrier, clear the queue</sub></td>
    <td align="center"><sub><strong>Gate kiosk</strong> — PIN, QR, biometric, built for a full-screen terminal</sub></td>
  </tr>
</table>

### Resident mobile app

The Expo app uses the same API as the web workspace, built for a phone at the gate.

<table align="center">
  <tr>
    <td align="center" width="33%"><a href="docs/assets/screenshots/mobile-login.jpg"><img src="docs/assets/screenshots/mobile-login.jpg" width="250" alt="SocietyOS mobile sign-in with demo resident logins" /></a></td>
    <td align="center" width="33%"><a href="docs/assets/screenshots/mobile-home.jpg"><img src="docs/assets/screenshots/mobile-home.jpg" width="250" alt="Mobile passes screen with stats, current pass and a quick register action" /></a></td>
    <td align="center" width="33%"><a href="docs/assets/screenshots/mobile-relatives.jpg"><img src="docs/assets/screenshots/mobile-relatives.jpg" width="250" alt="Mobile relatives directory with saved family members and one-tap pass issuance" /></a></td>
  </tr>
  <tr>
    <td align="center"><sub><strong>Sign in</strong> — one-tap demo residents in development</sub></td>
    <td align="center"><sub><strong>Passes</strong> — live gate state and the next arrival</sub></td>
    <td align="center"><sub><strong>Relatives</strong> — saved visitors, instant PINs</sub></td>
  </tr>
</table>

## Architecture

```mermaid
flowchart LR
  W["Web app<br/>admin · resident · guard · kiosk"] --> N["Next.js<br/>same-origin proxy"]
  M["Expo mobile"] --> A["NestJS API<br/>policy · access engine"]
  N --> A
  E["Edge connector"] --> A
  T["Biometric terminals<br/>ADMS · ISAPI · HTTP"] --> A
  A --> P[("PostgreSQL<br/>system of record")]
  A --> R[("Redis<br/>rate limits")]
  A --> Q{{"Mosquitto<br/>signed commands"}}
  Q --> G["Gate controllers"]
  C["Vendor software<br/>ZKBioTime · eSSL · BioStar 2"] --> E

  classDef core fill:#0d2a24,stroke:#3cd09a,color:#f9fbf7;
  classDef store fill:#f7e7c5,stroke:#c8831f,color:#3a2503;
  classDef edge fill:#dcece3,stroke:#2d7a61,color:#0d2a24;
  class A core;
  class P,R store;
  class E edge;
```

- **PostgreSQL is the only source of truth.** MQTT carries commands, never decisions. Redis backs rate limiting and can be lost; the API falls back to an in-memory limiter.
- **Credentials are stored as keyed HMAC-SHA256 hashes.** The plaintext PIN or QR token appears exactly once, in the issuance response.
- **Redemption is a conditional `UPDATE ... WHERE usedCount < maxUses`** inside the transaction that writes the access event. This is the anti-double-spend boundary, not an application-level check.
- **Tenant isolation is enforced twice.** Service-level scoping and PostgreSQL row-level security across 38 tenant tables, with the API connecting as a non-owner role.
- **Gate commands are HMAC-signed and short-lived.** A failed MQTT dispatch expires the command and compensates the pass, so a delivery failure does not burn a visit.

[Read the architecture →](docs/ARCHITECTURE.md) · [Row-level security →](docs/RLS.md) · [Edge offline design →](docs/EDGE_OFFLINE.md)

## Quick start

**Prerequisites:** Node.js 22+, pnpm 12.15 (`corepack enable`), Docker Desktop.

Docker Desktop must be running. One command checks your machine, creates the env files, starts the infrastructure, installs dependencies, applies migrations and seeds the demo data. It is safe to re-run:

```bash
pnpm dev:setup
pnpm dev:api     # terminal 1
pnpm dev:web     # terminal 2
```

`pnpm dev:setup` also creates the non-owner `societyos_app` role that [row-level security](docs/RLS.md) applies to (development password `societyos_app`). The API keeps connecting as the owner until you set `DATABASE_URL` to that role.

`pnpm preflight` runs only the checks (Node, pnpm, Docker daemon, busy ports, env files) and prints a fix for each problem. To run the steps yourself instead:

```bash
# 1. Start PostgreSQL, Redis and Mosquitto, and wait until they are healthy
docker compose up -d --wait

# 2. Environment
cp .env.example .env                   # Compose + web
cp .env.example apps/api/.env          # Prisma CLI + API

# 3. Dependencies, schema and demo data
pnpm install
pnpm --filter @societyos/api db:generate
pnpm --filter @societyos/api db:deploy
printf 'societyos_app\n' | COMPOSE_FILE=docker-compose.yml sh infrastructure/scripts/setup-postgres-app-role.sh   # RLS app role
pnpm db:seed

# 4. Run the API and web app in separate terminals
pnpm dev:api
pnpm dev:web
```

Open **<http://localhost:3000>** and sign in as `admin.a@societyos.dev` (see [Demo accounts](#demo-accounts)). Swagger lives at <http://localhost:4000/api/docs>; liveness at `/api/v1/healthz`, readiness at `/api/v1/readyz`.

**First five minutes.** Sign in as the Palm Grove admin and scan the command view, enroll an authenticator app when prompted, then open `/kiosk` and enter PIN `123456` to verify the seeded pass. Sign in as `resident.a1@societyos.dev` to issue a pass of your own.

| Symptom | Fix |
| --- | --- |
| `Cannot connect to the Docker daemon` | Start Docker Desktop, then re-run `pnpm dev:setup`. |
| `port is already allocated` for 5432, 6379 or 1883 | Another service owns the port. Find it with `lsof -nP -iTCP:5432 -sTCP:LISTEN` and stop it. |
| `DATABASE_URL is required` | The API environment file is missing. Run `cp .env.example apps/api/.env`. |
| Prisma cannot reach the database | Run `docker compose ps`; all three services should be `healthy`. |

The seed is idempotent. It refreshes the demo tenants, people, structure, pass fixtures and device credentials on every run, so rehearsals start from the same state. It prints the simulator token and command secret at the end.

| Surface | Path |
| --- | --- |
| Platform operator console | `/platform` |
| Society admin console | `/admin` |
| Resident workspace | `/resident` |
| Guard console | `/guard` |
| Gate kiosk | `/kiosk` |
| Public visitor self-registration | `/visitor-register` |
| Resident registration | `/register` |
| Public pass viewer | `/p/[passId]` |

> Demo seed data is for local and CI use only. The API refuses to run the seed in production.

### Virtual gate controller

The simulator authenticates as a real device, discovers its gates, sends heartbeats, receives signed commands, moves the barrier and acknowledges with a signed message.

```bash
DEVICE_TOKEN=sos_dev_demo_simulator_token_a_change_me_2026 \
COMMAND_SECRET=demo-command-secret-a-change-me-2026 \
API_URL=http://localhost:4000 MQTT_URL=mqtt://localhost:1883 \
pnpm dev:simulator
```

```text
sim> pin 123456
sim> qr demo-qr-token-a1
sim> state
sim> offline
sim> sync
```

`pin 123456` hits the device-authenticated verification endpoint. A valid pass causes the API to publish a signed `OPEN` command, which the simulator executes. A second use exhausts the seeded two-entry pass. Rotate credentials in **Gates & devices** and restart the simulator with the new values.

## Demo accounts

| Role | Email | Password |
| --- | --- | --- |
| Platform operator | `platform@societyos.dev` | `Platform#2026` |
| Palm Grove admin | `admin.a@societyos.dev` | `AdminA#2026` |
| Harbour admin | `admin.b@societyos.dev` | `AdminB#2026` |
| Palm Grove guard | `guard.a@societyos.dev` | `GuardA#2026` |
| Palm Grove resident | `resident.a1@societyos.dev` | `Society#2026` |
| Harbour resident | `resident.b1@societyos.dev` | `Society#2026` |

Privileged accounts enroll TOTP two-step verification on first sign-in. Use any authenticator app.

**Palm Grove visitor fixtures:** `123456` is active with two entries; `222222` is a delivery awaiting approval; `654321` belongs to Harbour. Negative fixtures: `333333` expired, `444444` revoked, `555555` exhausted.

## What's inside

| Area | Highlights |
| --- | --- |
| **Identity & access** | Cookie sessions with rotating refresh tokens · CSRF origin checks · bcrypt + forced password rotation · TOTP for privileged roles · optional OIDC with PKCE and verified email · cross-society isolation |
| **Gate control** | Device bearer credentials · HMAC-signed commands over MQTT with per-topic ACLs · signed acks · gate visualizer · emergency egress · obstruction and fault states · offline cache and journal replay |
| **Biometrics** | ZKTeco / eSSL ADMS · Hikvision ISAPI push · Dahua HTTP push · generic signed webhook · edge connector for SQL sources (MSSQL, MySQL, PostgreSQL) and BioStar 2 REST |
| **Resident life** | Visitor passes · relatives & frequent visitors · notices · helpdesk · amenities · polls · expenses · dues and online payment |
| **Administration** | Society onboarding · buildings and flats · residents and staff · access points and devices · visitor policy · audit log · security alerts · CSV expense export |
| **Trust** | PostgreSQL RLS · keyed credential hashes · DPDP export and erasure · retention sweeps · privacy-notice acknowledgement · append-only audit trail |
| **Operations** | Structured redacted logs · Prometheus metrics and alerts · Grafana dashboards · health/readiness probes · backup and restore scripts · k6 load scenarios · signed release images with SBOM and provenance |

## Testing

```bash
pnpm docs:check                        # every relative Markdown link resolves
pnpm test                              # unit tests across workspaces
pnpm --filter @societyos/api test:e2e  # DB-backed integration suite
pnpm --filter @societyos/web test:e2e  # Playwright browser workflows

# Include the live signed command/ack protocol (requires Mosquitto)
MQTT_TEST_URL=mqtt://localhost:1883 pnpm --filter @societyos/api test:e2e
```

The integration suite boots the real application against PostgreSQL and the seeded tenants. It covers cookie sessions and refresh rotation, CSRF rejection, forced password rotation, tenant onboarding, role and cross-society isolation, approval and revocation, wrong-gate denial, device provisioning, controller-outage compensation, and concurrent redemption that must yield exactly one authorization. Browser tests drive the resident invite, guard verification, kiosk denial, admin settings, community modules and legal pages.

Run the API and web app before the Playwright suite. On a reused local database, `pnpm db:reset` returns to a clean seeded state (destructive).

## Documentation

| Area | Documents |
| --- | --- |
| **Run it** | [Deployment guide](docs/DEPLOYMENT.md) · [Production go-live](docs/PRODUCTION_GOLIVE.md) · [Pilot runbook](docs/PILOT_RUNBOOK.md) · [Image releases](docs/RELEASE.md) |
| **Operate it** | [Operations runbook](docs/RUNBOOK.md) · [Edge offline guide](docs/EDGE_OFFLINE.md) · [Gate installer acceptance](docs/GATE_INSTALLER_ACCEPTANCE.md) · [Capacity results](docs/CAPACITY.md) |
| **Understand it** | [Architecture](docs/ARCHITECTURE.md) · [Modular architecture](docs/MODULAR_ARCHITECTURE.md) · [RLS design](docs/RLS.md) · [Society modules](docs/MODULES.md) |
| **Trust it** | [Security policy](SECURITY.md) · [Release readiness](docs/RELEASE_READINESS.md) · [Pen-test scope](docs/PENTEST_SCOPE.md) · [Staging prep](docs/PENTEST_STAGING_PREP.md) |
| **Compliance** | [Data inventory](docs/DATA_INVENTORY.md) · [Legal review brief](docs/legal/LEGAL_REVIEW_BRIEF.md) · [OIDC sign-in](docs/OIDC.md) · [Changelog](CHANGELOG.md) |

<details>
<summary><strong>Repository layout</strong></summary>

```text
apps/api/               NestJS API, Prisma schema, migrations, seed and tests
apps/web/               Next.js app (platform, admin, resident, guard, kiosk) and Playwright tests
apps/mobile/            Expo / React Native resident app (iOS, Android, Web)
apps/edge-connector/    On-premise biometric forwarder and offline gate controller
apps/device-simulator/  Virtual gate controller and offline edge cache simulator
packages/shared-types/  Shared TypeScript domain types and contracts
infrastructure/         Nginx, Mosquitto, Redis, observability, scripts and tests
docs/                   Architecture, deployment, operations, security and compliance
tests/load/             k6 preview load scenarios
```

</details>

## Contributing

Use Node.js 22 and pnpm 12.15. Keep changes focused, reproduce bugs in a test, and use Conventional Commits. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the full check list and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

---

<div align="center">
<sub>SocietyOS is proprietary software — see <a href="LICENSE">LICENSE</a>. Report vulnerabilities privately; never open a public issue for a suspected security flaw.</sub>
<br /><br />
<sub>Built with Next.js, NestJS, Prisma, PostgreSQL, MQTT and Expo.</sub>
</div>
