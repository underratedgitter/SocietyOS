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

Verification misses the 500 ms limit even without RLS, so RLS is not the main cause. It adds about 60–70 ms to verification and nothing measurable elsewhere. Each verification scenario has only about 20 timed requests, so these p95 values are noisy. The next step is profiling the verification path: query count, credential hashing and MQTT command dispatch. Running each verification in one interactive transaction would also recover most of the RLS overhead. Production capacity still needs a run on the target hardware.
