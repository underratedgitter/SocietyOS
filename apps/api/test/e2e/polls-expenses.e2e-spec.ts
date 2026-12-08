import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { Agent, createTestApp, login, USERS, createOwnerPrisma } from './support';

describe('Polls and expenses', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let admin: Agent;
  let resident: Agent;
  let otherAdmin: Agent;
  let base: string;
  let otherBase: string;
  let societyId: string;
  let flatId: string;
  let otherFlatId: string;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = createOwnerPrisma();
    admin = request.agent(app.getHttpServer());
    resident = request.agent(app.getHttpServer());
    otherAdmin = request.agent(app.getHttpServer());
    const flatFor = (email: string) => prisma.residentFlatMembership.findFirstOrThrow({
      where: { user: { email }, endedAt: null }, include: { flat: { include: { building: true } } },
    });
    const [local, other] = await Promise.all([flatFor(USERS.residentA.email), flatFor(USERS.residentB.email)]);
    societyId = local.flat.building.societyId;
    flatId = local.flatId;
    otherFlatId = await prisma.flat.findFirstOrThrow({
      where: { building: { societyId }, id: { not: flatId } },
    }).then((flat) => flat.id);
    base = `/api/v1/societies/${societyId}`;
    otherBase = `/api/v1/societies/${other.flat.building.societyId}`;
    await login(admin, USERS.adminA);
    await login(resident, USERS.residentA);
    await login(otherAdmin, USERS.adminB);
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  it('isolates tenant and flat, keeps one ballot under concurrent requests, and releases results at close', async () => {
    const key = randomUUID();
    const dto = {
      question: 'Which day suits you?', options: ['Friday', 'Sunday'], mode: 'SINGLE',
      audience: 'OWNERS', opensAt: new Date(Date.now() - 60_000).toISOString(),
      closesAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const created = await admin.post(`${base}/polls`).set('Idempotency-Key', key).send(dto).expect(201);
    const id: string = created.body.id;
    const replay = await admin.post(`${base}/polls`).set('Idempotency-Key', key).send(dto).expect(201);
    expect(replay.body.id).toBe(id);
    await admin.post(`${base}/polls`).set('Idempotency-Key', key)
      .send({ ...dto, question: 'Another question?' }).expect(409);
    await otherAdmin.patch(`${otherBase}/polls/${id}/close`).expect(404);
    await resident.put(`${base}/flats/${otherFlatId}/polls/${id}/vote`).send({ choices: [0] }).expect(403);
    const residentPolls = `${base}/flats/${flatId}/polls`;
    const vote = `${residentPolls}/${id}/vote`;
    await Promise.all([0, 1].map((choice) => resident.put(vote).send({ choices: [choice] }).expect(200)));
    await resident.put(vote).send({ choices: [1] }).expect(200);
    const ballot = await prisma.pollVote.findFirstOrThrow({ where: { pollId: id } });
    expect(await prisma.pollVote.count({ where: { pollId: id } })).toBe(1);
    expect(ballot.flatId).toBe(flatId);
    // A different voter cannot add a second ballot for the same flat.
    const housemate = await prisma.user.findFirstOrThrow({ where: { id: { not: ballot.userId ?? undefined } } });
    await expect(
      prisma.pollVote.create({ data: { pollId: id, userId: housemate.id, flatId, choices: ballot.choices } }),
    ).rejects.toMatchObject({ code: 'P2002' });
    const listed = await resident.get(residentPolls).expect(200);
    expect(listed.body.items).toContainEqual(expect.objectContaining({ id, results: null, myChoices: [1] }));
    const adminList = await admin.get(`${base}/polls`).expect(200);
    expect(adminList.body.items).toContainEqual(expect.objectContaining({ id, results: [0, 1] }));
    await admin.patch(`${base}/polls/${id}/close`).expect(200);
    await resident.put(vote).send({ choices: [0] }).expect(409);
    const results = await resident.get(residentPolls).expect(200);
    expect(results.body.items).toContainEqual(expect.objectContaining({ id, results: [0, 1] }));
    await admin.delete(`${base}/polls/${id}`).expect(204);
    expect(await prisma.auditLog.count({ where: { entityId: id, action: { in: ['POLL_CLOSE', 'POLL_DELETE'] } } })).toBe(2);
  });

  it('records INR minor units once, includes paid invoices in summaries and protects CSV', async () => {
    const month = '2038-11';
    const prior = await admin.get(`${base}/expenses/summary?month=${month}`).expect(200);
    const priorUtilities = (prior.body.categories as { category: string; amountMinor: number }[])
      .find((category) => category.category === 'Utilities')?.amountMinor ?? 0;
    const expense = { category: 'Utilities', amountMinor: 17055, expenseDate: `${month}-05`, vendor: '=Vendor' };
    await prisma.maintenanceInvoice.create({ data: {
      societyId, flatId, title: 'Polls test payment', amount: 182.71, dueDate: new Date(`${month}-10`),
      paidAt: new Date(`${month}-01T01:00:00+05:30`), status: 'PAID',
    } });
    await resident.post(`${base}/expenses`).send(expense).expect(403);
    await admin.post(`${base}/expenses`).send({ ...expense, amountMinor: 17.5 }).expect(400);
    const key = randomUUID();
    const first = await admin.post(`${base}/expenses`).set('Idempotency-Key', key).send(expense).expect(201);
    const replay = await admin.post(`${base}/expenses`).set('Idempotency-Key', key).send(expense).expect(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(await prisma.auditLog.count({ where: { entityId: first.body.id, action: 'EXPENSE_CREATE' } })).toBe(1);
    await admin.get(`${base}/expenses/summary?month=2038-13`).expect(400);
    const summary = await admin.get(`${base}/expenses/summary?month=${month}`).expect(200);
    expect(summary.body).toMatchObject({
      incomeMinor: (prior.body.incomeMinor as number) + 18271,
      expenseMinor: (prior.body.expenseMinor as number) + 17055,
      balanceMinor: (prior.body.balanceMinor as number) + 1216,
      categories: expect.arrayContaining([{ category: 'Utilities', amountMinor: priorUtilities + 17055 }]),
    });
    const residentSummary = await resident.get(`${base}/expenses/summary?month=${month}`).expect(200);
    expect(residentSummary.body).toEqual(summary.body);
    await resident.get(`${base}/expenses?month=${month}`).expect(403);
    await resident.get(`${otherBase}/expenses/summary?month=${month}`).expect(403);
    const outside = await otherAdmin.get(`${otherBase}/expenses/summary?month=${month}`).expect(200);
    expect(outside.body.expenseMinor).toBe(0);
    await resident.get(`${base}/expenses/export?month=${month}`).expect(403);
    const csv = await admin.get(`${base}/expenses/export?month=${month}`).expect(200).expect('content-type', /text\/csv/);
    expect(csv.text).toContain('"\'=Vendor"');
  });
});
