import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import type {
  ImportCommitResult,
  ImportCounts,
  ImportIssue,
  ImportPreview,
  ImportSummary,
} from '../../../../packages/shared-types/src/onboarding-import';
import { AppException } from '../common/app.exception';
import { AuthzService } from '../common/authz.service';
import { PrismaService } from '../common/prisma.service';
import {
  ImportRelationship,
  ImportRow,
  importKey,
  neutralizeFormula,
  parseOnboardingCsv,
} from './onboarding-import';

const MAX_RETURNED_ISSUES = 100;
const SAMPLE_ROWS = 20;
const COMMIT_TIMEOUT_MS = 30_000;

type Db = Prisma.TransactionClient | PrismaService;

interface PlannedResident {
  userId: string;
  newUser?: { name: string; email: string; phone: string | null };
  flatId: string;
  relationship: ImportRelationship;
}

interface ImportPlan {
  rows: ImportRow[];
  errors: ImportIssue[];
  warnings: ImportIssue[];
  summary: ImportSummary;
  buildings: { id: string; name: string }[];
  flats: { id: string; buildingId: string; flatNumber: string }[];
  residents: PlannedResident[];
}

const byRow = (a: ImportIssue, b: ImportIssue) => a.row - b.row;

/**
 * Bulk onboarding from CSV. Everything it creates is reachable through the normal flows: buildings
 * and flats as if added by hand, and residents as pending registrations that an administrator
 * approves (approval is what links the flat and sends the invite to set a password). Nobody gets a
 * password or a message from this.
 */
