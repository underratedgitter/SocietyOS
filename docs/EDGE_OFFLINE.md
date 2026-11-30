# Edge offline gate control

**This behavior must be accepted on site by a qualified installer before live use.** The loopback actuator is a software interface and the device simulator is a development tool. The built-in Modbus and HTTP adapters are generic and are not vendor-certified. An installer must provide and verify hardware that supports the required outputs and interlocks. Fire alarm release, manual escape, obstruction detection and safe motion must work independently of the connector, network, cloud, and MQTT.

## Policy

- **Entry defaults to fail-secure.** The connector switches to local decisions after 30 seconds without reaching the API, or as soon as an HTTPS snapshot reports that the API's MQTT connection is down. An assigned entry accepts an active resident's enrolled biometric hash or a visitor pass with a current validity window, explicit access-point scope, and a remaining use. At 24 hours, cached credentials stop working. Only the point's configured emergency credential hashes continue to authorize entry during an outage. Apply the same restrictions to any exit configured as fail-secure.
- **Exit defaults to fail-safe.** An authenticated local egress request can open a configured exit without a credential, even during startup or loss of the snapshot or journal. A local emergency signal holds **all** configured exits open, including fail-secure exits, and any entry with `releaseOnFireAlarm: true`. The hold survives signal loss and restart. An explicit authenticated reset releases the hold. The gate controller governs any closing motion.
- **Online entry uses the existing cloud verification and signed MQTT command flow.** A local reader receives `USE_CLOUD` while the connector is online. During an outage the edge controller makes the decision and calls the local actuator directly. HTTPS snapshot refresh and replay continue during an MQTT-only outage. When the API reports MQTT is connected and the pending queue is settled, the reader returns to `USE_CLOUD`. A lost cloud response can leave an in-flight online request ambiguous. Avoid retrying the same scan through two independent authorization paths.
- **An API without MQTT keeps readers on local policy.** If the API has no `MQTT_URL`, it can never actuate a gate and the snapshot always reports `mqttConnected: false`. Offline-enabled readers then stay on local policy permanently and never return `USE_CLOUD`. This is an intentional fail mode, so entry is decided by the cached snapshot rather than denied. Configure `MQTT_URL` on the API before relying on cloud verification for offline-enabled readers.
- **Guard console actuation requires an online controller and broker.** After an allowed guard verification, the guard can press **Open gate** once at the verified access point within the configured window. When the console reports that the controller is unavailable, use the site's manual opening procedure for that allowed entry.

The connector replaces its full credential snapshot after successful sync. It caps the snapshot at 128 access points, 10,000 credentials and 8 MiB. AES-256-GCM protects the cache using a key derived from the controller's existing device token. The cache uses a file flush, atomic rename and directory flush on POSIX. It stores resident IDs and credential hashes. Raw PINs and QR tokens stay out of the snapshot and the offline journal. A failed authentication check, stale timestamp, clock rollback observed in-process, or cloud rejection of the snapshot disables cached admission. A controller clock more than 60 seconds from the cloud's disables cached admission and reports a clock error, but the connector still replays queued events first. Only installing the new snapshot is skipped until the clock is corrected. Keep a reliable hardware clock and alarm on loss of synchronization. The same token can decrypt older authenticated snapshots, so restrict filesystem writes and never restore a stale snapshot as part of recovery.

A local SQLite transaction records each decision and reserves the visitor use before requesting entry actuation. The controller holds the event out of replay while output is pending. If the actuator definitively refuses the command (connection refused, or a non-2xx reply with an empty or JSON body), the connector records `OFFLINE_OUTPUT_FAILED` as a denial and releases the reservation in one write before returning HTTP 503. If the outcome is unknown, such as the 1.5 second loopback timeout or any other error, the connector keeps the reservation, records `OFFLINE_OUTPUT_UNCONFIRMED` and also returns HTTP 503, because the gate may have opened. Restart after an unresolved output records the same result. Check the gate position on site. If saving the result of an acknowledged opening fails, the connector still returns the authorization, raises a local audit error and retries the write on later polls so the event is not held out of replay.

