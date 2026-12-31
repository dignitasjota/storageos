import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { CommunicationsService } from '../src/modules/communications/communications.service';
import { DunningService } from '../src/modules/dunning/dunning.service';
import { AutoChargeService } from '../src/modules/payments/auto-charge.service';
import { SuspensionHoldsCron } from '../src/modules/suspension-holds/suspension-holds.cron';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/**
 * Negocio en solo lectura o dado de baja: su equipo no puede registrar un cobro
 * ni devolver un acceso, así que no se reclama, ni se cobra, ni se escribe.
 */
describe.each([
  ['solo lectura', 'holdexpired'],
  ['baja', 'holdcancelled'],
] as const)('Negocio en %s: nada actúa sobre sus inquilinos (e2e)', (state, suffix) => {
  let app: INestApplication;
  let admin: PrismaClient;
  let tenantId: string;
  let invoiceId: string;
  let customerId: string;

  const setState = async (held: boolean) => {
    if (state === 'baja') {
      await admin.tenant.update({
        where: { id: tenantId },
        data: { status: held ? 'cancelled' : 'active' },
      });
    } else {
      await admin.tenant.update({ where: { id: tenantId }, data: { status: 'active' } });
      await admin.tenantSubscription.update({
        where: { tenantId },
        data: { status: held ? 'expired' : 'active' },
      });
    }
  };

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const owner = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    customerId = await createCustomer(app, owner.accessToken);
    invoiceId = await createDraftInvoice(app, owner.accessToken, customerId);
    await request(app.getHttpServer()).post(`/invoices/${invoiceId}/issue`).set(auth).expect(200);
    tenantId = (await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
    await admin.tenant.update({ where: { id: tenantId }, data: { autoChargeOnIssue: true } });
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  it('para el escalado y el cobro automático, y siguen al volver', async () => {
    await setState(true);
    const res = await app.get(AutoChargeService).processAutoCharge({ tenantId, invoiceId });
    expect(res.reason).toBe(state === 'baja' ? 'tenant_cancelled' : 'tenant_read_only');

    const scheduledFor = new Date(Date.now() - 1000);
    const action = await admin.dunningAction.create({
      data: { tenantId, invoiceId, actionType: 'access_block', scheduledFor },
    });
    await app.get(DunningService).dailyTick();
    const moved = await admin.dunningAction.findUniqueOrThrow({ where: { id: action.id } });
    expect(moved.status).toBe('scheduled');
    expect(moved.scheduledFor.getTime() - scheduledFor.getTime()).toBe(24 * 3600 * 1000);

    // Sigue parado: el repaso de retenidos no lo suelta.
    await app.get(SuspensionHoldsCron).run();
    expect(
      (await admin.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).chargeHeldAt,
    ).not.toBeNull();

    await setState(false);
    await app.get(SuspensionHoldsCron).run();
    expect(
      (await admin.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).chargeHeldAt,
    ).toBeNull();
  });

  it('retiene los correos de cobro, pero no los que responden al inquilino', async () => {
    await setState(true);
    const comms = app.get(CommunicationsService);
    const send = (source: string) =>
      comms.enqueue({
        tenantId,
        customerId,
        channel: 'email',
        recipient: 'inquilino@e2e.local',
        subject: 'Prueba',
        bodyText: 'Prueba',
        source,
      });
    const claim = await send('dunning.email_reminder');
    const answer = await send('booking.signing_link');
    await comms.dispatch(tenantId, claim.id);
    await comms.dispatch(tenantId, answer.id);

    const row = (id: string) => admin.communication.findUniqueOrThrow({ where: { id } });
    expect((await row(claim.id)).heldAt).not.toBeNull();
    // En una baja no sale nada: no hay reservas ni área de clientes.
    expect((await row(answer.id)).heldAt === null).toBe(state === 'solo lectura');
    await setState(false);
  });
});
