<div align="center">

# SocietyOS documentation

<p><strong>The long-form manual behind the product.</strong></p>

<p><sub>Architecture · deployment · operations · security · compliance</sub></p>

[← Back to the README](../README.md)

</div>

## Start here

| Document | What it answers |
| --- | --- |
| [Architecture](ARCHITECTURE.md) | How the apps, data model, access engine, device protocol and background work fit together. |
| [Modular architecture](MODULAR_ARCHITECTURE.md) | Workspace layout, feature isolation and where to extend the API. |
| [Society modules](MODULES.md) | Polls, expenses, reporting and API retry/pagination conventions. |
| [Data inventory](DATA_INVENTORY.md) | Every model that holds personal data, retention settings and DPDP engineering notes. |

## Deploy

| Document | Use it when |
| --- | --- |
| [Deployment guide](DEPLOYMENT.md) | You need the topology, secrets, broker identities, TLS, backups and upgrade path. |
| [Production go-live](PRODUCTION_GOLIVE.md) | You are taking a single-host deployment live and need the ordered checklist. |
| [Pilot runbook](PILOT_RUNBOOK.md) | You are supervising a first pilot at one or two societies. |
| [Image releases](RELEASE.md) | You are deploying or rolling back by image digest and need monitoring hooks. |

## Operate

| Document | Use it when |
| --- | --- |
| [Operations runbook](RUNBOOK.md) | The API, database, broker, gate, Redis or an account is misbehaving. |
| [Edge offline control](EDGE_OFFLINE.md) | You are commissioning local gate control and offline behaviour. |
| [Gate installer acceptance](GATE_INSTALLER_ACCEPTANCE.md) | A qualified installer must sign off hardware, power-loss and egress behaviour. |
| [Capacity results](CAPACITY.md) | You need the measured single-machine envelope and latency profile. |
| [Load test guide](../tests/load/README.md) | You are reproducing the k6 preview workload. |

## Security

| Document | Use it when |
| --- | --- |
| [Security policy](../SECURITY.md) | You are reporting a vulnerability or reviewing the security model and limitations. |
| [Release readiness](RELEASE_READINESS.md) | You need the blueprint comparison, findings and verification record. |
| [Row-level security](RLS.md) | You are operating, extending or auditing database-enforced tenant isolation. |
| [OIDC sign-in](OIDC.md) | You are configuring an external identity provider. |
| [Pen-test scope](PENTEST_SCOPE.md) | You are commissioning or conducting the independent test. |
| [Staging preparation](PENTEST_STAGING_PREP.md) | You are building the isolated environment for that test. |
| [Security audit report](SECURITY_AUDIT_REPORT.md) | You need the historical audit evidence; verify claims against the current release record. |

## Compliance

| Document | Use it when |
| --- | --- |
| [Legal review brief](legal/LEGAL_REVIEW_BRIEF.md) | Counsel is reviewing the fiduciary/processor split, retention and the draft notices. |
| [Data inventory](DATA_INVENTORY.md) | You need the engineering view of personal data and retention. |
| [Privacy notice](../apps/web/app/privacy/page.tsx) · [Terms](../apps/web/app/terms/page.tsx) | You are reviewing the in-product drafts. Both require legal sign-off before publication. |

## Product references

The original briefs live in [`requirements/`](requirements/):

- [SocietyOS implementation blueprint](requirements/SocietyOS_Implementation_Blueprint.pdf)
- [Biometric gate access control brief](requirements/Biometric%20Gate%20Access%20Control%20System.pdf)

## Documentation rules

- Update the guide in the same change that alters behaviour. A stale runbook is a production risk.
- Prefer commands that can be copied and run over prose descriptions.
- Mark unverified vendor or hardware claims explicitly. Do not promote an assumption to a fact.
- Record verification evidence with the environment, command and exit status.
- Never paste secrets, tenant data or visitor credentials into a document.
