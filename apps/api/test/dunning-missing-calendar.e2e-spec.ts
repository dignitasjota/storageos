import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { DunningService } from '../src/modules/dunning/dunning.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/** El repaso se corta tras marcar vencidas y antes de programar su calendario. */
describe('Vencidas sin calendario de impago (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  it('las repara sin disparar pasos atrasados y no toca las canceladas', async () => {
    const owner = await registerVerifiedUser(app, 'dunmissing');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customerId = await createCustomer(app, owner.accessToken);
    const overdueSince = async (days: number) => {
      const id = await createDraftInvoice(app, owner.accessToken, customerId);
      await request(app.getHttpServer()).post(`/invoices/${id}/issue`).set(auth).expect(200);
      await admin.invoice.update({
        where: { id },
        data: { status: 'overdue', dueDate: new Date(Date.now() - days * 86_400_000) },
      });
      return admin.invoice.findUniqueOrThrow({
        where: { id },
        select: { id: true, tenantId: true },
      });
    };
    const lost = await overdueSince(20);
    const cancelled = await overdueSince(5);
    const old = await overdueSince(90);
    await admin.dunningAction.create({
      data: {
        tenantId: cancelled.tenantId,
        invoiceId: cancelled.id,
        actionType: 'email_reminder',
        status: 'cancelled',
        scheduledFor: new Date(),
      },
    });

    await app.get(DunningService).dailyTick();

    const actions = (invoiceId: string) => admin.dunningAction.findMany({ where: { invoiceId } });
    const repaired = await actions(lost.id);
    expect(repaired.length).toBeGreaterThan(1);
    // Cuenta desde hoy: nada se ejecuta de golpe.
    expect(repaired.every((a) => a.status === 'scheduled' && a.scheduledFor > new Date())).toBe(
      true,
    );
    expect(await actions(cancelled.id)).toHaveLength(1);
    expect(await actions(old.id)).toHaveLength(0);
  });
});
