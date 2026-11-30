# Gate installer acceptance sheet (edge offline control)

Status: DRAFT template. No row below has been executed. Results, names, dates and evidence are blank by design.
Applies to: `apps/edge-connector` offline controller. Read `docs/EDGE_OFFLINE.md` first.

Purpose: a qualified installer signs that the physical gate, lock, fire-release, manual-egress and safety hardware behave safely on this site, and that the edge controller behaves as the code says. Expected results in section 4 to 6 are taken from the source (cited as `file:line`); they are not measured results. Section 2 (hardware) is NOT implemented by this software and has no code-derived expectation: the installer defines the expected result from the equipment manual and the applicable code.

Rules for the installer
- Software "AUTHORIZED" and an acknowledged actuator call do not prove the gate moved. Authorization and output acknowledgment do not confirm physical gate position (`docs/EDGE_OFFLINE.md`, journal paragraph). Always observe the physical gate.
- Fire release, manual egress, emergency stop and obstruction detection must work with the connector, PC, network, cloud and MQTT all off (`docs/EDGE_OFFLINE.md`, first paragraph).
- Do not live-test fire alarm, power cut or journal/clock fault rows without the site owner's written permission and a safe-state plan. Rows marked BENCH must be run on a spare controller or a throwaway copy of the state directory, never on the live journal.
- Applicable fire/egress/gate-safety code and authority having jurisdiction: [TO FILL: code/AHJ, confirmed by a qualified professional]. This sheet names none and gives no legal or code conclusion.

## 1. Site and sign-off identification

| Item | Value |
| --- | --- |
| Society / site name | [TO FILL] |
| Site address | [TO FILL] |
| Installer company / licence or registration no. | [TO FILL] |
| Installer name / date of tests | [TO FILL] |
| Site owner representative (witness) | [TO FILL] |
| Edge controller host (hardware, OS, hostname) | [TO FILL] |
| Node.js version actually installed | [TO FILL] (sources disagree: README says 22+, EDGE_OFFLINE says 24, Dockerfile uses 26; choose per release owner) |
| Connector build / commit | [TO FILL] |
| Gate hardware make, model, firmware per access point | [TO FILL] (RELEASE_READINESS section 11: model/firmware undecided) |
| Actuator adapter (the program that answers `POST /actuate`) name, version, owner | [TO FILL]. Not in this repo; site-provided |
| Reader / emergency-input adapter name, version, owner | [TO FILL]. Not in this repo; site-provided |

## 2. Per-site configuration the edge controller needs

Config file path is the `EDGE_CONFIG` environment variable. Secrets are never in the JSON; the JSON holds only the names of environment variables (`apps/edge-connector/src/offline/config.ts:41-45`). A `.env` in the working directory is also loaded; real environment variables win (`apps/edge-connector/src/index.ts:18-22`). Record the values below, but do NOT write secret values on this sheet.

