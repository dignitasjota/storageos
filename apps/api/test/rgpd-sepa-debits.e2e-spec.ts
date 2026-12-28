import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { futureCollectionDate } from './helpers/platform-sepa';
import { reachCollectionDate } from './helpers/sepa';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/** Anonimizar a un inquilino con adeudos SEPA que el banco cobra o ya cobró. */
describe('Anonimizar con adeudos en una remesa SEPA (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let token: string;

  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const anonymize = (id: string) =>
    http().post(`/rgpd/customers/${id}/anonymize`).query({ confirmDebt: '1' }).set(auth());
  const preview = async (id: string) =>
    (await http().get(`/rgpd/customers/${id}/anonymize-preview`).set(auth()).expect(200)).body as {
      canAnonymize: boolean;
      blockers: { pendingDebits: number; unappliedDebits: number };
    };
  const name = async (id: string) =>
    (await admin.customer.findUniqueOrThrow({ where: { id } })).firstName;
  const mandate = async (customerId: string) =>
    (await admin.sepaMandate.findFirstOrThrow({ where: { customerId } })).status;

  async function debtor(): Promise<{ customerId: string; invoice: string }> {
    const customerId = await createCustomer(app, token, { firstName: 'Marta' });
    await http()
      .post('/sepa/mandates')
      .set(auth())
      .send({
        customerId,
        iban: 'ES7921000813610123456789',
        signedOutside: true,
        signedAt: '2026-01-15',
      })
      .expect(201);
    const invoice = await createDraftInvoice(app, token, customerId, { unitPrice: 100 });
    await http().post(`/invoices/${invoice}/issue`).set(auth()).expect(200);
    return { customerId, invoice };
  }

  const remittance = (invoice: string) =>
    http()
      .post('/sepa/remittances')
      .set(auth())
      .send({
        name: `Remesa ${Date.now()}`,
        collectionDate: futureCollectionDate(20),
        invoiceIds: [invoice],
      });

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    const owner = await registerVerifiedUser(app, 'rgpdsepa');
    await setTenantPlan(owner.slug, 'pro');
    token = owner.accessToken;
    await ensureDefaultSeries(app, token);
    await http()
      .put('/sepa/settings')
      .set(auth())
      .send({
        creditorName: 'Trasteros SL',
        creditorId: 'ES97ZZZB12345678',
        creditorIban: 'ES9121000418450200051332',
        creditorAddress: 'Calle Mayor 1',
        creditorPostalCode: '28001',
        creditorCity: 'Madrid',
        enabled: true,
      })
      .expect(200);
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('con un adeudo sin cerrar no se anonimiza; al cancelar la remesa, sí', async () => {
    const { customerId, invoice } = await debtor();
    const rem = (await remittance(invoice).expect(201)).body.id as string;
    expect(await preview(customerId)).toMatchObject({
      canAnonymize: false,
      blockers: { pendingDebits: 1, unappliedDebits: 0 },
    });
    expect((await anonymize(customerId).expect(409)).body.code).toBe('mandate_in_remittance');
    expect(await name(customerId)).toBe('Marta');
    expect(await mandate(customerId)).toBe('active');

    // Tampoco si el mandato se dio de baja a sabiendas: el adeudo sigue en el banco.
    const m = await admin.sepaMandate.findFirstOrThrow({ where: { customerId } });
    await http()
      .delete(`/sepa/mandates/${m.id}`)
      .query({ acknowledgeLiveDebits: 'true' })
      .set(auth())
      .expect((r) => expect([200, 204]).toContain(r.status));
    await anonymize(customerId).expect(409);

    await http().post(`/sepa/remittances/${rem}/cancel`).set(auth()).expect(200);
    expect(await preview(customerId)).toMatchObject({ canAnonymize: true });
    await anonymize(customerId).expect((r) => expect(r.status).toBeLessThan(300));
    expect(await name(customerId)).not.toBe('Marta');
  });

  it('con un adeudo cobrado sin aplicar, hay que resolverlo antes', async () => {
    const { customerId, invoice } = await debtor();
    const rem = (await remittance(invoice).expect(201)).body.id as string;
    await reachCollectionDate(app, rem);
    await admin.invoice.update({
      where: { id: invoice },
      data: { status: 'paid', amountPaid: 121 },
    });
    await http().post(`/sepa/remittances/${rem}/confirm`).set(auth()).send({}).expect(200);
    expect(await preview(customerId)).toMatchObject({
      canAnonymize: false,
      blockers: { pendingDebits: 0, unappliedDebits: 1 },
    });
    expect((await anonymize(customerId).expect(409)).body.code).toBe('sepa_debit_unapplied');
    const item = await admin.sepaRemittanceItem.findFirstOrThrow({ where: { remittanceId: rem } });
    await http()
      .post(`/sepa/remittances/${rem}/items/${item.id}/resolve`)
      .set(auth())
      .expect((r) => expect([200, 201]).toContain(r.status));
    await anonymize(customerId).expect((r) => expect(r.status).toBeLessThan(300));
    expect(await mandate(customerId)).toBe('cancelled');
  });

  it('a la vez que se genera la remesa: o entra el adeudo o se anonimiza, nunca los dos', async () => {
    for (let i = 0; i < 6; i++) {
      const { customerId, invoice } = await debtor();
      const [rem, anon] = await Promise.all([remittance(invoice), anonymize(customerId)]);
      const live = await admin.sepaRemittanceItem.count({
        where: { invoiceId: invoice, status: 'pending' },
      });
      const anonymized = (await name(customerId)) !== 'Marta';
      expect([rem.status, anon.status].every((s) => s < 500)).toBe(true);
      expect([rem.status, anon.status].filter((s) => s < 300)).toHaveLength(1);
      expect(live === 1).toBe(!anonymized);
    }
  });
});
