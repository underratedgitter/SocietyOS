import { Injectable } from '@nestjs/common';
import { Prisma, SocietyExpense } from '@prisma/client';
import type { CursorPage, ExpenseSummary, ExpenseView } from '../../../../packages/shared-types/src/polls-expenses';
import { AuthzService } from '../common/authz.service';
import { PrismaService } from '../common/prisma.service';
import { CommunityCreateKey, createOnce } from './community-writes';
import { CreateExpenseDto, ListExpensesQueryDto } from './polls-expenses.dto';

function monthRange(month: string) {
  const start = new Date(`${month}-01T00:00:00Z`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  return { gte: start, lt: end };
}

function expenseView(expense: SocietyExpense): ExpenseView {
  const { id, category, amountMinor, expenseDate, vendor, notes, receiptReference } = expense;
  return { id, category, amountMinor, expenseDate: expenseDate.toISOString().slice(0, 10), vendor, notes, receiptReference };
}

function csvCell(value: string) {
  // Keep user-supplied cells from becoming spreadsheet formulas.
  const safe = /^[\t\r\n]|^[\s\uFEFF]*[=+\-@＝＋－＠]/u.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

@Injectable()
export class ExpensesService {
  constructor(private readonly prisma: PrismaService, private readonly authz: AuthzService) {}

  async create(userId: string, societyId: string, dto: CreateExpenseDto, key?: CommunityCreateKey) {
    await this.authz.society(userId, societyId, ['SOCIETY_ADMIN']);
    return createOnce(this.prisma, key, async (tx) => {
      const expense = await tx.societyExpense.create({
        data: {
          ...dto,
          societyId,
          expenseDate: new Date(dto.expenseDate),
          notes: dto.notes || null,
          receiptReference: dto.receiptReference || null,
        },
      });
      await tx.auditLog.create({
        data: {
          societyId, actorUserId: userId, actorRole: 'SOCIETY_ADMIN', action: 'EXPENSE_CREATE',
          entityType: 'SocietyExpense', entityId: expense.id,
          meta: { category: expense.category, amountMinor: expense.amountMinor },
        },
      });
      return { id: expense.id };
    });
  }

  async list(userId: string, societyId: string, query: ListExpensesQueryDto): Promise<CursorPage<ExpenseView>> {
    await this.authz.society(userId, societyId, ['SOCIETY_ADMIN']);
    const where = { societyId, expenseDate: monthRange(query.month) };
    const limit = query.limit ?? 50;
    const cursor = query.cursor && await this.prisma.societyExpense.findFirst({
      where: { ...where, id: query.cursor },
      select: { id: true, expenseDate: true },
    });
    if (query.cursor && !cursor) return { items: [], nextCursor: null };

    const rows = await this.prisma.societyExpense.findMany({
      where: cursor ? {
        AND: [where, { OR: [
          { expenseDate: { lt: cursor.expenseDate } },
          { expenseDate: cursor.expenseDate, id: { lt: cursor.id } },
        ] }],
      } : where,
      orderBy: [{ expenseDate: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    return {
      items: rows.slice(0, limit).map(expenseView),
      nextCursor: rows.length > limit ? rows[limit - 1].id : null,
    };
  }

  async summary(userId: string, societyId: string, month: string): Promise<ExpenseSummary> {
    await this.authz.society(userId, societyId, ['SOCIETY_ADMIN', 'RESIDENT']);
    const start = `${month}-01`;
    const [categoryRows, [payments]] = await this.prisma.$transaction([
      this.prisma.societyExpense.groupBy({
        by: ['category'],
        where: { societyId, expenseDate: monthRange(month) },
        _sum: { amountMinor: true },
        orderBy: { category: 'asc' },
      }),
      this.prisma.$queryRaw<{ amount: bigint }[]>`
        SELECT COALESCE(SUM(round(i.amount::numeric * 100)), 0)::bigint AS amount
        FROM maintenance_invoices i
        JOIN "Society" s ON s.id = i.society_id
        WHERE i.society_id = ${societyId}::uuid AND i.status = 'PAID'
          AND i.paid_at >= (${start}::date::timestamp AT TIME ZONE s.timezone)
          AND i.paid_at < ((${start}::date + interval '1 month') AT TIME ZONE s.timezone)
      `,
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const categories = categoryRows.map((row) => ({ category: row.category, amountMinor: row._sum?.amountMinor ?? 0 }));
    const expenseMinor = categories.reduce((total, category) => total + category.amountMinor, 0);
    const incomeMinor = Number(payments.amount);
    return { month, incomeMinor, expenseMinor, balanceMinor: incomeMinor - expenseMinor, categories };
  }

  async csv(userId: string, societyId: string, month: string) {
    await this.authz.society(userId, societyId, ['SOCIETY_ADMIN']);
    const rows = await this.prisma.societyExpense.findMany({
      where: { societyId, expenseDate: monthRange(month) },
      orderBy: [{ expenseDate: 'desc' }, { id: 'desc' }],
    });
    const lines = ['date,category,amount_minor_inr,vendor,notes,receipt_reference'];
    for (const item of rows.map(expenseView)) {
      lines.push([
        item.expenseDate, item.category, String(item.amountMinor), item.vendor,
        item.notes ?? '', item.receiptReference ?? '',
      ].map(csvCell).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }
}