| Setting | Rule enforced by code | Source | Site value |
| --- | --- | --- | --- |
| `cloud.baseUrl` | https, or http only for localhost/127.0.0.1/[::1]; no embedded credentials | `apps/edge-connector/src/config.ts:135-148` | [TO FILL] |
| `cloud.requestTimeoutSec` | integer 1-120, default 15 (doc example uses 5) | `apps/edge-connector/src/config.ts:288` | [TO FILL] |
| `stateDir` | default `./state` (relative to process working directory). Set an absolute persistent path, writable only by the service account | `apps/edge-connector/src/config.ts:289` | [TO FILL] |
| State files created | `offline.snapshot` (AES-256-GCM cache); `offline.sqlite` plus `-wal`/`-shm` (journal, WAL, synchronous FULL) | `apps/edge-connector/src/index.ts:50-53`, `apps/edge-connector/src/offline/journal.ts:31` | confirm present: [ ] |
| `offline.deviceId` | lowercase UUID; must equal the SocietyOS Device id for this controller (the snapshot is rejected if `deviceId` differs) | `apps/edge-connector/src/offline/config.ts:47`, `apps/edge-connector/src/offline/snapshot.ts:36` | [TO FILL] |
| `offline.deviceTokenEnv` | name of env var holding the device token; value 32+ printable ASCII, no spaces | `apps/edge-connector/src/offline/config.ts:41-45` | env var name: [TO FILL] |
| `offline.localSecretEnv` | name of env var for the local bearer secret; same length rule; must differ from device token | `apps/edge-connector/src/offline/config.ts:72` | env var name: [TO FILL] |
| `offline.listenPort` | integer 1-65535, binds 127.0.0.1 only; must differ from `actuatorPort` | `apps/edge-connector/src/offline/config.ts:72`, `apps/edge-connector/src/offline/transport.ts:108` | [TO FILL] |
| `offline.actuatorPort` | port of the actuator adapter, called at `http://127.0.0.1:<port>/actuate`; the adapter must bind it | `apps/edge-connector/src/offline/transport.ts:47-56` | [TO FILL] |
| `offline.outageSeconds` | integer 1-86400, default 30 | `apps/edge-connector/src/offline/config.ts:73-74` | [TO FILL] |
| `offline.maxCacheAgeHours` | >0 and <=8760 (need not be an integer), default 24; warns above 72 | `apps/edge-connector/src/offline/config.ts:78`, `apps/edge-connector/src/offline/controller.ts:49` | [TO FILL] |
| `offline.accessPoints[]` | 1-128 entries; unique lowercase UUID; `direction` ENTRY or EXIT; `mode` FAIL_SECURE or FAIL_SAFE (FAIL_SAFE only on EXIT; default EXIT=FAIL_SAFE, ENTRY=FAIL_SECURE) | `apps/edge-connector/src/offline/config.ts:3,46-70` | table below |
| `emergencyHashes` per point | up to 32 lowercase 64-hex digests; default empty | `apps/edge-connector/src/offline/config.ts:61` | [TO FILL] (protect as access policy) |
| `sources` | may be omitted for a standalone offline controller | `apps/edge-connector/src/config.ts:292` | [TO FILL] |

Derived values the installer should know (fixed in code, not configurable): cloud poll interval is min(5 s, outageSeconds/2) (`apps/edge-connector/src/index.ts:68`); egress/hold re-send tick is every 1 s (`apps/edge-connector/src/index.ts:72`); actuator call timeout 1500 ms (`apps/edge-connector/src/index.ts:58`); local request timeout 5 s and 2048-byte body limit (`apps/edge-connector/src/offline/transport.ts:69,77`); journal replay batch of 50 events per poll (`apps/edge-connector/src/offline/journal.ts:97`); snapshot caps 128 points, 10,000 credentials, 8 MiB (`apps/edge-connector/src/offline/snapshot.ts:28,39`).

Cloud-side provisioning required before tests (not in the connector): a SocietyOS Device with this `deviceId` and token; each access point linked to that Device (the snapshot contains only access points assigned to the Device, `apps/api/src/devices/device-api.controller.ts:420-440`); access point `type` is one of BOOM_BARRIER, SLIDING_GATE, DOOR_LOCK (`apps/edge-connector/src/offline/snapshot.ts:42`); the reader computes credential HMACs with the same key and key version as the API (`CREDENTIAL_HMAC_KEY`, key id such as `v1`). Cloud-side owner: [TO FILL].

### 2.1 Per-access-point record (one row per physical opening and direction; a bidirectional opening needs two points, `docs/EDGE_OFFLINE.md`)

| # | Access point UUID | Label on site | Gate type (BOOM_BARRIER / SLIDING_GATE / DOOR_LOCK) | direction | mode | Output that `OPEN` drives (what happens electrically, dwell/auto-close time) | Output that `HOLD_OPEN` drives | What `RELEASE_HOLD` does (must not re-secure during an active fire alarm) | Fail state on loss of power (open / closed / free) | emergencyHashes count |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | [TO FILL] | | | | | | | | | |
| 2 | [TO FILL] | | | | | | | | | |
| 3 | [TO FILL] | | | | | | | | | |
| 4 | [TO FILL] | | | | | | | | | |

The connector only ever sends `OPEN`, `HOLD_OPEN` and `RELEASE_HOLD` (`apps/edge-connector/src/offline/controller.ts:7`). It never sends a close or stop command, so closing, dwell time, anti-tailgating and re-securing are entirely the actuator adapter and gate controller's job. [TO FILL: owner]

## 3. How to run the tests

Entries are HTTP calls to `127.0.0.1:<listenPort>` with header `Authorization: Bearer <local secret>`. Do not paste the secret into evidence. Use the same call forms the code accepts (`apps/edge-connector/src/offline/transport.ts:64-103`):
- entry/biometric: `POST /verify` body `{"accessPointId","kind":"PIN|QR|BIOMETRIC","credentialHash"}`
- ordinary exit: `POST /verify` body `{"accessPointId"}` only
- `POST /emergency`, `POST /reset`: 204 on success

