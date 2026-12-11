process.env.RATE_LIMIT_ENABLED = 'false';
process.env.MQTT_URL = '';

import { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { MaintenanceService } from '../../src/common/maintenance.service';
import { PrismaService } from '../../src/common/prisma.service';
import { runWithMemberSocieties, runWithRlsBypass, runWithSociety } from '../../src/common/rls-context';
import { sha256 } from '../../src/common/crypto.util';
import { BiometricsService } from '../../src/devices/biometrics.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { createOwnerPrisma, createTestApp, login, uniqueSuffix, USERS, waitFor } from './support';

/**
 * Database-enforced tenant isolation (docs/RLS.md). Fixtures are written by the owner;
 * every probe connects as the API's role (DATABASE_URL), which must be the non-owner
 * app role for this suite to mean anything, so the first test asserts that.
 */

const PASSWORD = 'RlsFixture#2026';

/** Tables RLS must not protect: they hold no tenant rows. Anything else must have a policy. */
const GLOBAL_TABLES = ['IdempotencyRecord', 'OidcIdentity', 'PasswordSetToken', 'Session', 'User', '_prisma_migrations', 'push_device_tokens'];

interface Tenant {
  societyId: string;
  userId: string;
  email: string;
  buildingId: string;
  flatId: string;
  passId: string;
  accessPointId: string;
  deviceId: string;
  deviceToken: string;
  pollId: string;
  gateCommandId: string;
  notificationId: string;
  invoiceId: string;
  templateHash: string;
}

/** One case per protected table: the column that ties a fixture row to its tenant. */
const CASES: { table: string; column: string; key: (t: Tenant) => string }[] = [
  { table: 'Society', column: 'id', key: (t) => t.societyId },
  ...[
    'SocietyMembership', 'Building', 'Visitor', 'VisitorPass', 'AccessPoint', 'Device', 'BiometricIdentity',
    'AccessEvent', 'AuditLog', 'SecurityAlert', 'Notification', 'ErasureRequest', 'PrivacyAcknowledgement',
    'BiometricConsent', 'RetiredBiometricIdentity', 'AccessEventDailyTotal', 'VisitorPassCredential',
  ].map((table) => ({ table, column: 'societyId', key: (t: Tenant) => t.societyId })),
  ...['announcements', 'maintenance_tickets', 'amenity_bookings', 'maintenance_invoices', 'biometric_templates',
    'polls', 'society_expenses',
  ].map((table) => ({ table, column: 'society_id', key: (t: Tenant) => t.societyId })),
  { table: 'Flat', column: 'buildingId', key: (t) => t.buildingId },
  { table: 'ResidentFlatMembership', column: 'flatId', key: (t) => t.flatId },
  ...['VisitorPassAccessPoint', 'VisitorApproval', 'VisitorPassUse'].map((table) => ({
    table, column: 'passId', key: (t: Tenant) => t.passId,
  })),
  ...['DeviceCredential', 'DeviceAccessPoint', 'GateCommand', 'DeviceEvent', 'DeviceHealthLog',
    'BiometricEventReceipt', 'DeviceSyncCommand',
  ].map((table) => ({ table, column: 'deviceId', key: (t: Tenant) => t.deviceId })),
  { table: 'poll_votes', column: 'poll_id', key: (t) => t.pollId },
];

const APPEND_ONLY = new Set(['AuditLog', 'AccessEvent', 'DeviceEvent']);

class Rollback {
  constructor(readonly value: unknown) {}
}

describe('PostgreSQL row-level security (as the app role)', () => {
  let owner: PrismaClient;
  let appDb: PrismaClient;
  let app: INestApplication;
  let a: Tenant;
  let b: Tenant;

  /** Runs fn as the app role in a transaction with the given settings, then rolls it back. */
  async function probe<T>(settings: { society?: string; bypass?: boolean }, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    try {
      await appDb.$transaction(async (tx) => {
        if (settings.society) await tx.$executeRawUnsafe(`SELECT set_config('app.society_id', $1, true)`, settings.society);
        if (settings.bypass) await tx.$executeRawUnsafe(`SELECT set_config('app.bypass_rls', 'on', true)`);
        throw new Rollback(await fn(tx));
      });
    } catch (error) {
      if (error instanceof Rollback) return error.value as T;
      throw error;
    }
    throw new Error('unreachable');
  }

  async function count(settings: { society?: string; bypass?: boolean }, table: string, where = 'TRUE'): Promise<number> {
    return probe(settings, async (tx) => {
      const [row] = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`);
      return row.n;
    });
  }

  /** Error message of a statement run under settings, or 'ok' with the affected row count. */
  async function attempt(settings: { society?: string }, sql: string, ...values: unknown[]): Promise<string> {
    try {
      const affected = await probe(settings, (tx) => tx.$executeRawUnsafe(sql, ...values));
      return `ok:${affected}`;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async function seedTenant(tag: string): Promise<Tenant> {
    const suffix = `${tag}-${randomUUID().slice(0, 8)}`;
    const email = `rls-${suffix}@example.invalid`;
    const deviceToken = `rls-device-token-${randomUUID()}`;
    const user = await owner.user.create({
      data: { name: `RLS ${tag}`, email, passwordHash: await bcrypt.hash(PASSWORD, 4) },
    });
    const society = await owner.society.create({ data: { name: `RLS ${suffix}`, slug: `rls-${suffix}` } });
    const s = society.id;
    await owner.societyMembership.create({ data: { societyId: s, userId: user.id, role: 'RESIDENT' } });
    const building = await owner.building.create({ data: { societyId: s, name: 'Tower' } });
    const flat = await owner.flat.create({ data: { buildingId: building.id, flatNumber: '101' } });
    await owner.residentFlatMembership.create({ data: { flatId: flat.id, userId: user.id, relationship: 'OWNER' } });
    const visitor = await owner.visitor.create({ data: { societyId: s, name: 'Courier', category: 'DELIVERY' } });
    const accessPoint = await owner.accessPoint.create({ data: { societyId: s, name: 'Gate', type: 'BOOM_BARRIER' } });
    const pass = await owner.visitorPass.create({
      data: {
        societyId: s, flatId: flat.id, visitorId: visitor.id, hostUserId: user.id, category: 'DELIVERY',
        validFrom: new Date(), validUntil: new Date(Date.now() + 3_600_000),
      },
    });
    await owner.visitorPassCredential.create({
      data: { passId: pass.id, societyId: s, type: 'PIN', credentialHash: sha256(`pin-${suffix}`), keyId: 'v1' },
    });
    await owner.visitorPassAccessPoint.create({ data: { passId: pass.id, accessPointId: accessPoint.id } });
    await owner.visitorApproval.create({ data: { passId: pass.id, decision: 'APPROVED' } });
    const device = await owner.device.create({ data: { societyId: s, deviceUid: `rls-${suffix}`, name: 'Controller' } });
    await owner.deviceAccessPoint.create({ data: { deviceId: device.id, accessPointId: accessPoint.id } });
    await owner.visitorPassUse.create({
      data: { passId: pass.id, redemptionId: `rls-${suffix}`, deviceId: device.id, accessPointId: accessPoint.id },
    });
    await owner.deviceCredential.create({ data: { deviceId: device.id, tokenHash: sha256(deviceToken), keyId: 'v1' } });
    const gateCommand = await owner.gateCommand.create({
      data: {
        deviceId: device.id, accessPointId: accessPoint.id, type: 'OPEN', nonce: randomUUID(),
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    await owner.deviceEvent.create({ data: { deviceId: device.id, type: 'HEARTBEAT', payload: {} } });
    await owner.deviceHealthLog.create({ data: { deviceId: device.id, online: true } });
    await owner.biometricEventReceipt.create({ data: { deviceId: device.id, dedupeKey: `rls-${suffix}` } });
    await owner.deviceSyncCommand.create({ data: { deviceId: device.id, kind: 'UPSERT_USER', payload: {} } });
    await owner.biometricIdentity.create({ data: { societyId: s, userId: user.id, deviceUserId: '9001' } });
    await owner.accessEvent.create({ data: { societyId: s, decision: 'DENIED', reasonCode: 'RLS_FIXTURE' } });
    await owner.auditLog.create({ data: { societyId: s, action: 'RLS_FIXTURE', entityType: 'Society', entityId: s } });
    await owner.securityAlert.create({ data: { societyId: s, severity: 'LOW', type: 'RLS_FIXTURE' } });
    const notification = await owner.notification.create({
      data: { societyId: s, userId: user.id, channel: 'PUSH', template: 'RLS_FIXTURE', payload: {}, status: 'SENT' },
    });
    await owner.privacyAcknowledgement.create({ data: { userId: user.id, societyId: s, version: 'rls' } });
    await owner.biometricConsent.create({ data: { societyId: s, userId: user.id, version: 'rls' } });
    await owner.retiredBiometricIdentity.create({ data: { societyId: s, deviceUserId: '9002' } });
    await owner.erasureRequest.create({ data: { userId: user.id, societyId: s, eligibleAt: new Date(Date.now() + 86_400_000) } });
    await owner.accessEventDailyTotal.create({ data: { societyId: s, day: new Date('2026-01-01'), decision: 'DENIED', count: 1 } });
    await owner.announcement.create({ data: { societyId: s, title: 'RLS', content: 'fixture' } });
    await owner.maintenanceTicket.create({
      data: { societyId: s, flatId: flat.id, createdById: user.id, category: 'PLUMBING', title: 'RLS', description: 'fixture' },
    });
    await owner.amenityBooking.create({
      data: {
        societyId: s, flatId: flat.id, bookedById: user.id, amenityName: 'Hall',
        slotStart: new Date(Date.now() + 86_400_000), slotEnd: new Date(Date.now() + 90_000_000),
      },
    });
    const invoice = await owner.maintenanceInvoice.create({
      data: { societyId: s, flatId: flat.id, title: 'RLS', amount: 10, dueDate: new Date(Date.now() + 86_400_000) },
    });
    const templateHash = sha256(`template-${suffix}`);
    await owner.biometricTemplate.create({
      data: {
        societyId: s, userId: user.id, type: 'FINGERPRINT', templateHash,
        algorithm: 'rls-fixture', consentGivenAt: new Date(),
      },
    });
    const poll = await owner.poll.create({
      data: {
        societyId: s, question: 'RLS?', options: ['Yes', 'No'], mode: 'SINGLE', audience: 'SOCIETY',
        opensAt: new Date(Date.now() - 60_000), closesAt: new Date(Date.now() + 86_400_000),
      },
    });
    await owner.pollVote.create({ data: { pollId: poll.id, userId: user.id, choices: [0] } });
    await owner.societyExpense.create({
      data: { societyId: s, category: 'Repairs', amountMinor: 100, expenseDate: new Date('2026-01-01'), vendor: 'RLS' },
    });
    return {
      societyId: s, userId: user.id, email, buildingId: building.id, flatId: flat.id, passId: pass.id,
      accessPointId: accessPoint.id, deviceId: device.id, deviceToken, pollId: poll.id,
      gateCommandId: gateCommand.id, notificationId: notification.id, invoiceId: invoice.id, templateHash,
    };
  }

  /**
   * Removes everything in the tenant's society, children first. Append-only triggers block
   * this outside replica mode, a superuser setting; without it the fixtures stay behind.
   */
  async function removeTenant(t: Tenant): Promise<void> {
    const parents: Record<string, string> = {
      societyId: `SELECT $1::uuid`,
      society_id: `SELECT $1::uuid`,
      id: `SELECT $1::uuid`,
      buildingId: `SELECT id FROM "Building" WHERE "societyId" = $1::uuid`,
      flatId: `SELECT f.id FROM "Flat" f JOIN "Building" b ON b.id = f."buildingId" WHERE b."societyId" = $1::uuid`,
      passId: `SELECT id FROM "VisitorPass" WHERE "societyId" = $1::uuid`,
      deviceId: `SELECT id FROM "Device" WHERE "societyId" = $1::uuid`,
      poll_id: `SELECT id FROM "polls" WHERE "society_id" = $1::uuid`,
    };
    // Grandchildren (via Flat), then children (via a parent), then rows with their own society.
    const rank = (column: string) => (column === 'flatId' ? 0 : ['societyId', 'society_id', 'id'].includes(column) ? 2 : 1);
    const order = [...CASES].sort((x, y) => rank(x.column) - rank(y.column));
    await owner.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      for (const c of order.filter((c) => c.table !== 'Society')) {
        await tx.$executeRawUnsafe(`DELETE FROM "${c.table}" WHERE "${c.column}" IN (${parents[c.column]})`, t.societyId);
      }
      await tx.$executeRawUnsafe(`DELETE FROM "Society" WHERE id = $1::uuid`, t.societyId);
      await tx.$executeRawUnsafe(`DELETE FROM "User" WHERE id = $1::uuid`, t.userId);
    });
  }

  beforeAll(async () => {
    owner = createOwnerPrisma();
    appDb = new PrismaClient();
    a = await seedTenant('a');
    b = await seedTenant('b');
    app = await createTestApp();
  });

  afterAll(async () => {
    await app?.close();
    for (const t of [a, b]) if (t) await removeTenant(t).catch(() => undefined);
    await appDb?.$disconnect();
    await owner?.$disconnect();
  });

  describe('roles', () => {
    it('connects the API as a non-owner role that RLS applies to', async () => {
      const [role] = await appDb.$queryRaw<{ name: string; superuser: boolean; bypassrls: boolean; owner: boolean }[]>`
        SELECT current_user AS name, r.rolsuper AS superuser, r.rolbypassrls AS bypassrls,
          pg_has_role(current_user, c.relowner, 'USAGE') AS owner
        FROM pg_roles r, pg_class c WHERE r.rolname = current_user AND c.oid = to_regclass('"Society"')`;
      expect(role).toEqual({ name: expect.any(String), superuser: false, bypassrls: false, owner: false });
      const [ownerRole] = await owner.$queryRaw<{ name: string }[]>`SELECT current_user AS name`;
      expect(role.name).not.toBe(ownerRole.name);
    });

    it('cannot read the migration history', async () => {
      await expect(appDb.$queryRawUnsafe('SELECT count(*) FROM "_prisma_migrations"')).rejects.toThrow(/permission denied/);
    });
  });

  describe('coverage', () => {
    it('protects every table except the global allow-list, and no global table carries a society', async () => {
      const tables = await owner.$queryRaw<{ name: string; rls: boolean; forced: boolean; policies: number; tenant: boolean }[]>`
        SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
          (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
          EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname IN ('societyId', 'society_id')
            AND NOT a.attisdropped) AS tenant
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') ORDER BY c.relname`;
      const protectedTables = tables.filter((t) => t.rls).map((t) => t.name);
      expect(tables.filter((t) => !t.rls).map((t) => t.name)).toEqual(GLOBAL_TABLES);
      expect(tables.filter((t) => t.rls && (t.policies < 1 || t.forced))).toEqual([]);
      expect(tables.filter((t) => GLOBAL_TABLES.includes(t.name) && t.tenant)).toEqual([]);
      // The invite table is platform-wide and has a separate policy probe below.
      expect([...CASES.map((c) => c.table), 'PlatformAdminInvite'].sort()).toEqual(protectedTables.sort());
    });

    it('only exposes platform invitations in an explicit bypass', async () => {
      const invite = await owner.platformAdminInvite.create({
        data: {
          name: 'RLS platform fixture',
          email: `invite-rls-${uniqueSuffix()}@example.com`,
          tokenHash: uniqueSuffix(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const row = `id = '${invite.id}'`;
      expect(await count({}, 'PlatformAdminInvite', row)).toBe(0);
      expect(await count({ society: a.societyId }, 'PlatformAdminInvite', row)).toBe(0);
      expect(await count({ bypass: true }, 'PlatformAdminInvite', row)).toBe(1);
    });
  });

  describe.each(CASES)('$table', ({ table, column, key }) => {
    const ofB = () => `"${column}" = '${key(b)}'`;

    it('shows a tenant its own rows and hides them from another tenant and from no context', async () => {
      expect(await count({ society: b.societyId }, table, ofB())).toBeGreaterThan(0);
      expect(await count({ society: a.societyId }, table, ofB())).toBe(0);
      expect(await count({}, table)).toBe(0);
      expect(await count({ bypass: true }, table, ofB())).toBeGreaterThan(0);
    });

    it('cannot update or delete another tenant\'s rows, or any row without context', async () => {
      const update = `UPDATE "${table}" SET "${column}" = "${column}" WHERE ${ofB()}`;
      const remove = `DELETE FROM "${table}" WHERE ${ofB()}`;
      for (const settings of [{ society: a.societyId }, {}]) {
        expect(await attempt(settings, update)).toBe('ok:0');
        expect(await attempt(settings, remove)).toBe('ok:0');
      }
      // Positive control: the owning tenant reaches the row (append-only tables then refuse it).
      expect(await attempt({ society: b.societyId }, update)).toMatch(APPEND_ONLY.has(table) ? /APPEND_ONLY_TABLE/ : /^ok:[1-9]/);
    });

    it('cannot insert a row for another tenant, or any row without context', async () => {
      const [{ row }] = await owner.$queryRawUnsafe<{ row: string }[]>(
        `SELECT row_to_json(t)::text AS row FROM "${table}" t WHERE ${ofB()} LIMIT 1`,
      );
      const insert = `INSERT INTO "${table}" SELECT * FROM json_populate_record(NULL::"${table}", $1::json)`;
      // Rejected by the policy, or first by a tenant-integrity trigger that cannot see the parent rows.
      const denied = /row-level security|[A-Z]+_SCOPE_VIOLATION|TENANT_INTEGRITY_VIOLATION/;
      expect(await attempt({ society: a.societyId }, insert, row)).toMatch(denied);
      expect(await attempt({}, insert, row)).toMatch(denied);
      expect(await attempt({ society: `${a.societyId},${b.societyId}` }, insert, row)).toMatch(denied);
      // Positive control: as B the copy passes the policy and stops at the primary/unique key.
      expect(await attempt({ society: b.societyId }, insert, row)).toMatch(/duplicate key|Unique constraint|23505/);
    });
  });

  describe('member-society scope', () => {
    it('reads every listed society but writes none', async () => {
      const both = `${a.societyId},${b.societyId}`;
      expect(await count({ society: both }, 'Society', `id IN ('${a.societyId}', '${b.societyId}')`)).toBe(2);
      expect(await attempt({ society: both }, `UPDATE "Building" SET name = name WHERE "societyId" = '${a.societyId}'`))
        .toMatch(/row-level security/);
    });
  });

  describe('PrismaService context', () => {
    it('applies the tenant to raw and model queries and denies them without one', async () => {
      const prisma = app.get(PrismaService);
      const ids = [a.societyId, b.societyId];
      await runWithSociety(a.societyId, async () => {
        const [setting] = await prisma.$queryRaw<{ society: string }[]>`
          SELECT current_setting('app.society_id', true) AS society`;
        expect(setting.society).toBe(a.societyId);
        expect((await prisma.society.findMany({ where: { id: { in: ids } } })).map((s) => s.id)).toEqual([a.societyId]);
        const viaTransaction = await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('rls-e2e'))`;
          return tx.flat.count({ where: { buildingId: { in: [a.buildingId, b.buildingId] } } });
        });
        expect(viaTransaction).toBe(1);
        const [batch] = await prisma.$transaction([prisma.visitorPass.count({ where: { id: { in: [a.passId, b.passId] } } })]);
        expect(batch).toBe(1);
      });
      expect(await prisma.society.count({ where: { id: { in: ids } } })).toBe(0);
      await expect(prisma.building.create({ data: { societyId: a.societyId, name: 'No context' } }))
        .rejects.toThrow(/row-level security/);
      expect(await runWithMemberSocieties(ids, () => prisma.society.count({ where: { id: { in: ids } } }))).toBe(2);
      expect(await runWithRlsBypass('TENANT_RESOLVE', () => prisma.society.count({ where: { id: { in: ids } } }))).toBe(2);
    });

    it('never carries a tenant to the next query on a reused connection', async () => {
      const url = new URL(process.env.DATABASE_URL!);
      url.searchParams.set('connection_limit', '1');
      const single = new PrismaClient({ datasourceUrl: url.toString() });
      try {
        const [, scoped] = await single.$transaction([
          single.$executeRawUnsafe(`SELECT set_config('app.society_id', $1, true)`, a.societyId),
          single.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "Society" WHERE id = $1::uuid`, a.societyId),
        ]);
        expect(scoped[0].n).toBe(1);
        const [after] = await single.$queryRaw<{ society: string | null; n: number }[]>`
          SELECT current_setting('app.society_id', true) AS society, (SELECT count(*)::int FROM "Society") AS n`;
        expect(after.n).toBe(0);
        expect(after.society ?? '').toBe('');
      } finally {
        await single.$disconnect();
      }
    });
  });

  describe('bypass and tenant-resolution paths', () => {
    const http = () => request(app.getHttpServer());

    it('AUTH_SIGN_IN / AUTH_SESSION / MEMBER_SOCIETIES: a resident signs in and sees only their society', async () => {
      const agent = request.agent(app.getHttpServer());
      await login(agent, { email: a.email, password: PASSWORD });
      const me = await agent.get('/api/v1/auth/me').expect(200);
      expect(JSON.stringify(me.body)).toContain(a.societyId);
      expect(JSON.stringify(me.body)).not.toContain(b.societyId);
      const societies = await agent.get('/api/v1/societies').expect(200);
      expect((societies.body as { id: string }[]).map((s) => s.id)).toEqual([a.societyId]);
      const passes = await agent.get('/api/v1/visitor-passes').expect(200);
      const passIds = (passes.body as { items: { id: string }[] }).items.map((p) => p.id);
      expect(passIds).toContain(a.passId);
      expect(passIds).not.toContain(b.passId);
    });

    it('TENANT_RESOLVE: id-addressed routes bind to the owning society and authorize there', async () => {
      const agent = request.agent(app.getHttpServer());
      await login(agent, { email: a.email, password: PASSWORD });
      await agent.get(`/api/v1/visitor-passes/${a.passId}`).expect(200);
      const foreignPass = await agent.get(`/api/v1/visitor-passes/${b.passId}`).expect(403);
      expect(foreignPass.body).toMatchObject({ code: 'NOT_A_MEMBER' });
      await agent.get(`/api/v1/flats/${a.flatId}/household`).expect(200);
      await agent.get(`/api/v1/flats/${b.flatId}/household`).expect(403);
      // A society-scoped request cannot reach another society's flat at all.
      await agent.get(`/api/v1/societies/${a.societyId}/flats/${b.flatId}/polls`).expect(403);
    });

    it('PLATFORM_SOCIETY_DIRECTORY: a platform administrator lists every society', async () => {
      const agent = request.agent(app.getHttpServer());
      await login(agent, USERS.platform);
      const societies = (await agent.get('/api/v1/societies').expect(200)).body as { id: string }[];
      expect(societies.map((s) => s.id)).toEqual(expect.arrayContaining([a.societyId, b.societyId]));
    });

    it('PUBLIC_SOCIETY_DIRECTORY: the public directory lists societies; flats stay per society', async () => {
      const societies = (await http().get('/api/v1/public/societies').expect(200)).body as { id: string }[];
      expect(societies.map((s) => s.id)).toEqual(expect.arrayContaining([a.societyId, b.societyId]));
      const flats = (await http().get(`/api/v1/public/societies/${b.societyId}/flats`).expect(200)).body as { id: string }[];
      expect(flats.map((f) => f.id)).toEqual([b.flatId]);
    });

    it('DEVICE_AUTH: a device token authenticates and scopes the request to the device society', async () => {
      const response = await http().get('/api/v1/device-api/me').set('Authorization', `Bearer ${b.deviceToken}`).expect(200);
      expect(response.body).toMatchObject({ id: b.deviceId, societyId: b.societyId });
    });

    it('DEVICE_AUTH (vendor push): a Hikvision push authenticates by token and ingests into its society', async () => {
      const token = `rls-hik-token-${randomUUID()}`;
      const device = await owner.device.create({
        data: { societyId: b.societyId, deviceUid: `rls-hik-${randomUUID()}`, name: 'Face reader', protocol: 'HIKVISION_ISAPI' },
      });
      await owner.deviceAccessPoint.create({ data: { deviceId: device.id, accessPointId: b.accessPointId } });
      await owner.deviceCredential.create({ data: { deviceId: device.id, tokenHash: sha256(token), keyId: 'v1' } });
      const event = {
        dateTime: new Date().toISOString(),
        eventType: 'AccessControllerEvent',
        AccessControllerEvent: { majorEventType: 5, subEventType: 75, employeeNoString: '9001', serialNo: 1 },
      };
      await http().post(`/api/v1/device-api/push/${token}/hikvision`).send(event).expect(200);
      expect(await owner.biometricEventReceipt.count({ where: { deviceId: device.id } })).toBe(1);
      expect((await owner.device.findUniqueOrThrow({ where: { id: device.id } })).lastSeenAt).not.toBeNull();
    });

    it('DEVICE_AUTH (ZKTeco ADMS): an allow-listed serial handshakes and updates its own device', async () => {
      const serial = `RLS${randomUUID().slice(0, 8).toUpperCase()}`;
      const device = await owner.device.create({
        data: {
          societyId: b.societyId, deviceUid: serial, name: 'Fingerprint reader', protocol: 'ZKTECO_ADMS',
          pushAllowedIps: ['127.0.0.1'],
        },
      });
      await http().get(`/api/v1/iclock/cdata?SN=${serial}`).expect(200);
      expect((await owner.device.findUniqueOrThrow({ where: { id: device.id } })).lastSeenAt).not.toBeNull();
    });

    it('TENANT_RESOLVE (payment webhook): a webhook settles the invoice in its own society', async () => {
      const event = {
        event: 'payment.captured',
        payload: { payment: { entity: { id: `pay_rls_${randomUUID().slice(0, 8)}`, amount: 1000, currency: 'INR', notes: { invoiceId: b.invoiceId } } } },
      };
      await http().post('/api/v1/webhooks/payments/razorpay').send(event).expect(200);
      expect((await owner.maintenanceInvoice.findUniqueOrThrow({ where: { id: b.invoiceId } })).status).toBe('PAID');
    });

    it('BIOMETRIC_TEMPLATE_PRELOAD: boot loads consented templates of every society', () => {
      const registry = app.get(BiometricsService)['templateRegistry'];
      expect(registry.has(`${a.societyId}:${a.templateHash}`)).toBe(true);
      expect(registry.has(`${b.societyId}:${b.templateHash}`)).toBe(true);
    });

    it('PRIVACY_EXPORT / PRIVACY_ERASURE: a subject exports and checks erasure across societies', async () => {
      const agent = request.agent(app.getHttpServer());
      await login(agent, { email: a.email, password: PASSWORD });
      const exported = await agent.post('/api/v1/privacy/me/export').expect(200);
      expect(JSON.stringify(exported.body)).toContain(a.passId);
      expect(JSON.stringify(exported.body)).not.toContain(b.societyId);
      const erasure = await agent.get('/api/v1/privacy/me/erasure').expect(200);
      expect(erasure.body).toMatchObject({ userId: a.userId, societyId: a.societyId });
    });

    it('MAINTENANCE_SWEEP: the sweep expires commands in every society', async () => {
      await app.get(MaintenanceService).sweep();
      const commands = await owner.gateCommand.findMany({ where: { id: { in: [a.gateCommandId, b.gateCommandId] } } });
      expect(commands.map((c) => c.status)).toEqual(['EXPIRED', 'EXPIRED']);
    });

    it('NOTIFICATION_OUTBOX_DRAIN: the dispatcher claims pending notifications of every society', async () => {
      await owner.notification.updateMany({
        where: { id: { in: [a.notificationId, b.notificationId] } },
        // Oldest first, so the dispatcher's next batch starts with these two.
        data: { status: 'PENDING', nextAttemptAt: null, attempts: 0, createdAt: new Date('2000-01-01') },
      });
      const outbox = app.get(NotificationsService);
      const rows = await waitFor(async () => {
        await outbox.drain();
        const claimed = await owner.notification.findMany({ where: { id: { in: [a.notificationId, b.notificationId] } } });
        return claimed.every((n) => n.attempts > 0) && claimed;
      }, { label: 'outbox drain' });
      expect(rows.map((n) => n.attempts)).toEqual([1, 1]);
    });

    it('OUTBOX_METRICS: readiness counts dead letters across societies', async () => {
      const ids = Array.from({ length: 51 }, () => randomUUID());
      await owner.notification.createMany({
        data: ids.map((id, index) => ({
          id, societyId: index % 2 ? a.societyId : b.societyId, channel: 'PUSH' as const, template: 'RLS_FIXTURE',
          payload: {}, status: 'FAILED' as const,
        })),
      });
      try {
        const ready = await http().get('/api/v1/readyz');
        expect(ready.body).toMatchObject({ components: { notificationsOutbox: 'alert_deadletters' } });
      } finally {
        await owner.notification.deleteMany({ where: { id: { in: ids } } });
      }
    });
  });
});
