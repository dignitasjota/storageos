import { randomUUID } from 'node:crypto';

import { getQueueToken } from '@nestjs/bullmq';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AccessCredentialsService } from '../src/modules/access/access-credentials.service';
import { PaymentPlansService } from '../src/modules/collections-ops/payment-plans.service';
import { DunningService } from '../src/modules/dunning/dunning.service';
import { JOB_DUNNING_EXECUTE_ACTION, QUEUE_DUNNING } from '../src/modules/queues/queues.module';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const DAY = 86_400_000;

/** Los repasos diarios llegan hasta el final, por muchos elementos que haya. */
describe('Repasos diarios sin tope (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let owner: VerifiedUser;
  let customerId: string;
  let invoiceId: string;

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    owner = await registerVerifiedUser(app, 'sweeps');
    const seriesId = await ensureDefaultSeries(app, owner.accessToken);
    const customer = await request(app.getHttpServer())
      .post('/customers')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({ customerType: 'individual', firstName: 'Ana', lastName: 'Ruiz', country: 'ES' })
      .expect(201);
    customerId = customer.body.id;
    const invoice = await db.invoice.create({
      data: {
        tenantId: owner.tenantId,
        customerId,
        seriesId,
        invoiceNumber: 'T-7000',
        sequenceNumber: 7000,
        status: 'overdue',
        issueDate: new Date(Date.now() - 50 * DAY),
        dueDate: new Date(Date.now() - 40 * DAY),
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        amountPaid: 0,
      },
    });
    invoiceId = invoice.id;
  });

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('planes de pago: evalúa los que pasan del tope antiguo, aunque uno falle', async () => {
    const base = {
      tenantId: owner.tenantId,
      customerId,
      totalAmount: 100,
      installments: [{ dueDate: '2020-01-01', amount: 100 }],
    };
    // El primero está roto (sus cuotas no se pueden leer) y falla siempre.
    const bad = await db.paymentPlan.create({
      data: { ...base, invoiceIds: [invoiceId], installments: 5 },
    });
    await db.paymentPlan.createMany({
      data: Array.from({ length: 2_050 }, () => ({ ...base, invoiceIds: [] })),
    });

    const res = await app.get(PaymentPlansService).evaluateAll();
    expect(res.completed).toBeGreaterThanOrEqual(2_050);
    const left = await db.paymentPlan.findMany({
      where: { tenantId: owner.tenantId, status: 'active' },
      select: { id: true },
    });
    expect(left).toEqual([{ id: bad.id }]);
    await db.paymentPlan.deleteMany({ where: { tenantId: owner.tenantId } });
  }, 120_000);

  it('impagos: despacha todas las acciones una vez, de la más antigua a la más nueva', async () => {
    const total = 5_150;
    const ids = Array.from({ length: total }, () => randomUUID());
    await db.dunningAction.createMany({
      data: ids.map((id, i) => ({
        id,
        tenantId: owner.tenantId,
        invoiceId,
        actionType: 'email_reminder' as const,
        // Muchas con el mismo instante: desempata el id.
        scheduledFor: new Date(Date.UTC(2026, 0, 1 + (i % 7))),
        // De un ciclo anterior: así caben varias por factura en esta prueba.
        supersededAt: new Date(),
      })),
    });
    const queue = app.get<Queue>(getQueueToken(QUEUE_DUNNING));
    const sent: string[] = [];
    const spy = jest.spyOn(queue, 'addBulk').mockImplementation(async (jobs) => {
      const batch = jobs
        .filter((j) => j.name === JOB_DUNNING_EXECUTE_ACTION && j.data.tenantId === owner.tenantId)
        .map((j) => j.data.actionId as string);
      sent.push(...batch);
      // El proceso las va ejecutando mientras se despachan las siguientes.
      await db.dunningAction.updateMany({
        where: { id: { in: batch } },
        data: { status: 'executed', executedAt: new Date() },
      });
      return [];
    });
    try {
      await app.get(DunningService).dailyTick();
    } finally {
      spy.mockRestore();
    }
    expect(sent).toHaveLength(total);
    expect(new Set(sent).size).toBe(total);
    const day = new Map(ids.map((id, i) => [id, i % 7]));
    const days = sent.map((id) => day.get(id)!);
    expect(days).toEqual([...days].sort((a, b) => a - b));
    await db.dunningAction.deleteMany({ where: { tenantId: owner.tenantId } });
  }, 120_000);

  it('accesos: retira todos los caducados y sigue si un ex-inquilino falla', async () => {
    await db.accessCredential.createMany({
      data: Array.from({ length: 2_050 }, () => ({
        tenantId: owner.tenantId,
        holderName: 'Proveedor',
        method: 'pin' as const,
        status: 'active' as const,
        expiresAt: new Date(Date.now() - DAY),
      })),
    });
    const http = () => request(app.getHttpServer());
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const facility = await http()
      .post('/facilities')
      .set(auth)
      .send({ name: 'Local', country: 'ES' });
    expect(facility.status).toBe(201);
    const type = await http()
      .post('/unit-types')
      .set(auth)
      .send({ name: 'M', defaultPriceMonthly: 50 })
      .expect(201);
    const gone: string[] = [];
    for (const n of [1, 2]) {
      const c = await db.customer.create({
        data: { tenantId: owner.tenantId, customerType: 'individual', firstName: `Ex${n}` },
      });
      const unit = await http()
        .post('/units')
        .set(auth)
        .send({
          facilityId: facility.body.id,
          unitTypeId: type.body.id,
          code: `S-${n}`,
          widthM: 2,
          depthM: 3,
          heightM: 2.5,
          basePriceMonthly: 50,
        })
        .expect(201);
      await db.contract.create({
        data: {
          tenantId: owner.tenantId,
          customerId: c.id,
          unitId: unit.body.id,
          contractNumber: `SW-${n}`,
          status: 'ended',
          startDate: new Date('2026-01-01'),
          endDate: new Date('2026-02-01'),
          priceMonthly: 50,
        },
      });
      await db.accessCredential.create({
        data: { tenantId: owner.tenantId, customerId: c.id, method: 'pin', status: 'active' },
      });
      gone.push(c.id);
    }
    const service = app.get(AccessCredentialsService);
    const original = service.revokeAllForCustomer.bind(service);
    const [first, second] = [...gone].sort();
    const spy = jest
      .spyOn(service, 'revokeAllForCustomer')
      .mockImplementation(async (t, id, ...r) => {
        if (id === first) throw new Error('no se puede revocar');
        return original(t, id, ...r);
      });
    try {
      await service.sweep();
    } finally {
      spy.mockRestore();
    }
    const active = await db.accessCredential.findMany({
      where: { tenantId: owner.tenantId, status: 'active' },
      select: { customerId: true },
    });
    expect(active).toEqual([{ customerId: first }]);
    expect(
      await db.accessCredential.count({ where: { customerId: second!, status: 'revoked' } }),
    ).toBe(1);
  }, 120_000);
});