A denial is HTTP 200 with `"decision":"DENIED"` and a `reasonCode`; only a failed output or internal error returns 503, a bad body returns 400.
Where a reader/adapter is present, run each row through the real reader as well as by direct call, and record which.

## 4. Part A: hardware independent of the software (installer defines expected result)

The code does not implement any of these. Expected result column is for the installer to complete from the equipment manual and the code/AHJ named in the rules above. Do each with the controller/PC powered OFF unless stated.

| ID | Step | Expected result | Source / note | Result | Evidence ref |
| --- | --- | --- | --- | --- | --- |
| A1 | Fire alarm release (fail-safe): trigger the building fire alarm per the site's approved test procedure, controller and connector powered off, for each access point | [TO FILL] opening releases / opens / is free to pass | `docs/EDGE_OFFLINE.md` para 1: must work independent of connector, network, cloud, MQTT | [ ] Pass [ ] Fail [ ] N/A | |
| A2 | As A1 with PC powered ON, connector running, cloud/MQTT unavailable | Same as A1; connector commands do not hold the opening secured | The connector sends no close/lock command (`apps/edge-connector/src/offline/controller.ts:7`) | [ ] Pass [ ] Fail | |
| A3 | While the alarm is active, issue ordinary OPEN, then `RELEASE_HOLD` (via reset) through the adapter | Alarm release is not overridden; `RELEASE_HOLD` does not re-secure | Adapter behaviour is site-provided: [TO FILL owner]. Fire alarm reset must be interlocked with the physical release (`docs/EDGE_OFFLINE.md`) | [ ] Pass [ ] Fail | |
| A4 | Entry-direction openings (entry doors, turnstiles, entry boom/slide): trigger fire alarm | [TO FILL] hardware releases | The software emergency hold covers EXIT points only (`apps/edge-connector/src/offline/controller.ts:47`, `apps/edge-connector/src/offline/controller.ts:206`); entry points are never held open by software | [ ] Pass [ ] Fail [ ] N/A | |
| A5 | Manual exit / mechanical release with power off (key, lever, clutch/manual release, break-glass, exit button) at each opening | [TO FILL] opening can be released by hand without tools beyond those on the sheet | Independent of connector | [ ] Pass [ ] Fail | |
| A6 | Emergency stop button on each motorised gate | Motion stops; gate state after stop and restart procedure recorded | Not in connector (no emergency-stop code in `apps/edge-connector/src`) | [ ] Pass [ ] Fail | |
| A7 | Obstruction sensing: vehicle loop, photo-beam, edge/force sensing during closing, per gate type | [TO FILL] gate stops/reverses; reversal distance/time recorded | The connector has no obstruction logic and no CLOSE command; the `obstruct` simulator command is a simulator feature only (`apps/device-simulator/src/index.ts:813-819`). Hardware must be upstream of motion | [ ] Pass [ ] Fail | |
| A8 | Safe motion: send `OPEN` while gate is closing, while an obstruction is present, and twice quickly | [TO FILL] no unsafe motion; behaviour recorded | Adapter/controller defined | [ ] Pass [ ] Fail | |
| A9 | Loss of mains power with gate/lock hardware only (PC on UPS or off): record rest state of each opening | Matches column "Fail state on loss of power" in 2.1; locks fail-safe (free) on exits | Hardware property | [ ] Pass [ ] Fail | |
| A10 | Motor/lock fault or sensor fault input | [TO FILL] | Not modelled in the connector; `fault` is simulator-only (`apps/device-simulator/src/index.ts:821-824`) | [ ] Pass [ ] Fail [ ] N/A | |

## 5. Part B: edge controller behaviour (expected result = what the code implements)

Pre-condition for B3 onward: connector running with a fresh snapshot (file `offline.snapshot` present), cloud reachable, at least one resident biometric hash, one single-use visitor PIN scoped to the entry point, one expired pass and one pass scoped to a different point provisioned in SocietyOS. Record the test credential identifiers (not the digests) in evidence.

