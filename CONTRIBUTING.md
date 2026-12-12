<div align="center">

# Contributing to SocietyOS

<p><strong>Focused changes, failing tests first, evidence before claims.</strong></p>

[← Back to the README](README.md)

</div>

SocietyOS controls physical gate access. A change that looks harmless in a browser can admit the wrong person or burn a visitor's only entry. Reproduce the failure through the affected interface, keep the change narrow, and leave the checks green.

## Set up

Use Node.js 22 and pnpm 12.15 to match CI.

```bash
pnpm dev:setup
```

`pnpm dev:setup` runs `pnpm preflight`, creates any missing env file from `.env.example` (it never overwrites one), then runs `docker compose up -d --wait`, `pnpm install --frozen-lockfile`, `db:generate`, `db:deploy`, the RLS app role script (`societyos_app`, development password `societyos_app`) and `db:seed`. The API still connects as the owner until you point `DATABASE_URL` at that role; see [Row-level security](docs/RLS.md). To do it by hand, follow the [quick start](README.md#quick-start).

The root `.env` configures Compose and the web app. The API and Prisma CLI read `apps/api/.env`. Both files are gitignored; never commit real credentials, and keep demo fixtures confined to local and CI environments.

Start the API and web app in separate terminals with `pnpm dev:api` and `pnpm dev:web`. See the [local setup guide](README.md#quick-start) for demo accounts, the simulator and entry points.

## Before you open a pull request

Run the checks that cover your change, then the full set before review.

| Check | Command | Notes |
| --- | --- | --- |
| Lint | `pnpm lint` | Workspace ESLint rules. |
| Docs links | `pnpm docs:check` | Every relative Markdown link and heading anchor resolves. |
| Setup scripts | `pnpm test:scripts` | Preflight and `dev:setup` helpers. |
| Types | `pnpm typecheck` | All workspaces, no emit. |
| Unit tests | `pnpm test` | API, mobile and edge connector. |
| Integration | `pnpm --filter @societyos/api test:e2e` | Real `AppModule` against PostgreSQL; migrates and seeds as needed. |
| Protocol | `MQTT_TEST_URL=mqtt://localhost:1883 pnpm --filter @societyos/api test:e2e` | Adds the live signed command/ack contract. |
| Builds | `pnpm --filter @societyos/api build` · `pnpm --filter @societyos/web build` | Container builds run these in CI. |
| Browser | `pnpm --filter @societyos/web test:e2e` | Requires the API, web app and seeded data. |
| Containers | `docker compose -f docker-compose.yml config -q` and the prod/preview equivalents | Compose validation is a CI job. |

The browser suite targets Chromium. Install it once with `pnpm --filter @societyos/web exec playwright install chromium`.

If a reused local database makes the fixtures unpredictable, `pnpm db:reset` recreates and reseeds it. This is destructive; never point it at a shared or production database.

## Change guidelines

- **Tests are part of the fix.** Add a test that fails for the reported behaviour, then make it pass. Do not weaken an assertion to land a change.
- **Respect module boundaries.** The API is a modular monolith; keep cross-module access behind services and module exports. See [Modular architecture](docs/MODULAR_ARCHITECTURE.md).
- **Scope every tenant lookup.** New society-owned tables need a `societyId`, service-level filters, RLS coverage and a bypass entry if one is genuinely required. See [Row-level security](docs/RLS.md).
- **Never log credentials.** PINs, QR tokens, biometric identifiers, device secrets and challenge codes must not reach logs, analytics or error reports.
- **New access paths go through the engine.** `AccessEngineService.verify()` is the only path that consumes a pass. Do not redeem credentials in a controller or UI helper.
- **Devices are authenticated principals.** A new device endpoint needs scope checks, replay protection and an audit path before it can open anything.
- **Update the docs and the changelog** when behaviour, configuration or operational steps change. The relevant guides are indexed in [docs/README.md](docs/README.md).

Use Conventional Commits (`feat(api):`, `fix(web):`, `docs(runbook):`, `test(access):`). Keep each commit reviewable and each pull request about one thing.

## Security and data

Report suspected vulnerabilities privately through [SECURITY.md](SECURITY.md) — never in a public issue, chat or pull request.

Do not test against a production deployment, another society's data, or physical gate hardware without written authorization. Use a local or preview stack with seeded demo data. Strip tenant records, visitor credentials and biometric identifiers from screenshots, logs and attachments.

## Review checklist

- [ ] The reported failure is reproduced by a test that now passes.
- [ ] Tenant scope and role checks cover the new path.
- [ ] Credential material is hashed, scoped and never logged.
- [ ] Rate limits, idempotency and audit events apply where relevant.
- [ ] `pnpm lint`, `pnpm typecheck`, unit tests and the affected integration/browser suites pass.
- [ ] Documentation and the changelog are updated.
- [ ] No secrets, real tenant data or demo credentials are committed.
