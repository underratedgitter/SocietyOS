# Single-machine local capacity results

On 29 November 2026, k6 1.8.2 ran against a freshly seeded Docker Compose preview on an Intel MacBook Pro. Docker Desktop 29.8.0 reported four VM CPUs and 3.82 GiB of VM memory. The API container was capped at 1.5 CPUs and 768 MiB. Nginx, the API, web, PostgreSQL, Redis, Mosquitto, Prometheus, Alertmanager, Grafana, and k6 shared the Docker VM. The [load test README](../tests/load/README.md) has the reproduction steps and exact thresholds.

Each run targeted 580 iterations over one minute, equivalent to 1,300 timed HTTP requests. The dashboard iteration issued three parallel reads. The per-scenario counts below exclude the setup phase. The runs use demo fixture accounts, an HTTP preview, and synthetic kiosk requests that trigger MQTT command dispatch. MFA, physical controller acknowledgement, remote-user latency, repeated soak tests, and production capacity are outside this measurement.

## Initial run

The initial run used 20 preallocated virtual users across all scenarios. k6 exited **99**. All five p95 checks failed and k6 dropped 180 iterations. The four timed HTTP failures returned 500. The API logged four Prisma interactive transaction expirations after the 5-second transaction deadline.

| Scenario | Completed HTTP requests | p95 | HTTP failures |
| --- | ---: | ---: | ---: |
| Plain resident login | 47 | 11.21 s | 0/47 |
| Visitor pass creation | 80 | 8.22 s | 2/80 |
| Guard verification | 17 | 9.61 s | 1/17 |
| Kiosk verification | 17 | 10.04 s | 1/17 |
| Resident dashboard reads | 726 | 5.50 s | 0/726 |

The timed scenarios completed 887 HTTP requests. The k6 aggregate included setup and recorded 949 HTTP requests with a 6.31-second p95.

A second run with 120 preallocated virtual users completed 1,220 timed HTTP requests, dropped 29 iterations and exited 99. It exposed two fixture errors at the duration boundary. The guard scenario consumed a pass reserved for the kiosk, and a final kiosk iteration ran out of credentials. The final script reserves spare passes per verifier and preallocates more dashboard virtual users. Arrival rates, timeouts, and thresholds stayed fixed.

## Final run

The final run used 168 preallocated virtual users. It completed 584 timed iterations and 1,306 timed HTTP requests with **zero HTTP failures, zero dropped iterations, and all 1,306 behavior checks passing**. The k6 aggregate, including setup, recorded 1,372 HTTP requests and a 690.69 ms p95. k6 exited **99** because four of the five scenarios exceeded their latency limits.

| Scenario | Completed HTTP requests | p95 | p95 limit | HTTP failures |
| --- | ---: | ---: | ---: | ---: |
| Plain resident login | 61 | 899.42 ms | 1,000 ms | 0/61 |
| Visitor pass creation | 121 | 1.01 s | 500 ms | 0/121 |
| Guard verification | 21 | 1.48 s | 500 ms | 0/21 |
| Kiosk verification | 20 | 1.83 s | 500 ms | 0/20 |
| Resident dashboard reads | 1,083 | 604.22 ms | 350 ms | 0/1,083 |

## Quiet-machine run with row-level security

Later on 29 November 2026 the same script ran on the same machine with no other builds or agents active. The stack included all later hardening: Docker secrets, the MQTT TLS listener and the observability overlay. The API connected as the non-owner `societyos_app` role, and the startup log confirmed `RLS: enforced for database role "societyos_app"`. Nginx returned 200 for `/api/v1/healthz` and 404 for `/metrics`.

The run recorded 1,372 HTTP requests, including setup, with **zero HTTP failures, zero dropped iterations and all 1,306 behavior checks passing**. The aggregate p95 was 410.81 ms. k6 exited **99** because the two verification scenarios exceeded their latency limits.

| Scenario | p95 | p95 limit | Result |
| --- | ---: | ---: | --- |
| Plain resident login | 456.41 ms | 1,000 ms | Pass |
| Visitor pass creation | 464.98 ms | 500 ms | Pass |
| Guard verification | 602.32 ms | 500 ms | Fail |
| Kiosk verification | 624.85 ms | 500 ms | Fail |
| Resident dashboard reads | 342.54 ms | 350 ms | Pass |

