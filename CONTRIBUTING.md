# Contributing

Use Node.js 22 and pnpm 12.15.0 to match CI. Set up the disposable development
database and broker using the [local setup guide](README.md#setup). Keep demo
fixtures and development credentials confined to local and CI environments.

For a bug fix, reproduce the failure in a test through the affected interface.
Keep each change focused and use Conventional Commits. Run the workspace
checks and the relevant integration or browser tests before review.

```sh
pnpm install --frozen-lockfile
pnpm --filter @societyos/api exec prisma generate
pnpm lint
pnpm typecheck
pnpm test
pnpm --filter @societyos/api test:e2e
pnpm --filter @societyos/api build
pnpm --filter @societyos/web build
pnpm --filter @societyos/web test:e2e
```

The browser suite requires a seeded local database and running API and web
servers. Follow the [test setup](README.md#tests) for service and browser
requirements. Report vulnerabilities privately through [SECURITY.md](SECURITY.md).