| ID | Step | Expected result (as implemented) | Source | Result | Evidence ref |
| --- | --- | --- | --- | --- | --- |
| B1 | Call `/verify`, `/emergency`, `/reset` with no or wrong bearer token | HTTP 401, no output sent, no state change | `apps/edge-connector/src/offline/transport.ts:79-82` | [ ] Pass [ ] Fail | |
| B2 | Valid token, GET to `/verify`; POST to an unknown path; POST /verify body over 2048 bytes or invalid | 405; 404; 400 | `apps/edge-connector/src/offline/transport.ts:84,101,69,92-97` | [ ] Pass [ ] Fail | |
| B3 | From another host on the LAN, try to reach `<controller IP>:<listenPort>`; on the host run a listening-socket listing | Only `127.0.0.1:<listenPort>` is listening; not reachable from LAN; not published by any proxy/container port mapping | `apps/edge-connector/src/offline/transport.ts:108` | [ ] Pass [ ] Fail | |
| B4 | Online (cloud reachable): `/verify` an ENTRY point (valid PIN) | HTTP 200, `DENIED`, `USE_CLOUD`; the reader must use the cloud path. No local open | `apps/edge-connector/src/offline/controller.ts:134-135` | [ ] Pass [ ] Fail | |
| B5 | Online: ordinary exit `/verify` on a FAIL_SAFE exit | HTTP 200 `AUTHORIZED` `OFFLINE_FAIL_SAFE_EXIT`; actuator receives `OPEN`; observe gate | `apps/edge-connector/src/offline/controller.ts:134,142-143,180` | [ ] Pass [ ] Fail | |
| B6 | Online: ordinary exit on a FAIL_SECURE exit | `DENIED` `USE_CLOUD` (fail-secure exits follow entry rules) | `apps/edge-connector/src/offline/controller.ts:134-135`; `apps/edge-connector/src/offline/config.ts:46-70` | [ ] Pass [ ] Fail [ ] N/A | |
| B7 | Cut the connector's cloud link (see C1) and time the switch to local decisions | After outageSeconds (default 30 s) since the last successful cloud poll, entry `/verify` stops returning `USE_CLOUD` and decides locally. Record measured seconds: ____ | `apps/edge-connector/src/offline/controller.ts:57-60` | [ ] Pass [ ] Fail | |
| B8 | Offline: resident biometric hash enrolled in cache at entry point | `AUTHORIZED` `OFFLINE_RESIDENT`; actuator `OPEN`; gate observed. Note: resident biometric credentials are not point-scoped in the cache, so they match at any point assigned to the device | `apps/edge-connector/src/offline/controller.ts:154-165` | [ ] Pass [ ] Fail | |
| B9 | Offline: valid visitor PIN scoped to this point | `AUTHORIZED` `OFFLINE_VISITOR`; actuator `OPEN` | `apps/edge-connector/src/offline/controller.ts:154-165` | [ ] Pass [ ] Fail | |
| B10 | Offline: reuse the same single-use PIN; then restart the connector and reuse again | `DENIED` `OFFLINE_USE_LIMIT` both times (use is reserved in the journal before opening and survives restart) | `apps/edge-connector/src/offline/journal.ts:75-81`; test `apps/edge-connector/test/offline.test.ts:141` | [ ] Pass [ ] Fail | |
| B11 | Offline: expired pass; not-yet-valid pass | `DENIED` `OFFLINE_EXPIRED`; `DENIED` `OFFLINE_NOT_YET_VALID` | `apps/edge-connector/src/offline/controller.ts:161-162` | [ ] Pass [ ] Fail | |
| B12 | Offline: pass scoped to a different point; unknown PIN; point not assigned to the device | `DENIED` `OFFLINE_UNKNOWN_CREDENTIAL`; same; `OFFLINE_UNASSIGNED_POINT` | `apps/edge-connector/src/offline/controller.ts:151-158` | [ ] Pass [ ] Fail | |
| B13 | Revoke a pass in SocietyOS while the link is up, wait one poll, then cut the link and use it | `DENIED` `OFFLINE_UNKNOWN_CREDENTIAL` (cache replaced wholesale on each sync). Revocations made during an outage are not seen until the next sync | `apps/edge-connector/src/offline/controller.ts:122-123`, `docs/EDGE_OFFLINE.md` | [ ] Pass [ ] Fail | |
| B14 | Stale cache: with the link cut, let the cache age pass `maxCacheAgeHours` (for the test only, set a small value such as 0.02 in a bench config and restart; restore the site value afterwards and record both) | Every non-emergency credential `DENIED` `OFFLINE_STALE_CACHE`. Age is measured from the snapshot's server time, not from outage start | `apps/edge-connector/src/offline/controller.ts:146-150` | [ ] Pass [ ] Fail | |
| B15 | Stale cache: submit a configured emergency hash at that ENTRY point | `AUTHORIZED` `OFFLINE_EMERGENCY_LIST`; actuator `OPEN`. A hash not in that point's list is denied | `apps/edge-connector/src/offline/controller.ts:144-145` | [ ] Pass [ ] Fail [ ] N/A (no list) | |
| B16 | Offline, empty or no cache (new controller or deleted snapshot on bench): ordinary exit on FAIL_SAFE exit | `AUTHORIZED` `OFFLINE_FAIL_SAFE_EXIT`, actuator `OPEN`, no credential needed; ENTRY `DENIED` `OFFLINE_STALE_CACHE` | `apps/edge-connector/src/offline/controller.ts:134,150`; test `offline.test.ts:119` | [ ] Pass [ ] Fail | |
| B17 | `POST /emergency` (link up or down, empty cache) | HTTP 204; actuator receives `HOLD_OPEN` for EVERY configured EXIT including FAIL_SECURE exits; ENTRY points are not touched; journal records `EMERGENCY_OVERRIDE` per exit | `apps/edge-connector/src/offline/controller.ts:47,184-196,206`; test `offline.test.ts:128` | [ ] Pass [ ] Fail | |
| B18 | While held, watch the actuator for 10 s; `/verify` on a held exit, including a FAIL_SECURE exit | `HOLD_OPEN` is re-sent to every exit about once per second (adapter must be idempotent). `/verify` returns `AUTHORIZED` `EMERGENCY_EGRESS` and sends `HOLD_OPEN` (not a timed open) | `apps/edge-connector/src/index.ts:72`, `apps/edge-connector/src/offline/controller.ts:206`, `apps/edge-connector/src/offline/controller.ts:142-143,180` | [ ] Pass [ ] Fail | |
| B19 | There is no "signal cleared" input: stop sending `/emergency` (alarm input returns to normal) | Hold stays active. The only release is authenticated `POST /reset` | `apps/edge-connector/src/offline/controller.ts:184-196` | [ ] Pass [ ] Fail | |
| B20 | Restart the connector (service restart, then reboot of the PC) while held | Hold persists (stored in journal); `HOLD_OPEN` re-sent to all exits after start | `apps/edge-connector/src/offline/controller.ts:52`, `apps/edge-connector/src/offline/journal.ts:85-86`; test `offline.test.ts:128` | [ ] Pass [ ] Fail | |
| B21 | `POST /reset` unauthenticated, then authenticated | 401; then 204, journal `EMERGENCY_RESET` per exit, actuator receives `RELEASE_HOLD` once per exit. No `OPEN` or close is issued by the reset | `apps/edge-connector/src/offline/controller.ts:184-196,204-210` | [ ] Pass [ ] Fail | |
| B22 | At a fresh start with no hold, record the commands the actuator receives | One `RELEASE_HOLD` per exit (nothing delivered yet). The adapter must treat it as harmless when nothing is held | `apps/edge-connector/src/offline/controller.ts:206` (delivered map empty at start) | [ ] Pass [ ] Fail | |
| B23 | Stop the actuator adapter, then send an entry PIN that is valid offline | HTTP 503 (output failure) but the decision and visitor-use reservation are already committed: the pass use is consumed without the gate opening. Actuator call times out at 1500 ms | `apps/edge-connector/src/offline/controller.ts:142-180`, `apps/edge-connector/src/offline/controller.ts:219-228`, `apps/edge-connector/src/offline/transport.ts:55` | [ ] Pass [ ] Fail | |
| B24 | Actuator still stopped: `POST /emergency`; then restart the adapter | `/emergency` returns 503 but the hold is recorded; once the adapter is back, `HOLD_OPEN` is delivered by the 1 s retry without another request | `apps/edge-connector/src/offline/controller.ts:184-196,204-210`, `apps/edge-connector/src/index.ts:72` | [ ] Pass [ ] Fail | |
| B25 | Check the `localOutputError` flag after B23/B24 (see 6, telemetry) | Flag stays true until the connector restarts | `apps/edge-connector/src/offline/controller.ts:224` | [ ] Pass [ ] Fail | |
| B26 | BENCH ONLY: start the connector with an unwritable or corrupt `offline.sqlite` (copy of state dir) | Log "offline journal unavailable; entry disabled and egress held open". Exits held open (`HOLD_OPEN`); entry `DENIED` `OFFLINE_JOURNAL_UNAVAILABLE`; ordinary exit still `AUTHORIZED`; `POST /reset` returns 503 | `apps/edge-connector/src/index.ts:51-56`, `apps/edge-connector/src/offline/controller.ts:52,176-179,199` | [ ] Pass [ ] Fail | |
| B27 | BENCH ONLY: move the controller clock back, then verify an entry credential | `DENIED` `OFFLINE_STALE_CACHE` (rollback is detected only within the running process; not after a restart) | `apps/edge-connector/src/offline/controller.ts:137,149,125` | [ ] Pass [ ] Fail | |
| B28 | BENCH ONLY: set controller clock more than 60 s away from the cloud while the link is up, wait one poll | Poll fails with "controller clock differs from cloud by over 60 seconds"; cached admission is disabled and the cache is overwritten with an empty record until a good sync | `apps/edge-connector/src/offline/controller.ts:117-121` | [ ] Pass [ ] Fail | |
| B29 | BENCH ONLY: edit `offline.snapshot` by one byte and restart | Warning "offline snapshot failed integrity validation"; no cached admission (entry `DENIED` `OFFLINE_STALE_CACHE`) until the next good sync | `apps/edge-connector/src/offline/controller.ts:53`; test `offline.test.ts:106` | [ ] Pass [ ] Fail | |