The earlier final run competed with concurrent builds, so its numbers overstate latency.

To isolate the cost of RLS, the same script ran again on an identical fresh stack, with `DATABASE_URL` set to the table owner so RLS was not enforced:

| Scenario | p95 with RLS | p95 without RLS | Difference |
| --- | ---: | ---: | ---: |
| Plain resident login | 456.41 ms | 458.95 ms | about 0 |
| Visitor pass creation | 464.98 ms | 485.57 ms | about 0 |
| Guard verification | 602.32 ms | 534.27 ms | +68 ms |
| Kiosk verification | 624.85 ms | 562.66 ms | +62 ms |
| Resident dashboard reads | 342.54 ms | 348.58 ms | about 0 |

RLS added about 60–70 ms to verification in these runs. Both verification scenarios exceeded 500 ms with either database role. Each verifier makes about 20 timed requests, so a few slow requests can move the p95 substantially.

## Verification latency profile

An instrumented run of the original API attributed 19,669 of 29,380 active V8 CPU samples (67%) to `bcryptjs`. The concurrent login scenario uses cost-12 password comparisons. The library's async API still computes on the API event loop, where the longest observed delay was 257 ms. Login password comparison took 332 ms at the median and 557 ms at p95. The load scenario uses QR credentials. QR and PIN verification use the same HMAC-SHA256 lookup, which took less than 0.4 ms at p95 for both verifiers in the profiled QR run.

Guard verification authenticates the user's session and tenant membership. Kiosk verification authenticates the device token and gate assignment. Both enter the access engine for rate limiting, idempotency and credential redemption. There are three Redis rate-limit checks on the guard path and two on the kiosk path. The `AccessEvent` provides the durable record for a successful QR decision. Arrival notification enqueueing happens separately after the decision.

An isolated successful QR request under `societyos_app` showed 47 SQL statements for guard verification across nine transactions and 61 for kiosk verification across eleven transactions. These counts include `BEGIN`, the RLS `set_config` call and `COMMIT` for each transaction. Application queries accounted for 20 and 28 statements, respectively. The focused PostgreSQL query plans used existing indexes for the scoped credential and device-link lookups, both under 0.3 ms on the fixture. In the profiled run, the access engine's decision transaction took 57 ms at the median for guard and 73 ms for kiosk. Kiosk command dispatch took 22 ms at the median, of which 0.8 ms was the MQTT QoS 1 broker acknowledgement.

The API now runs login password comparisons on a shared worker thread using the same bcrypt algorithm, stored hashes and dummy hash for unknown accounts. The verification transaction still commits the decision, use count, access event and idempotency result before responding. The kiosk path still persists the signed command and awaits broker acknowledgement.

## Before and after moving bcrypt off the API event loop

On 29 November 2026, both runs used the unchanged `tests/load/preview.js` with k6 1.8.2 on the same MacBook, with matching Compose services and API resource limits. Each run started with freshly seeded PostgreSQL and an empty Redis and confirmed RLS enforcement as `societyos_app`. Profiling instrumentation was disabled for this comparison. Both runs completed 1,373 HTTP requests including setup, with all 1,307 checks passing, zero HTTP failures and zero dropped iterations.

| Scenario | p95 before | p95 after | p95 limit |
| --- | ---: | ---: | ---: |
| Plain resident login | 616.07 ms | 657.08 ms | 1,000 ms |
| Visitor pass creation | 679.98 ms | 219.98 ms | 500 ms |
| Guard verification | 682.30 ms | 234.54 ms | 500 ms |
| Kiosk verification | 720.31 ms | 301.76 ms | 500 ms |
| Resident dashboard reads | 450.08 ms | 92.82 ms | 350 ms |

k6 exited **99** before the change and **0** after it. The comparison used 21 timed requests per verifier. Other local Docker workloads were present, so use the paired results for comparison within this run. Production capacity still needs a run on the target hardware.