The controller replays events using its device ID and a stable sequence. The API deduplicates retries in the same transaction that writes the access ledger and reconciles the pass count. Reconciliation raises `OFFLINE_PASS_USE_CONFLICT` for locally exhausted credentials and admissions that the cloud could no longer count. Rejected events remain on disk for operator review. A disk failure can prevent auditing an exit. The connector logs that error and prioritizes egress. If the journal cannot be opened at startup, cached entry is disabled and the connector holds exits and opted-in entries open until journal service is restored.

A credential may be redeemed independently on multiple offline nodes, or on an offline and an online node before reconciliation. Keep single-use passes on one offline controller where possible. Cloud revocations and assignment changes become visible on the next successful sync. Isolate the controller's storage and secrets, monitor queue depth and disk space, and keep the same journal for the life of the device ID. Restoring an older journal or cloning one across controllers can roll back reservations, cause sequence collisions or lose audit events. Provision a dedicated device ID for each journaling connector, including during restoration. Use a controlled key-rotation and replacement procedure.

After API recovery, check the replayed ledger before recording manual entries
from the paper log. The Guard Console backfill records the actual time and
operator for missing manual entries. It leaves gate outputs and pass counts
untouched. See [Record entries after an outage](RUNBOOK.md#record-entries-after-an-outage).

## Connector and local I/O configuration

Use Node.js 26 to match the connector image and persistent storage accessible only to the connector service account. Configure `EDGE_CONFIG` as for vendor sync. A standalone offline controller can omit `sources`. If vendor ingestion runs in the same process, use its own device identities. Each access point needs a locally assigned direction because cloud access points describe hardware type. Configure a distinct point for each direction at a bidirectional opening.

```json
{
  "cloud": { "baseUrl": "https://societyos.example", "requestTimeoutSec": 5 },
  "stateDir": "/data/edge",
  "offline": {
    "deviceId": "10000000-0000-4000-8000-000000000001",
    "deviceTokenEnv": "EDGE_OFFLINE_DEVICE_TOKEN",
    "localSecretEnv": "EDGE_LOCAL_SECRET",
    "listenPort": 9101,
    "actuatorPort": 9102,
    "outageSeconds": 30,
    "maxCacheAgeHours": 24,
    "accessPoints": [
      { "id": "10000000-0000-4000-8000-000000000002", "direction": "ENTRY", "mode": "FAIL_SECURE", "emergencyHashes": [] },
      { "id": "10000000-0000-4000-8000-000000000003", "direction": "EXIT", "mode": "FAIL_SAFE" }
    ]
  }
}
```

Set distinct random values of at least 32 characters for the device token and local secret. The connector polls the API and reports recovery duration, queue depth, rejected events, snapshot age, clock errors and local output/audit errors using device health telemetry. It warns when `maxCacheAgeHours` exceeds 72. `emergencyHashes` accepts existing lowercase SHA-256 HMAC credential digests per point. Scope the list tightly, protect it as a local access policy and use high-entropy emergency credentials.

The admin Security Alerts view shows `EDGE_LOCAL_AUDIT_ERROR`, `EDGE_LOCAL_OUTPUT_ERROR`, `EDGE_CLOCK_ERROR` and `EDGE_OFFLINE_EVENTS_REJECTED`. The API raises at most one warning per controller and alert type in a rolling hour. Clock faults detected during replay share the same throttle as health reports. `EDGE_OFFLINE_EVENTS_REJECTED` is raised only when a replay response rejects events. The retained rejected count in health telemetry never raises it, because rejected events stay on disk until an operator reviews them and the count would otherwise alert every hour.

The connector's local input and the legacy actuator interface use IPv4 loopback. Run clients of those interfaces on the same host or network namespace. Keep them off reverse proxies and published ports. Authenticate each request with `Authorization: Bearer <local secret>`. Install only trusted local clients. The reader must compute the same HMAC and key version as the API for PINs or QR tokens. A biometric reader supplies a trusted enrolled template hash from a successful local match. Treat digests as sensitive and enforce reader-side attempt limits.

- The connector accepts `POST /verify` with `accessPointId`, `kind` and `credentialHash`. Valid kinds are `PIN`, `QR` and `BIOMETRIC`. For an exit request, submit just `accessPointId`. A successful decision and acknowledged output returns HTTP 200 with `decision` and `reasonCode`. Output failure returns HTTP 503.
- The connector accepts `POST /emergency` and `POST /reset`. Successful requests return HTTP 204. When the built-in fire contact is configured, reset requires a fresh, debounced normal contact reading. Keep the fire alarm's reset procedure interlocked with the physical release system.
- The loopback adapter accepts `POST /actuate` with `accessPointId` and `command` of `OPEN`, `HOLD_OPEN` or `RELEASE_HOLD`. Return HTTP 204 after accepting the output. Implement hold and release idempotently, and give hold priority over ordinary commands. Leave hardware safety controls upstream of motion.
- To exercise the interface with the development simulator, set `EDGE_SIM_CONNECTOR_PORT`, `EDGE_SIM_ACTUATOR_PORT`, `EDGE_LOCAL_SECRET` and `ACCESS_POINT_ID`. Provide the same test credential HMAC key and version to the API and simulator. Use `pin` or `qr` for entry, `egress <exit-id>` for ordinary exit, `emergency` to hold all emergency release points, `state` to inspect virtual outputs and `reset` to release the hold. Disconnect the connector's cloud link to exercise outage detection.

Run the container demo from the repository root with `bash apps/edge-connector/test/demo-offline.sh`. It requires Docker, the workspace dependencies and a generated Prisma client. The demo isolates the API, Postgres, Redis, Mosquitto and the simulated edge in a throwaway network with no published ports.

## Built-in hardware adapters

Add an optional `offline.fireInput` contact and configure relays and contacts on the points that use them. Existing points without a `relay` still use the loopback actuator. Supply `actuatorPort` if any point uses it. The following keys go inside the existing `offline` object.

```json
{
  "fireInput": { "host": "192.168.20.10", "unitId": 1, "address": 0, "activeHigh": false, "debounceMs": 150, "failSafeOnLoss": true },
  "accessPoints": [
    {
      "id": "10000000-0000-4000-8000-000000000002",
      "direction": "ENTRY",
      "relay": { "type": "HTTP", "url": "http://192.168.20.11/relay/1", "pulseMs": 250 }
    },
    {
      "id": "10000000-0000-4000-8000-000000000003",
      "direction": "EXIT",
      "relay": { "type": "MODBUS_TCP", "host": "192.168.20.10", "unitId": 1, "coil": 0, "pulseMs": 500 },
      "requestToExit": { "host": "192.168.20.10", "unitId": 1, "address": 1 },
      "obstructionInput": { "host": "192.168.20.10", "unitId": 1, "address": 2, "activeHigh": false }
    }
  ]
}
```

| Key | Configuration and behavior |
| --- | --- |
| `releaseOnFireAlarm` | Boolean, defaults to `false`. Set `true` only on an ENTRY point, which requires `offline.fireInput`, and **only with fire-safety professional sign-off for that point**. Local emergency hold and reset then include that entry. Credential checks still use the normal entry policy. All EXIT points participate in emergency release. |
| `relay` | Requires integer `pulseMs` from 25 through 60,000. `MODBUS_TCP` requires `host`, `unitId` and zero-based `coil` from 0 through 65,535. `HTTP` requires a dedicated absolute HTTP(S) `url` without embedded credentials or a fragment. The board must accept `POST` with JSON `{"on":true}` or `{"on":false}` and return a 2xx acknowledgment. Redirects are rejected. Optional integer `maxEnergizedMs` from 500 (or `pulseMs`, if larger) through 3,600,000 defaults to 60,000 and bounds how long an ENTRY relay stays energized while its obstruction input is continuously unreadable (see `obstructionInput`). Assign a distinct physical relay to each configured point. Each relay has its own output loop, so a hung board does not delay another relay's pulse. |
| `fireInput` | A controller-wide discrete input. A stable active reading asserts the durable emergency hold. `failSafeOnLoss` defaults to `true`, which also asserts hold when the input read fails. Setting it to `false` suppresses alarms from communication loss. Reset still requires a fresh, debounced normal reading. Restoration of communications or the normal signal leaves the hold latched until an authorized reset. |
| `requestToExit` | An EXIT-only discrete input. A debounced activation sends the existing credential-free local exit request once per press. It requires a `FAIL_SAFE` exit, and a `FAIL_SECURE` exit with this key is rejected. Communication loss generates no request. |
| `obstructionInput` | A discrete input for a point with a built-in relay. Active, unreadable or stale input blocks de-energizing that relay. Closing can proceed after a fresh, debounced clear reading. If obstruction blocks a reset, `/reset` returns 503 and the controller retries the release after the input clears. A blocked release is reported in the log but not as `localOutputError`. An ENTRY relay with an obstruction input is released only after its input has been unreadable or stale for `maxEnergizedMs` while the relay is energized. The timer starts at the later of the relay being energized and the input becoming unavailable, so an obstruction that was asserted before the sensor dropped out is never released at once. A readable input restarts the timer. An asserted obstruction, an emergency hold, an EXIT relay, or a fire input that blocks closing is never overridden. The forced release is logged at error level and reported as `localOutputError: true` in the health report until the input is readable again. `localOutputError` also clears after the next successful output on each affected point. Alert on it. |

Each Modbus relay or contact accepts an IP address or DNS name in `host`, an integer TCP `port` (default 502), and a `unitId` from 1 through 247 or 255 for direct TCP devices that use it. Discrete inputs use a zero-based integer `address` from 0 through 65,535. Set `activeHigh: false` when bit 0 means active. The default is `true`. `debounceMs` accepts integers from 0 through 5,000 and defaults to 150. The connector polls roughly every 100 ms plus I/O time. Modbus requests time out after 500 ms and HTTP relay requests after 1,500 ms. Use the board's register map to confirm zero-based addresses, polarity and response times. [Modbus Application Protocol Specification](https://www.modbus.org/docs/Modbus_Application_Protocol_V1_1b3.pdf)

Wire the relay to the gate controller's maintained open input. On energizes that input, and off relinquishes it to the gate controller's own motion logic. The connector times ordinary pulses in software, extends a pulse on a new accepted open, and keeps the relay energized for an emergency hold. Hardware acknowledgments confirm the output command only. The timer depends on process scheduling and I/O. Have the installer verify the controller's hardware watchdog and behavior on power or communication loss, including an interrupted pulse. Keep boards and their management interfaces on a restricted hardware network reachable from the edge host.

The Modbus bench tests use an in-process TCP simulator and the local controller and journal. Run them with `pnpm --filter @societyos/edge-connector test`.

## Commissioning checklist

- Have the qualified installer identify and label every direction, confirm the device and access-point assignments, and approve each point's behavior under power loss, reboot and faults.
- Demonstrate the independent fire alarm circuit and mechanical/manual egress with the controller powered off. Check loops, photo beams, emergency stop, safe motion and reset for each gate type.
- With the connector running and cloud/MQTT unavailable, confirm egress and the emergency hold on all exits with an empty cache. Confirm that loss of the signal and connector restart preserve the hold, and that only an authorized local reset releases it.
- Bench-test each relay pulse, hold and reset. Trigger each exit contact and obstruction input, unplug the fire and obstruction input links, and verify the approved responses and recovery. Record fire-safety professional sign-off for every entry that releases on fire alarm.
- Check fresh and stale snapshots, revoked and expired passes, wrong-point use, biometric input, use limits across restarts and the emergency list. Verify the local ports reject unauthenticated input.
- Restore connectivity and confirm that recovery health, offline decisions, and emergency activity reach the cloud. Reproduce a response loss after replay and check for one ledger row per sequence and accurate pass counts.
- Interrupt MQTT while HTTPS stays reachable. Verify local policy takes over, replay continues and the reader returns to cloud verification after MQTT recovery. Stop the local actuator so connections are refused, present a valid offline pass and verify HTTP 503 and a failed-output audit record. Restore the actuator and confirm the same pass still has its use available. A timeout instead records an unconfirmed output and keeps the use reserved.
- Verify alerts for disk failure, unavailable actuator, replay rejection, clock errors and conflicting uses. Record the installer, date, points, approved settings, test results and independent egress evidence before enabling live operation.