## 6. Part C: power-loss and network-loss tests

Do on the live site only with the owner's written permission and a person at each gate. Record the time of each action.

| ID | Step | Expected result (as implemented) | Source | Result | Evidence ref |
| --- | --- | --- | --- | --- | --- |
| C1 | Pull the WAN/uplink (not the LAN to the reader) for at least 2x outageSeconds; perform B8, B9, B16 | Local decisions per B7-B16. Count of local decisions made: ____ | `apps/edge-connector/src/offline/controller.ts:57-60` | [ ] Pass [ ] Fail | |
| C2 | Restore the uplink | Within a few poll cycles (up to 5 s plus backoff capped at 5 s): journal events replayed (50 per poll), cloud snapshot refreshed, then events removed locally; health post carries `lastOutageMs`, `queued`, `rejected`, `cacheAgeMs`, `emergencyHeld`. Entry `/verify` returns `USE_CLOUD` again. Compare: journal count vs cloud AccessEvent rows with source `OFFLINE_EDGE_CONTROLLER`; visitor pass `usedCount` increased by exactly the accepted uses | `apps/edge-connector/src/offline/controller.ts:85-113`, `apps/api/src/devices/device-api.controller.ts:205,361` | [ ] Pass [ ] Fail | |
| C3 | Use one single-use pass offline on this controller, and also online elsewhere before reconciliation (needs two nodes; else mark N/A) | After replay a `SecurityAlert` of type `OFFLINE_PASS_USE_CONFLICT` exists for the conflicting use; rejected events stay on disk for operator review | `apps/api/src/devices/device-api.controller.ts:398-401`, `apps/edge-connector/src/offline/controller.ts:98-101` | [ ] Pass [ ] Fail [ ] N/A | |
| C4 | Split failure: leave the uplink/HTTPS up but stop or block the MQTT broker, then verify an entry credential through the reader's cloud path | Derived from code/docs, never tested on hardware: the connector stays ONLINE (its test is only whether the cloud snapshot request succeeds) so the local path returns `USE_CLOUD`; the cloud path returns `CONTROLLER_UNAVAILABLE` and no gate opens (`docs/RUNBOOK.md` lines 31-32). Net effect: entry fails secure with no local fallback. Exit and emergency still work. Record whether the site owner accepts this | `apps/edge-connector/src/offline/controller.ts:57-60,134-135`, `docs/RUNBOOK.md:31` | [ ] Pass [ ] Fail | |
| C5 | Online cloud open: observe a cloud-authorised OPEN to the real gate | Cloud issues a signed OPEN command expiring in 30 s and records the pass use in the same transaction before delivery. If not delivered/acknowledged within 30 s the command expires but the use is not reversed in the code read here (suspected; confirm with the cloud owner) | `apps/api/src/access/access-engine.service.ts:53,435-468`, `docs/RUNBOOK.md:191-194` | [ ] Pass [ ] Fail | |
| C6 | Power off only the controller PC while gates keep power; test pedestrian exit by hand and entry by reader | Gates/locks fall to their hardware rest state (2.1). The connector cannot act. Manual egress works (A5) | Hardware; `docs/EDGE_OFFLINE.md` | [ ] Pass [ ] Fail | |
| C7 | Power the PC back on with the uplink still down | Connector loads the snapshot from disk; for the first outageSeconds it reports STARTING so entry returns `USE_CLOUD`; after that cached decisions resume (if cache age < maxCacheAgeHours). Held state, if any, is restored and `HOLD_OPEN` re-sent. Time to ready: ____ s | `apps/edge-connector/src/offline/controller.ts:52-53,57-60`, `apps/edge-connector/src/index.ts:50-53` | [ ] Pass [ ] Fail | |
| C8 | Hard power cut (pull plug, no shutdown) immediately after several offline decisions, then boot and restore the uplink | All decisions are in the cloud after replay; no gaps in sequence; pass counts correct. The unit test only kills the process (`offline.test.ts:157`); a real power cut is not covered by any test | `apps/edge-connector/src/offline/journal.ts:31` (WAL, synchronous FULL), `offline.test.ts:157` | [ ] Pass [ ] Fail | |
| C9 | Hard power cut while the emergency hold is active, then boot with uplink down | Hold still active; `HOLD_OPEN` re-sent to all exits; reset still needed | `apps/edge-connector/src/offline/controller.ts:52`, `apps/edge-connector/src/offline/journal.ts:85-86` | [ ] Pass [ ] Fail | |
| C10 | Power the PC back on with no network and no RTC battery/NTP (note clock source): [TO FILL] | The controller needs a reliable clock. A wrong clock earlier than the snapshot gives `OFFLINE_STALE_CACHE`; a wrong clock later than the snapshot by more than `maxCacheAgeHours` gives the same; a clock slightly ahead is NOT detected and cached admission continues | `apps/edge-connector/src/offline/controller.ts:146-150`, `docs/EDGE_OFFLINE.md` | [ ] Pass [ ] Fail | |
| C11 | UPS/battery run-time: record how long the gate controller, PC, reader and network switch stay powered; state of each opening at battery exhaustion | Recorded: ____ min. Rest state matches 2.1 | Hardware | [ ] Pass [ ] Fail | |
| C12 | Monitoring check: induce one local output error (B23) and one network outage; confirm what the operator can actually see | The connector posts health only while the cloud is reachable: immediately after an outage, or every 60 s. Fields: `edgeState`, `queued`, `rejected`, `lastOutageMs`, `cacheAgeMs`, `emergencyHeld`, `localAuditError`, `localOutputError`. The API stores these in `DeviceHealthLog` only. No code that raises an alert from them was found in `apps/api/src`, so disk-failure, unavailable-actuator, clock-error and replay-rejection alerts named in `docs/EDGE_OFFLINE.md` are NOT confirmed implemented. Only `OFFLINE_PASS_USE_CONFLICT` raises a `SecurityAlert` | `apps/edge-connector/src/offline/controller.ts:105-113`, `apps/api/src/devices/device-api.controller.ts:122-137` | [ ] Pass [ ] Fail | |

