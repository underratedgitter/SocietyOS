# Edge offline gate control

**This behavior must be accepted on site by a qualified installer before live use.** The loopback actuator is a software interface and the device simulator is a development tool. An installer must provide and verify hardware that supports the required outputs and interlocks. Fire alarm release, manual escape, obstruction detection and safe motion must work independently of the connector, network, cloud, and MQTT.

## Policy

- **Entry defaults to fail-secure.** The connector switches to local decisions after 30 seconds without reaching the API, or as soon as an HTTPS snapshot reports that the API's MQTT connection is down. An assigned entry accepts an active resident's enrolled biometric hash or a visitor pass with a current validity window, explicit access-point scope, and a remaining use. At 24 hours, cached credentials stop working. Only the point's configured emergency credential hashes continue to authorize entry during an outage. Apply the same restrictions to any exit configured as fail-secure.
- **Exit defaults to fail-safe.** An authenticated local egress request can open a configured exit without a credential, even during startup or loss of the snapshot or journal. A local emergency signal holds **all** configured exits open, including fail-secure exits. Loss of the signal leaves the hold active. The hold survives a restart and an explicit authenticated reset releases it without issuing a close command.
- **Online entry uses the existing cloud verification and signed MQTT command flow.** A local reader receives `USE_CLOUD` while the connector is online. During an outage the edge controller makes the decision and calls the local actuator directly. HTTPS snapshot refresh and replay continue during an MQTT-only outage. When the API reports MQTT is connected and the pending queue is settled, the reader returns to `USE_CLOUD`. A lost cloud response can leave an in-flight online request ambiguous. Avoid retrying the same scan through two independent authorization paths.
- **An API without MQTT keeps readers on local policy.** If the API has no `MQTT_URL`, it can never actuate a gate and the snapshot always reports `mqttConnected: false`. Offline-enabled readers then stay on local policy permanently and never return `USE_CLOUD`. This is an intentional fail mode, so entry is decided by the cached snapshot rather than denied. Configure `MQTT_URL` on the API before relying on cloud verification for offline-enabled readers.

The connector replaces its full credential snapshot after successful sync. It caps the snapshot at 128 access points, 10,000 credentials and 8 MiB. AES-256-GCM protects the cache using a key derived from the controller's existing device token. The cache uses a file flush, atomic rename and directory flush on POSIX. It stores resident IDs and credential hashes. Raw PINs and QR tokens stay out of the snapshot and the offline journal. A failed authentication check, stale timestamp, clock rollback observed in-process, or cloud rejection of the snapshot disables cached admission. A controller clock more than 60 seconds from the cloud's disables cached admission and reports a clock error, but the connector still replays queued events first. Only installing the new snapshot is skipped until the clock is corrected. Keep a reliable hardware clock and alarm on loss of synchronization. The same token can decrypt older authenticated snapshots, so restrict filesystem writes and never restore a stale snapshot as part of recovery.

A local SQLite transaction records each decision and reserves the visitor use before requesting entry actuation. The controller holds the event out of replay while output is pending. If the actuator definitively refuses the command (connection refused, or a non-2xx reply with an empty or JSON body), the connector records `OFFLINE_OUTPUT_FAILED` as a denial and releases the reservation in one write before returning HTTP 503. If the outcome is unknown, such as the 1.5 second loopback timeout or any other error, the connector keeps the reservation, records `OFFLINE_OUTPUT_UNCONFIRMED` and also returns HTTP 503, because the gate may have opened. Restart after an unresolved output records the same result. Check the gate position on site. If saving the result of an acknowledged opening fails, the connector still returns the authorization, raises a local audit error and retries the write on later polls so the event is not held out of replay.

The controller replays events using its device ID and a stable sequence. The API deduplicates retries in the same transaction that writes the access ledger and reconciles the pass count. Reconciliation raises `OFFLINE_PASS_USE_CONFLICT` for locally exhausted credentials and admissions that the cloud could no longer count. Rejected events remain on disk for operator review. A disk failure can prevent auditing an exit. The connector logs that error and prioritizes egress. If the journal cannot be opened at startup, cached entry is disabled and the connector holds exits open until journal service is restored.