@Injectable()
export class OnboardingImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
  ) {}

  async preview(userId: string, societyId: string, csv: string): Promise<ImportPreview> {
    await this.authz.society(userId, societyId, ['SOCIETY_ADMIN']);
    const parsed = parseOnboardingCsv(csv);
    const plan = await this.plan(this.prisma, societyId, parsed);
    const errors = [...parsed.errors, ...plan.errors].sort(byRow);
    const warnings = [...parsed.warnings, ...plan.warnings].sort(byRow);
    return {
      summary: { ...plan.summary, totalRows: parsed.totalRows },
      errors: errors.slice(0, MAX_RETURNED_ISSUES),
      warnings: warnings.slice(0, MAX_RETURNED_ISSUES),
      errorCount: errors.length,
      warningCount: warnings.length,
      sample: plan.rows.slice(0, SAMPLE_ROWS).map((row) => ({
        row: row.row,
        building: neutralizeFormula(row.building),
        flat: neutralizeFormula(row.flat),
        residentName: row.residentName ? neutralizeFormula(row.residentName) : null,
        email: row.email ? neutralizeFormula(row.email) : null,
        phone: row.phone ? neutralizeFormula(row.phone) : null,
        relationship: row.relationship ?? null,
      })),
      canCommit: errors.length === 0 && plan.rows.length > 0,
    };
  }

  /** Applies the file in one transaction. The plan is rebuilt under a society lock, so re-running is a no-op. */
  async commit(userId: string, societyId: string, csv: string): Promise<ImportCommitResult> {
    const { role } = await this.authz.society(userId, societyId, ['SOCIETY_ADMIN']);
    const parsed = parseOnboardingCsv(csv);
    if (parsed.errors.length > 0) throw this.hasErrors(parsed.errors.length);

    const passwordHash = await bcrypt.hash(randomBytes(32).toString('hex'), 4);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('onboarding-import'), hashtext(${societyId}))`;
        const plan = await this.plan(tx, societyId, parsed);
        if (plan.errors.length > 0) throw this.hasErrors(plan.errors.length);
        const summary = { ...plan.summary, totalRows: parsed.totalRows };
        const warningCount = parsed.warnings.length + plan.warnings.length;

        if (plan.buildings.length) {
          await tx.building.createMany({ data: plan.buildings.map((b) => ({ id: b.id, societyId, name: b.name })) });
        }
        if (plan.flats.length) await tx.flat.createMany({ data: plan.flats });
        const newUsers = plan.residents.flatMap((r) => (r.newUser ? [{ id: r.userId, ...r.newUser }] : []));
        if (newUsers.length) {
          // The hash is of random bytes nobody sees, so these accounts cannot sign in until the
          // resident sets a password from the invite issued when an administrator approves them.
          await tx.user.createMany({
            data: newUsers.map((u) => ({ ...u, passwordHash, mustChangePassword: true, passwordUnset: true })),
          });
        }
        if (plan.residents.length) {
          await tx.societyMembership.createMany({
            data: plan.residents.map((r) => ({
              societyId,
              userId: r.userId,
              role: 'RESIDENT' as const,
              status: 'PENDING_APPROVAL' as const,
              requestedFlatId: r.flatId,
              requestedRelationship: r.relationship,
            })),
          });
        }
        const counted = (c: ImportCounts) => ({ created: c.create, skipped: c.skip });
        await tx.auditLog.create({
          data: {
            societyId,
            actorUserId: userId,
            actorRole: role,
            action: 'SOCIETY_IMPORT_COMMITTED',
            entityType: 'Society',
            entityId: societyId,
            meta: {
              totalRows: summary.totalRows,
              validRows: summary.validRows,
              warningCount,
              buildings: counted(summary.buildings),
              flats: counted(summary.flats),
              residents: counted(summary.residents),
            },
          },
        });
        return { summary, warningCount };
      }, { timeout: COMMIT_TIMEOUT_MS });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw AppException.conflict('IMPORT_CONFLICT', 'Another change collided with this import. Run it again.');
      }
      throw err;
    }
  }

  private hasErrors(errorCount: number): AppException {
    return AppException.unprocessable('IMPORT_HAS_ERRORS', 'Fix the errors found by the preview, then import again', { errorCount });
  }

  /** What importing the rows would do, from the society's current data. Preview and commit share it. */
  private async plan(db: Db, societyId: string, parsed: { rows: ImportRow[] }): Promise<ImportPlan> {
    const errors: ImportIssue[] = [];
    const warnings: ImportIssue[] = [];
    const rows: ImportRow[] = [];

    const [existingBuildings, existingFlats] = await Promise.all([
      db.building.findMany({ where: { societyId }, select: { id: true, name: true } }),
      db.flat.findMany({ where: { building: { societyId } }, select: { id: true, buildingId: true, flatNumber: true } }),
    ]);
    const buildingIds = new Map<string, string[]>();
    for (const b of existingBuildings) buildingIds.set(importKey(b.name), [...(buildingIds.get(importKey(b.name)) ?? []), b.id]);
    const flatIds = new Map(existingFlats.map((f) => [`${f.buildingId}\u0000${importKey(f.flatNumber)}`, f.id]));

    const newBuildings = new Map<string, { id: string; name: string }>();
    const newFlats = new Map<string, { id: string; buildingId: string; flatNumber: string }>();
    const seenBuildings = new Set<string>();
    const seenFlats = new Set<string>();
    const flatOf = new Map<number, string>();
    let buildingSkips = 0;
    let flatSkips = 0;

    for (const row of parsed.rows) {
      const bKey = importKey(row.building);
      const matches = buildingIds.get(bKey) ?? [];
      if (matches.length > 1) {
        errors.push({ row: row.row, column: 'building', message: 'matches more than one existing building; rename one first' });
        continue;
      }
      let buildingId = matches[0];
      if (!buildingId) {
        const planned = newBuildings.get(bKey) ?? { id: randomUUID(), name: row.building };
        newBuildings.set(bKey, planned);
        buildingId = planned.id;
      } else if (!seenBuildings.has(bKey)) buildingSkips += 1;
      seenBuildings.add(bKey);

      const fKey = `${buildingId}\u0000${importKey(row.flat)}`;
      let flatId = flatIds.get(fKey);
      if (!flatId) {
        const planned = newFlats.get(fKey) ?? { id: randomUUID(), buildingId, flatNumber: row.flat };
        newFlats.set(fKey, planned);
        flatId = planned.id;
      } else if (!seenFlats.has(fKey)) flatSkips += 1;
      seenFlats.add(fKey);
      flatOf.set(row.row, flatId);
      rows.push(row);
    }

    const residents = await this.planResidents(db, societyId, rows, flatOf, errors, warnings);
    const failed = new Set(errors.map((issue) => issue.row));
    const valid = rows.filter((row) => !failed.has(row.row));

    return {
      rows: valid,
      errors,
      warnings,
      buildings: [...newBuildings.values()],
      flats: [...newFlats.values()],
      residents: residents.created,
      summary: {
        totalRows: 0,
        validRows: valid.length,
        buildings: { create: newBuildings.size, skip: buildingSkips },
        flats: { create: newFlats.size, skip: flatSkips },
        residents: { create: residents.created.length, skip: residents.skipped },
      },
    };
  }

  private async planResidents(
    db: Db,
    societyId: string,
    rows: ImportRow[],
    flatOf: Map<number, string>,
    errors: ImportIssue[],
    warnings: ImportIssue[],
  ): Promise<{ created: PlannedResident[]; skipped: number }> {
    const withResident = rows.filter((row) => row.email);
    if (withResident.length === 0) return { created: [], skipped: 0 };
    const emails = withResident.map((row) => row.email as string);

    const [members, users] = await Promise.all([
      db.societyMembership.findMany({
        where: { societyId, user: { email: { in: emails } } },
        select: { role: true, status: true, user: { select: { email: true } } },
      }),
      db.user.findMany({ where: { email: { in: emails } }, select: { id: true, email: true, isPlatformAdmin: true } }),
    ]);
    const memberByEmail = new Map(members.map((m) => [m.user.email, m]));
    const userByEmail = new Map(users.map((u) => [u.email, u]));

    const phones = withResident.flatMap((row) => (row.phone && !userByEmail.has(row.email as string) ? [row.phone] : []));
    const takenPhones = new Set(
      phones.length ? (await db.user.findMany({ where: { phone: { in: phones } }, select: { phone: true } })).map((u) => u.phone) : [],
    );

    const created: PlannedResident[] = [];
    let skipped = 0;
    for (const row of withResident) {
      const email = row.email as string;
      const flatId = flatOf.get(row.row) as string;
      const member = memberByEmail.get(email);
      const user = userByEmail.get(email);
      if (member) {
        if (member.role !== 'RESIDENT') {
          errors.push({ row: row.row, column: 'email', message: 'cannot be imported as a resident' });
        } else {
          skipped += 1;
          if (member.status === 'DISABLED') {
            warnings.push({ row: row.row, column: 'email', message: 'was rejected or disabled earlier and was left unchanged' });
          }
        }
      } else if (user) {
        if (user.isPlatformAdmin) errors.push({ row: row.row, column: 'email', message: 'cannot be imported as a resident' });
        else created.push({ userId: user.id, flatId, relationship: row.relationship as ImportRelationship });
      } else {
        let phone = row.phone ?? null;
        if (phone && takenPhones.has(phone)) {
          warnings.push({ row: row.row, column: 'phone', message: 'was not saved because it cannot be used' });
          phone = null;
        } else if (phone) takenPhones.add(phone);
        created.push({
          userId: randomUUID(),
          newUser: { name: row.residentName as string, email, phone },
          flatId,
          relationship: row.relationship as ImportRelationship,
        });
      }
    }
    return { created, skipped };
  }
}