## 7. What was only tested with simulators or software (not hardware)

Source: `docs/RELEASE_READINESS.md:14,15,17,57`. I did not re-run any test or the demo for this sheet; the statements below describe what the repository's tests and demo script cover.

| Behaviour | Where covered | Real hardware tested |
| --- | --- | --- |
| Offline accept/deny for residents, visitors, expired, scoped, ambiguous credentials | `offline.test.ts:87,98` (fake actuator/cloud) | No |
| Encrypted cache tamper rejection | `offline.test.ts:106` | No |
| Exit fail-safe, entry fail-secure with no cache | `offline.test.ts:119` | No |
| Emergency hold on all exits, restart persistence, reset | `offline.test.ts:128` | No |
| Durable journal, use reservation, concurrency, killed-process commit | `offline.test.ts:141,157` (process kill, not power cut) | No |
| Replay after lost response, stable sequences, backoff and recovery, outage threshold, config defaults, 72 h warning | `offline.test.ts:177,195,210,224,246` | No |
| Container demo (`bash apps/edge-connector/test/demo-offline.sh`): visitor allow, reuse deny, expiry deny, ordinary exit, hold and reset of two exits, eight replayed events deduplicated, PostgreSQL ledger check 8 events / 1 redemption / 1 conflict alert | `apps/edge-connector/test/demo-offline.mjs:92-115`, `demo-offline.sh` (last lines) | No. Used 3 DOOR_LOCK points, `outageSeconds: 1`, simulated actuator (`apps/device-simulator/src/local-edge.ts`) |
| Obstruction and fault handling | Simulator only: `obstruct`, `fault` commands (`apps/device-simulator/src/index.ts:79-80,198-206,813-824`) | No. The connector has no obstruction logic |
| Signed OPEN/CLOSE/STOP over MQTT and acknowledgements | Simulator and API specs | No |