A credential may be redeemed independently on multiple offline nodes, or on an offline and an online node before reconciliation. Keep single-use passes on one offline controller where possible. Cloud revocations and assignment changes become visible on the next successful sync. Isolate the controller's storage and secrets, monitor queue depth and disk space, and keep the same journal for the life of the device ID. Restoring an older journal or cloning one across controllers can roll back reservations, cause sequence collisions or lose audit events. Provision a dedicated device ID for each journaling connector, including during restoration. Use a controlled key-rotation and replacement procedure.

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

Both ports bind to IPv4 loopback. Run the reader, emergency input adapter and actuator on the same host or network namespace. Keep them off reverse proxies and published ports. Authenticate each request with `Authorization: Bearer <local secret>`. Install only trusted local clients. The reader must compute the same HMAC and key version as the API for PINs or QR tokens. A biometric reader supplies a trusted enrolled template hash from a successful local match. Treat digests as sensitive and enforce reader-side attempt limits.

- The connector accepts `POST /verify` with `accessPointId`, `kind` and `credentialHash`. Valid kinds are `PIN`, `QR` and `BIOMETRIC`. For an exit request, submit just `accessPointId`. A successful decision and acknowledged output returns HTTP 200 with `decision` and `reasonCode`. Output failure returns HTTP 503.
- The connector accepts `POST /emergency` and `POST /reset`. Successful requests return HTTP 204. Keep the fire alarm's reset procedure interlocked with the physical release system.
- The adapter accepts `POST /actuate` with `accessPointId` and `command` of `OPEN`, `HOLD_OPEN` or `RELEASE_HOLD`. Return HTTP 204 after accepting the output. Implement hold and release idempotently, and give hold priority over ordinary commands. Leave hardware safety controls upstream of motion.
- To exercise the interface with the development simulator, set `EDGE_SIM_CONNECTOR_PORT`, `EDGE_SIM_ACTUATOR_PORT`, `EDGE_LOCAL_SECRET` and `ACCESS_POINT_ID`. Provide the same test credential HMAC key and version to the API and simulator. Use `pin` or `qr` for entry, `egress <exit-id>` for ordinary exit, `emergency` to hold all exits, `state` to inspect virtual outputs and `reset` to release the hold. Disconnect the connector's cloud link to exercise outage detection.

Run the container demo from the repository root with `bash apps/edge-connector/test/demo-offline.sh`. It requires Docker, the workspace dependencies and a generated Prisma client. The demo isolates the API, Postgres, Redis, Mosquitto and the simulated edge in a throwaway network with no published ports.

## Commissioning checklist

- Have the qualified installer identify and label every direction, confirm the device and access-point assignments, and approve each point's behavior under power loss, reboot and faults.
- Demonstrate the independent fire alarm circuit and mechanical/manual egress with the controller powered off. Check loops, photo beams, emergency stop, safe motion and reset for each gate type.
- With the connector running and cloud/MQTT unavailable, confirm egress and the emergency hold on all exits with an empty cache. Confirm that loss of the signal and connector restart preserve the hold, and that only an authorized local reset releases it.
- Check fresh and stale snapshots, revoked and expired passes, wrong-point use, biometric input, use limits across restarts and the emergency list. Verify the local ports reject unauthenticated input.
- Restore connectivity and confirm that recovery health, offline decisions, and emergency activity reach the cloud. Reproduce a response loss after replay and check for one ledger row per sequence and accurate pass counts.
- Interrupt MQTT while HTTPS stays reachable. Verify local policy takes over, replay continues and the reader returns to cloud verification after MQTT recovery. Stop the local actuator so connections are refused, present a valid offline pass and verify HTTP 503 and a failed-output audit record. Restore the actuator and confirm the same pass still has its use available. A timeout instead records an unconfirmed output and keeps the use reserved.
- Verify alerts for disk failure, unavailable actuator, replay rejection, clock errors and conflicting uses. Record the installer, date, points, approved settings, test results and independent egress evidence before enabling live operation.
