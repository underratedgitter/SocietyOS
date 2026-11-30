process.env.RATE_LIMIT_ENABLED = 'false';

// The protocol suite needs a real broker so it can verify the exact wire
// contract (QoS 1 topic, HMAC signature, nonce and signed acknowledgement).
// CI provides one; local runs opt in with MQTT_TEST_URL.
const BROKER_URL = process.env.MQTT_TEST_URL?.trim() || '';
process.env.MQTT_URL = BROKER_URL;

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import mqtt from 'mqtt';
import request from 'supertest';
import { commandTopic, MqttService } from '../../src/devices/mqtt.service';
import { RateLimitService } from '../../src/common/rate-limit.service';
import {
  AckSignature,
  SignableCommand,
  signAck,
  verifyCommand,
} from '../../src/common/crypto.util';
import {
  Agent,
  USERS,
  createAccessPoint,
  createPass,
  createTestApp,
  createTestFlat,
  login,
  provisionDevice,
  uniqueSuffix,
  waitFor, createOwnerPrisma } from './support';

interface SignedCommand extends SignableCommand {
  signature: string;
}

const describeWithBroker = BROKER_URL ? describe : describe.skip;

describeWithBroker('MQTT signed command protocol (integration)', () => {
  let app: INestApplication;
  let server: ReturnType<INestApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let mqttService: MqttService;
  let admin: Agent;
  let resident: Agent;
  let guard: Agent;
  let client: mqtt.MqttClient;

  let societyId: string;
  let flatId: string;
  let accessPointId: string;
  let deviceId: string;
  let deviceToken: string;
  let commandSecret: string;
  let commandTopicName: string;
  let acknowledgementTopic: string;
  const passIds: string[] = [];
  const visitorNames: string[] = [];

  beforeAll(async () => {
    app = await createTestApp();
    server = app.getHttpServer();
    prisma = createOwnerPrisma();
    mqttService = app.get(MqttService);

    await waitFor(() => Promise.resolve(mqttService.connected), {
      timeoutMs: 10_000,
      label: `API connection to ${BROKER_URL}`,
    });

    admin = request.agent(server);
    await login(admin, USERS.adminA);
    const societies = await admin.get('/api/v1/societies').expect(200);
    const society = (societies.body as { id: string; role: string }[]).find(
      (entry) => entry.role === 'SOCIETY_ADMIN',
    );
    societyId = society!.id;

    const flat = await createTestFlat(admin, societyId, USERS.residentA.email, 'Meera Iyer');
    flatId = flat.flatId;
    const accessPoint = await createAccessPoint(admin, societyId, 'E2E Protocol Gate');
    accessPointId = accessPoint.id;
    const provisioned = await provisionDevice(admin, societyId, accessPointId, 'E2E Protocol Controller');
    deviceId = provisioned.device.id;
    deviceToken = provisioned.credentials.deviceToken;
    commandSecret = provisioned.credentials.commandSecret;
    commandTopicName = commandTopic(societyId, deviceId);
    acknowledgementTopic = `society/${societyId}/device/${deviceId}/acknowledgements`;

    resident = request.agent(server);
    await login(resident, USERS.residentA);
    guard = request.agent(server);
    await login(guard, USERS.guardA);

    client = mqtt.connect(BROKER_URL, {
      clientId: `societyos-protocol-test-${randomUUID().slice(0, 8)}`,
      username: process.env.MQTT_USERNAME?.trim() || undefined,
      password: process.env.MQTT_PASSWORD || undefined,
      protocolVersion: 5,
      clean: true,
      reconnectPeriod: 0,
      connectTimeout: 5_000,
    });
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve());
      client.once('error', reject);
    });
    await new Promise<void>((resolve, reject) => {
      client.subscribe(commandTopicName, { qos: 1 }, (error) =>
        error ? reject(error) : resolve(),
      );
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => client?.end(true, () => resolve()));
    if (prisma && deviceId) {
      await prisma.idempotencyRecord
        .deleteMany({ where: { key: { startsWith: `access-verify:${deviceId}:` } } })
        .catch(() => undefined);
      await prisma.accessEvent
        .deleteMany({ where: { OR: [{ deviceId }, { passId: { in: passIds } }] } })
        .catch(() => undefined);
      await prisma.gateCommand.deleteMany({ where: { deviceId } }).catch(() => undefined);
      await prisma.deviceHealthLog.deleteMany({ where: { deviceId } }).catch(() => undefined);
      await prisma.deviceEvent.deleteMany({ where: { deviceId } }).catch(() => undefined);
      await prisma.deviceCredential.deleteMany({ where: { deviceId } }).catch(() => undefined);
      await prisma.deviceAccessPoint.deleteMany({ where: { deviceId } }).catch(() => undefined);
      await prisma.device.deleteMany({ where: { id: deviceId } }).catch(() => undefined);
    }
    if (prisma && passIds.length > 0) {
      await prisma.visitorPassUse.deleteMany({ where: { passId: { in: passIds } } }).catch(() => undefined);
      await prisma.visitorApproval
        .deleteMany({ where: { passId: { in: passIds } } })
        .catch(() => undefined);
      await prisma.visitorPassCredential
        .deleteMany({ where: { passId: { in: passIds } } })
        .catch(() => undefined);
      await prisma.visitorPassAccessPoint
        .deleteMany({ where: { passId: { in: passIds } } })
        .catch(() => undefined);
      const passes = await prisma.visitorPass
        .findMany({ where: { id: { in: passIds } }, select: { visitorId: true } })
        .catch(() => []);
      await prisma.visitorPass.deleteMany({ where: { id: { in: passIds } } }).catch(() => undefined);
      await prisma.visitor
        .deleteMany({ where: { id: { in: passes.map((pass) => pass.visitorId) } } })
        .catch(() => undefined);
    }
    if (prisma && flatId) {
      await prisma.residentFlatMembership.deleteMany({ where: { flatId } }).catch(() => undefined);
      await prisma.flat.deleteMany({ where: { id: flatId } }).catch(() => undefined);
    }
    if (prisma && accessPointId) {
      await prisma.gateCommand.deleteMany({ where: { accessPointId } }).catch(() => undefined);
      await prisma.deviceAccessPoint.deleteMany({ where: { accessPointId } }).catch(() => undefined);
      await prisma.visitorPassAccessPoint
        .deleteMany({ where: { accessPointId } })
        .catch(() => undefined);
      await prisma.accessEvent.deleteMany({ where: { accessPointId } }).catch(() => undefined);
      await prisma.accessPoint.deleteMany({ where: { id: accessPointId } }).catch(() => undefined);
    }
    await app.close();
    await prisma?.$disconnect();
  });

  function nextCommand(timeoutMs = 5_000): Promise<SignedCommand> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.off('message', onMessage);
        reject(new Error('Timed out waiting for a signed gate command'));
      }, timeoutMs);
      const onMessage = (topic: string, payload: Buffer) => {
        if (topic !== commandTopicName) return;
        clearTimeout(timer);
        client.off('message', onMessage);
        try {
          resolve(JSON.parse(payload.toString('utf8')) as SignedCommand);
        } catch (error) {
          reject(error);
        }
      };
      client.on('message', onMessage);
    });
  }

  function publish(topic: string, payload: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      client.publish(topic, JSON.stringify(payload), { qos: 1 }, (error) =>
        error ? reject(error) : resolve(),
      );
    });
  }

  function publishAck(command: SignedCommand, status: 'ACK' | 'EXECUTED', gateState?: string) {
    const ack: AckSignature = {
      commandId: command.commandId,
      status,
      nonce: command.nonce,
      ...(gateState ? { gateState } : {}),
      signedAt: new Date().toISOString(),
    };
    return publish(acknowledgementTopic, { ...ack, signature: signAck(ack, commandSecret) });
  }

  async function createProtocolPass(): Promise<{
    passId: string;
    pin: string;
    visitorName: string;
  }> {
    const visitorName = `Protocol Visitor ${uniqueSuffix()}`;
    const created = await createPass(resident, {
      flatId,
      accessPointId,
      name: visitorName,
    });
    passIds.push(created.pass.id);
    visitorNames.push(visitorName);
    return { passId: created.pass.id, pin: created.credentials.pin, visitorName };
  }

  async function deviceVerify(pin: string): Promise<{ decision: string; commandId?: string }> {
    const response = await request(server)
      .post('/api/v1/access/verify')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({
        accessPointId,
        credentialType: 'PIN',
        credential: pin,
        requestId: randomUUID(),
      })
      .expect(200);
    return response.body as { decision: string; commandId?: string };
  }

  async function guardVerify(pin: string) {
    const response = await guard.post('/api/v1/access/manual-verify')
      .send({ accessPointId, credentialType: 'PIN', credential: pin }).expect(200);
    return response.body as { decision: string; accessEventId: string; commandId?: string; gateOpenExpiresAt?: string };
  }

  function openGate(agent: Agent, accessEventId: string, gateId = accessPointId) {
    return agent.post('/api/v1/access/open-gate').send({ accessPointId: gateId, accessEventId });
  }

  it('dispatches one signed guard OPEN after verification, even for concurrent requests', async () => {
    await prisma.device.update({ where: { id: deviceId }, data: { lastSeenAt: new Date() } });
    const created = await createProtocolPass();
    const before = await prisma.gateCommand.count({ where: { deviceId } });
    const decision = await guardVerify(created.pin);
    expect(decision.decision).toBe('AUTHORIZED');
    expect(decision.commandId).toBeUndefined();
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before);

    const commandPromise = nextCommand();
    void commandPromise.catch(() => undefined);
    const [first, second] = await Promise.all([
      openGate(guard, decision.accessEventId), openGate(guard, decision.accessEventId),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const issued = first.status === 200 ? first : second;
    const refused = first.status === 409 ? first : second;
    expect(issued.body).toMatchObject({ commandId: expect.any(String), status: 'ISSUED' });
    expect(refused.body.code).toBe('GATE_OPEN_ALREADY_USED');
    expect(Date.parse(decision.gateOpenExpiresAt ?? '')).toBeGreaterThan(Date.now());
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before + 1);
    const row = await prisma.gateCommand.findUniqueOrThrow({ where: { id: issued.body.commandId as string } });
    const payload = await commandPromise;
    expect(row.signedPayload).toEqual(payload);
    expect(payload).toMatchObject({ commandId: row.id, deviceId, accessPointId, type: 'OPEN' });
    expect(verifyCommand(payload, commandSecret, payload.signature)).toBe(true);
    expect(await prisma.visitorPassUse.count({ where: { passId: created.passId } })).toBe(1);
    const audits = await prisma.auditLog.findMany({ where: { action: 'GUARD_GATE_OPEN', entityId: decision.accessEventId } });
    expect(audits).toEqual(expect.arrayContaining([
      expect.objectContaining({ societyId, actorRole: 'GUARD', meta: expect.objectContaining({ commandId: row.id, outcome: 'ISSUED' }) }),
      expect.objectContaining({ societyId, actorRole: 'GUARD', meta: expect.objectContaining({ outcome: 'GATE_OPEN_ALREADY_USED' }) }),
    ]));
  });

  it('records a manual biometric verification without issuing a gate command', async () => {
    const before = await prisma.gateCommand.count({ where: { deviceId } });
    const decision = await guard.post('/api/v1/access/manual-verify').send({
      accessPointId, credentialType: 'BIOMETRIC',
      credential: '6988d91038b8bdf0c0c39ee90cff9457c5beeb8d6d24c5a1ae01f0b81aeb7772',
    }).expect(200);
    expect(decision.body.decision).toBe('AUTHORIZED');
    expect(decision.body.commandId).toBeUndefined();
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before);
  });

  const DEMO_BIOMETRIC_HASH = '6988d91038b8bdf0c0c39ee90cff9457c5beeb8d6d24c5a1ae01f0b81aeb7772';

  it('records a society biometric verification without actuating and exposes the open window only to guards', async () => {
    await prisma.device.update({ where: { id: deviceId }, data: { lastSeenAt: new Date() } });
    const before = await prisma.gateCommand.count({ where: { deviceId } });
    const verifyUrl = `/api/v1/societies/${societyId}/biometrics/verify`;
    const body = { accessPointId, type: 'FINGERPRINT', templateHash: DEMO_BIOMETRIC_HASH };

    const asAdmin = await admin.post(verifyUrl).send(body).expect(201);
    expect(asAdmin.body.decision).toBe('AUTHORIZED');
    expect(asAdmin.body.gateCommand).toBeUndefined();
    expect(asAdmin.body.gateOpenExpiresAt).toBeUndefined();
    const adminManual = await admin.post('/api/v1/access/manual-verify').send({
      accessPointId, credentialType: 'BIOMETRIC', credential: DEMO_BIOMETRIC_HASH,
    }).expect(200);
    expect(adminManual.body.decision).toBe('AUTHORIZED');
    expect(adminManual.body.gateOpenExpiresAt).toBeUndefined();
    const adminPass = await createProtocolPass();
    const adminPassDecision = await admin.post('/api/v1/access/manual-verify').send({
      accessPointId, credentialType: 'PIN', credential: adminPass.pin,
    }).expect(200);
    expect(adminPassDecision.body.decision).toBe('AUTHORIZED');
    expect(adminPassDecision.body.gateOpenExpiresAt).toBeUndefined();

    const asGuard = await guard.post(verifyUrl).send(body).expect(201);
    expect(asGuard.body.decision).toBe('AUTHORIZED');
    expect(asGuard.body.gateCommand).toBeUndefined();
    expect(Date.parse(asGuard.body.gateOpenExpiresAt)).toBeGreaterThan(Date.now());
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before);
    expect(await prisma.accessEvent.findUniqueOrThrow({ where: { id: asGuard.body.accessEventId } }))
      .toMatchObject({ source: 'GUARD_CONSOLE', meta: expect.objectContaining({ actorUserId: expect.any(String) }) });

    const commandPromise = nextCommand();
    void commandPromise.catch(() => undefined);
    await openGate(guard, asGuard.body.accessEventId).expect(200);
    await commandPromise;
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before + 1);
  });

  it('still actuates the gate for a biometric scan from the device itself', async () => {
    await prisma.device.update({ where: { id: deviceId }, data: { lastSeenAt: new Date() } });
    const before = await prisma.gateCommand.count({ where: { deviceId } });
    const commandPromise = nextCommand();
    void commandPromise.catch(() => undefined);
    const scan = await request(server)
      .post('/api/v1/access/verify')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ accessPointId, credentialType: 'BIOMETRIC', credential: DEMO_BIOMETRIC_HASH, requestId: randomUUID() })
      .expect(200);
    expect(scan.body.decision).toBe('AUTHORIZED');
    await commandPromise;
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before + 1);
  });

  it('tolerates a few seconds of clock skew when opening but not a stale future-dated verification', async () => {
    await prisma.device.update({ where: { id: deviceId }, data: { lastSeenAt: new Date() } });
    const skewed = await guardVerify((await createProtocolPass()).pin);
    const stale = await guardVerify((await createProtocolPass()).pin);
    const before = await prisma.gateCommand.count({ where: { deviceId } });

    let time = jest.spyOn(Date, 'now').mockReturnValue(Date.now() - 10_000);
    try {
      const rejected = await openGate(guard, stale.accessEventId).expect(409);
      expect(rejected.body.code).toBe('GATE_OPEN_EXPIRED');
    } finally {
      time.mockRestore();
    }
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before);

    const commandPromise = nextCommand();
    void commandPromise.catch(() => undefined);
    time = jest.spyOn(Date, 'now').mockReturnValue(Date.now() - 3_000);
    try {
      await openGate(guard, skewed.accessEventId).expect(200);
    } finally {
      time.mockRestore();
    }
    await commandPromise;
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before + 1);
  });

  it('rejects unauthenticated, invalid, unauthorized, expired and rate-limited guard opens', async () => {
    const created = await createProtocolPass();
    const decision = await guardVerify(created.pin);
    const before = await prisma.gateCommand.count({ where: { deviceId } });
    await openGate(request.agent(server), decision.accessEventId).expect(401);
    await guard.post('/api/v1/access/open-gate').send({ accessEventId: decision.accessEventId }).expect(400);
    await openGate(resident, decision.accessEventId).expect(403);
    const foreignGuard = request.agent(server);
    await login(foreignGuard, USERS.guardB);
    await openGate(foreignGuard, decision.accessEventId).expect(403);
    const denied = await guardVerify('invalid-pin');
    expect(denied.decision).toBe('DENIED');
    const denial = await openGate(guard, denied.accessEventId).expect(403);
    expect(denial.body.code).toBe('GATE_OPEN_NOT_AUTHORIZED');
    const time = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      const expired = await openGate(guard, decision.accessEventId).expect(409);
      expect(expired.body.code).toBe('GATE_OPEN_EXPIRED');
    } finally {
      time.mockRestore();
    }

    const limiter = jest.spyOn(app.get(RateLimitService), 'hit').mockResolvedValueOnce({ allowed: false, count: 21, limit: 20 });
    try {
      await openGate(guard, decision.accessEventId).expect(429);
      expect(limiter).toHaveBeenCalledWith(expect.stringMatching(/^guard-gate-open:user:/), 20, 60);
    } finally {
      limiter.mockRestore();
    }
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before);
    const audits = await prisma.auditLog.findMany({ where: { action: 'GUARD_GATE_OPEN', entityId: decision.accessEventId } });
    expect(audits.map((audit) => audit.meta)).toEqual(expect.arrayContaining([
      expect.objectContaining({ outcome: 'VALIDATION_FAILED' }),
      expect.objectContaining({ outcome: 'GATE_OPEN_EXPIRED' }),
    ]));
    // Unauthenticated and rate-limited attempts are logged, not written to the tenant audit trail.
    const outcomes = audits.map((audit) => (audit.meta as { outcome: string }).outcome);
    expect(outcomes).not.toContain('UNAUTHENTICATED');
    expect(outcomes).not.toContain('RATE_LIMIT_EXCEEDED');
    // Authenticated authorization failures land in the society that owns the access point.
    const refused = audits.filter((audit) => ['FORBIDDEN_ROLE', 'NOT_A_MEMBER'].includes((audit.meta as { outcome: string }).outcome));
    expect(refused).toHaveLength(2);
    expect(refused).toEqual(expect.arrayContaining([
      expect.objectContaining({ societyId, meta: expect.objectContaining({ outcome: 'FORBIDDEN_ROLE' }) }),
      expect.objectContaining({ societyId, meta: expect.objectContaining({ outcome: 'NOT_A_MEMBER' }) }),
    ]));
  });

  it('preserves manual fallback when the controller is unavailable', async () => {
    await prisma.device.update({ where: { id: deviceId }, data: { lastSeenAt: null } });
    const created = await createProtocolPass();
    const decision = await guardVerify(created.pin);
    const before = await prisma.gateCommand.count({ where: { deviceId } });
    const unavailable = await openGate(guard, decision.accessEventId).expect(503);
    expect(unavailable.body.code).toBe('CONTROLLER_UNAVAILABLE');
    expect(unavailable.body.message).toMatch(/open.*manually/i);
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before);
    expect(await prisma.visitorPassUse.count({ where: { passId: created.passId } })).toBe(1);
    expect(await prisma.auditLog.findFirst({ where: { action: 'GUARD_GATE_OPEN', entityId: decision.accessEventId } }))
      .toMatchObject({ societyId, actorRole: 'GUARD', meta: expect.objectContaining({ outcome: 'CONTROLLER_UNAVAILABLE' }) });
  });

  it('preserves manual fallback and prevents another command after a failed guard dispatch', async () => {
    await prisma.device.update({ where: { id: deviceId }, data: { lastSeenAt: new Date() } });
    const created = await createProtocolPass();
    const decision = await guardVerify(created.pin);
    const before = await prisma.gateCommand.count({ where: { deviceId } });
    const publisher = jest.spyOn(mqttService, 'publishCommand').mockRejectedValueOnce(new Error('MQTT disconnected'));
    try {
      const failed = await openGate(guard, decision.accessEventId).expect(502);
      expect(failed.body.code).toBe('GATE_COMMAND_DISPATCH_FAILED');
      expect(failed.body.message).toMatch(/open.*manually/i);
      const retry = await openGate(guard, decision.accessEventId).expect(409);
      expect(retry.body.code).toBe('GATE_OPEN_ALREADY_USED');
    } finally {
      publisher.mockRestore();
    }
    expect(await prisma.gateCommand.count({ where: { deviceId } })).toBe(before + 1);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'GUARD_GATE_OPEN', entityId: decision.accessEventId, meta: { path: ['outcome'], equals: 'ISSUED' } },
    });
    expect(await prisma.gateCommand.findUnique({ where: { id: (audit.meta as { commandId: string }).commandId } }))
      .toMatchObject({ status: 'EXPIRED' });
  });

  it('authorizes a pass, signs the OPEN command and executes a signed acknowledgement', async () => {
    const created = await createProtocolPass();
    const commandPromise = nextCommand();
    const verification = await deviceVerify(created.pin);
    expect(verification.decision).toBe('AUTHORIZED');
    expect(verification.commandId).toEqual(expect.any(String));

    const command = await commandPromise;
    expect(command.commandId).toBe(verification.commandId);
    expect(command.deviceId).toBe(deviceId);
    expect(command.accessPointId).toBe(accessPointId);
    expect(command.type).toBe('OPEN');
    expect(command.nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(verifyCommand(command, commandSecret, command.signature)).toBe(true);
    expect(verifyCommand(command, 'not-the-command-secret', command.signature)).toBe(false);

    const issuedAt = new Date(command.issuedAt).getTime();
    const expiresAt = new Date(command.expiresAt).getTime();
    expect(expiresAt - issuedAt).toBe(30_000);

    await publishAck(command, 'EXECUTED', 'OPEN');
    const executed = await waitFor(
      async () => {
        const row = await prisma.gateCommand.findUnique({ where: { id: command.commandId } });
        return row?.status === 'EXECUTED' ? row : false;
      },
      { label: 'EXECUTED acknowledgement' },
    );
    expect(executed.ackAt).not.toBeNull();
    expect(executed.executedAt).not.toBeNull();
    expect(executed.gateStateAtExec).toBe('OPEN');

    const stored = executed.signedPayload as unknown as SignedCommand;
    expect(stored).toMatchObject({
      commandId: command.commandId,
      signature: command.signature,
    });

    const event = await prisma.accessEvent.findFirst({
      where: { passId: created.passId },
      orderBy: { requestedAt: 'desc' },
    });
    expect(event).toMatchObject({ decision: 'AUTHORIZED', reasonCode: 'VALID_VISITOR_PASS' });
    expect(await prisma.visitorPassUse.count({ where: { passId: created.passId } })).toBe(1);

    const notification = await waitFor(
      () =>
        prisma.notification.findFirst({
          where: {
            societyId,
            template: 'VISITOR_ARRIVED',
            payload: { path: ['visitorName'], equals: created.visitorName },
          },
        }),
      { label: 'visitor arrival notification' },
    );
    expect(['PENDING', 'SENT']).toContain(notification.status);
  });

  it('drops out-of-scope and tampered acknowledgements, then accepts the valid one', async () => {
    const created = await createProtocolPass();
    const commandPromise = nextCommand();
    const verification = await deviceVerify(created.pin);
    expect(verification.decision).toBe('AUTHORIZED');
    const command = await commandPromise;

    // A signed acknowledgement addressed from a different device must be ignored.
    await publish(`society/${societyId}/device/${randomUUID()}/acknowledgements`, {
      commandId: command.commandId,
      status: 'EXECUTED',
      nonce: command.nonce,
      gateState: 'OPEN',
      signedAt: new Date().toISOString(),
      signature: 'not-a-signature',
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await prisma.gateCommand.findUnique({ where: { id: command.commandId } }))?.status).toBe(
      'ISSUED',
    );

    // A validly-shaped but incorrectly signed acknowledgement is also ignored.
    const ack: AckSignature = {
      commandId: command.commandId,
      status: 'EXECUTED',
      nonce: command.nonce,
      gateState: 'OPEN',
      signedAt: new Date().toISOString(),
    };
    await publish(acknowledgementTopic, { ...ack, signature: 'tampered-signature' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await prisma.gateCommand.findUnique({ where: { id: command.commandId } }))?.status).toBe(
      'ISSUED',
    );

    await publishAck(command, 'ACK', 'OPENING');
    const acknowledged = await waitFor(
      async () => {
        const row = await prisma.gateCommand.findUnique({ where: { id: command.commandId } });
        return row?.status === 'ACKNOWLEDGED' ? row : false;
      },
      { label: 'ACKNOWLEDGED state' },
    );
    expect(acknowledged.ackAt).not.toBeNull();

    await publishAck(command, 'EXECUTED', 'OPEN');
    const executed = await waitFor(
      async () => {
        const row = await prisma.gateCommand.findUnique({ where: { id: command.commandId } });
        return row?.status === 'EXECUTED' ? row : false;
      },
      { label: 'EXECUTED state after ACK' },
    );
    expect(executed.gateStateAtExec).toBe('OPEN');
  });
});