Never exercised by any test or the demo (as far as the files read show): BOOM_BARRIER and SLIDING_GATE points, a real biometric or PIN reader computing the credential HMAC, a real actuator adapter, real fire-alarm interface, real power loss, real clock/RTC loss, disk-full, an HTTPS-up/MQTT-down split failure. Hardware pilot (Stage 7): missing evidence (`RELEASE_READINESS.md:17`).

## 8. Open items and owners (action required before live use)

| # | Item | Owner |
| --- | --- | --- |
| 1 | Provide, document and bench-test the actuator adapter and reader/emergency-input adapter (not in repo) with idempotent `HOLD_OPEN`/`RELEASE_HOLD` and fail-safe priority | [TO FILL: integrator] |
| 2 | Confirm applicable fire/egress/gate-safety code and AHJ requirements; confirm this design (including fire release of entry points, which the software does not hold) is acceptable | [TO FILL: qualified fire-safety professional] |
| 3 | Decide and implement/verify alerting on `localAuditError`, `localOutputError`, clock errors, queue depth, rejected events (no alert rule found in API) | [TO FILL: engineering owner] |
| 4 | Accept or change split-failure behaviour (C4) and the consumed-use-on-failed-actuation behaviour (B23, C5) | [TO FILL: site owner and product owner] |
| 5 | Choose Node.js version and gate hardware/firmware for the pilot | [TO FILL: release owner] |
| 6 | Run Part A on every opening and Part C on site; attach evidence | [TO FILL: qualified installer] |

