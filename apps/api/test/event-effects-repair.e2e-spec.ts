import { getQueueToken } from '@nestjs/bullmq';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AccessIntegrationsService } from '../src/modules/access/access-integrations.service';
import { AutoChargeService } from '../src/modules/payments/auto-charge.service';
import { QUEUE_PAYMENTS } from '../src/modules/queues/queue-names';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice } from './helpers/billing-fixtures';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/** El evento se perdió (reinicio, fallo del oyente): el repaso produce el efecto. */
describe('Repasos de lo que cuelga de un evento (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let tenantId: string;
  let customerId: string;
  let token: string;

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const owner = await registerVerifiedUser(app, 'repair');
    token = owner.accessToken;
    tenantId = (await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
    customerId = await createCustomer(app, token);
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  const issued = async (contractId?: string) => {
    const id = await createDraftInvoice(app, token, customerId);
    await request(app.getHttpServer())
      .post(`/invoices/${id}/issue`)
      .set({ Authorization: `Bearer ${token}` })
      .expect(200);
    if (contractId) await admin.invoice.update({ where: { id }, data: { contractId } });
    return id;
  };
  const credentials = () => admin.accessCredential.findMany({ where: { customerId } });
  const settle = () => new Promise((r) => setTimeout(r, 600));

  it('emite el código a quien pagó y nunca tuvo uno, y lo devuelve a quien ya pagó', async () => {
    const { contractId } = await signedContractFor(app, token, { id: customerId });
    await settle(); // el oyente de la firma
    await admin.accessCredential.deleteMany({ where: { customerId } });
    const invoiceId = await issued(contractId);
    await admin.invoice.update({
      where: { id: invoiceId },
      data: { status: 'paid', paidAt: new Date(Date.now() - 3_600_000) },
    });
    const access = app.get(AccessIntegrationsService);

    await access.reconcile();
    expect(await credentials()).toHaveLength(1);
    await access.reconcile();
    expect(await credentials()).toHaveLength(1);

    await admin.accessCredential.updateMany({
      where: { customerId },
      data: { status: 'suspended', suspendReason: `dunning:invoice-${invoiceId}` },
    });
    await access.reconcile();
    expect((await credentials())[0]!.status).toBe('active');

    // Uno revocado a propósito no se repone.
    await admin.accessCredential.updateMany({ where: { customerId }, data: { status: 'revoked' } });
    await access.reconcile();
    expect(await credentials()).toHaveLength(1);
  });

  it('encola el cobro automático que no llegó a la cola', async () => {
    const invoiceId = await issued();
    await admin.tenant.update({ where: { id: tenantId }, data: { autoChargeOnIssue: true } });
    await admin.paymentMethod.create({
      data: {
        tenantId,
        customerId,
        type: 'card',
        gateway: 'stripe',
        gatewayCustomerId: 'cus_e2e',
        gatewayTokenEncrypted: 'x',
        isDefault: true,
      },
    });
    await admin.$executeRaw`UPDATE invoices SET updated_at = now() - interval '1 hour' WHERE id = ${invoiceId}::uuid`;
    const queue = app.get<Queue>(getQueueToken(QUEUE_PAYMENTS), { strict: false });
    await queue.pause();

    await app.get(AutoChargeService).requeueMissed();
    expect(await queue.getJob(`auto-charge-missed-${invoiceId}`)).toBeTruthy();

    await (await queue.getJob(`auto-charge-missed-${invoiceId}`))!.remove();
    await queue.resume();
  });
});