### Planned fixes in flight (2026-11-30)

Status: **in progress, not merged**. Nothing below is fixed or verified. Keep every gap open until the branch is merged and the evidence this document asks for has been collected. The Part B and Part C expected results above describe the code as read on 2026-11-30; they will change when these branches merge.

| Open item | Branch | What is planned |
| --- | --- | --- |
| 1 (actuator and input adapters) | `feat/edge-hardware-adapters` | Modbus TCP and HTTP relay actuation, dry-contact inputs. Still needs bench testing (Part A) and on-site acceptance; no real hardware has been exercised |
| 2 (fire release) | `feat/edge-hardware-adapters` | Per-point `releaseOnFireAlarm` setting, default off |
| 3 (alerting), C12 | `fix/edge-alerts` | `SecurityAlert` for edge audit, output, clock and rejected-event errors |
| 4 (split failure C4; consumed use B23) | `fix/edge-alerts` | MQTT down leads to the offline fallback (changes C4); a pass is not consumed when actuation fails (changes B23). C5 is the cloud-issued OPEN path and is not named in any branch, so it stays open |
| 5 (Node.js version) | `fix/edge-alerts` | Documentation alignment only. The release owner still chooses the version |
| 6 (run Part A and C on site) | none | Unchanged; needs the installer |

Related: `feat/guard-open-gate` adds an explicit, audited Open gate button to the guard console. The manual fallback stays, so every guard still needs the gate's manual method (section 2).

**Product decisions (recorded 2026-11-30):**

- The guard console gets an explicit Open gate button; it is audited, and the manual fallback is retained.
- The per-point fire-release flag (`releaseOnFireAlarm`) defaults to off. Turning it on for any point requires sign-off from a qualified fire-safety professional (open item 2), recorded in section 9. Entry points stay as designed until then.

Before using this sheet on a build that includes any of these branches: re-derive the expected results for B23, B25, C4 and C12 from the merged code, and add rows for the Open gate button (audit record, behaviour when the controller is disabled or offline) and for each enabled adapter and fire-release input.

## 9. Sign-off

Approved settings recorded in section 2 and 2.1: [ ] yes. Evidence pack reference (photos, video, logs; no secrets): [TO FILL]

Overall result: [ ] ACCEPTED for live operation [ ] ACCEPTED WITH CONDITIONS [ ] NOT ACCEPTED

Conditions / defects: ______________________________________________________________

| Role | Name | Qualification / licence no. | Signature | Date |
| --- | --- | --- | --- | --- |
| Qualified installer | | | | |
| Fire-safety professional (if required by AHJ) | | | | |
| Site owner representative | | | | |
| SocietyOS engineering witness | | | | |
