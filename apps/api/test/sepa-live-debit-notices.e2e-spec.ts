import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { SepaAutomationService } from '../src/modules/sepa/sepa-automation.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { futureCollectionDate } from './helpers/platform-sepa';
import { reachCollectionDate } from './helpers/sepa';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const CREDITOR_IBAN = 'ES9121000418450200051332';
const DEBTOR_IBAN = 'ES7921000813610123456789';
const OTHER_IBAN = 'ES6621000418401234567891';

/**
 * Se avisa de una remesa registrada a medias (sus facturas quedan congeladas)
 * y de un mandato que se retira con un adeudo suyo ya en el banco.
 */
describe('Remesas SEPA: avisos de registro a medias y de mandato retirado (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let token: string;
  let tenantId: string;

  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function newCustomer(): Promise<{ customerId: string; mandateId: string }> {
    const id = await createCustomer(app, token, {
      email: `warn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@e2e.local`,
    });
    const m = await http()
      .post('/sepa/mandates')
      .set(auth())
      .send({ customerId: id, iban: DEBTOR_IBAN, signedOutside: true, signedAt: '2026-01-15' })
      .expect(201);
    return { customerId: id, mandateId: m.body.id as string };
  }

  async function issued(customer: string): Promise<string> {
    const id = await createDraftInvoice(app, token, customer, { unitPrice: 100 });
    await http().post(`/invoices/${id}/issue`).set(auth()).expect(200);
    return id;
  }

  async function remittance(invoiceIds: string[]): Promise<string> {
    const r = await http()
      .post('/sepa/remittances')
      .set(auth())
      .send({ name: `Remesa ${Date.now()}`, collectionDate: futureCollectionDate(20), invoiceIds })
      .expect(201);
    await reachCollectionDate(app, r.body.id as string);
    return r.body.id as string;
  }

  const confirm = (id: string, body: object = {}) =>
    http().post(`/sepa/remittances/${id}/confirm`).set(auth()).send(body);
  const payments = (invoiceId: string) => admin.payment.count({ where: { invoiceId } });
  const notices = (type: string, link?: string) =>
    admin.notification.findMany({ where: { tenantId, type, ...(link ? { link } : {}) } });

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    const owner = await registerVerifiedUser(app, 'sepawarn');
    await setTenantPlan(owner.slug, 'pro');
    token = owner.accessToken;
    tenantId = owner.tenantId;
    await ensureDefaultSeries(app, token);
    await http()
      .put('/sepa/settings')
      .set(auth())
      .send({
        creditorName: 'Trasteros SL',
        creditorId: 'ES97ZZZB12345678',
        creditorIban: CREDITOR_IBAN,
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

  it('una remesa registrada a medias avisa una vez pasada una hora', async () => {
    const automation = app.get(SepaAutomationService);
    const id = await issued((await newCustomer()).customerId);
    const rem = await remittance([id]);
    const link = `/sepa-remittances/${rem}`;
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    // Ya se avisó de que estaba sin registrar; después se registró a medias.
    await admin.sepaRemittance.update({
      where: { id: rem },
      data: { status: 'confirmed', confirmedAt: at(30), staleNotifiedAt: at(600) },
    });
    await automation.notifyStale();
    expect(await notices('sepa.remittance_incomplete', link)).toHaveLength(0);
    await admin.sepaRemittance.update({ where: { id: rem }, data: { confirmedAt: at(90) } });
    await Promise.all([automation.notifyStale(), automation.notifyStale()]);
    await automation.notifyStale();
    expect(await notices('sepa.remittance_incomplete', link)).toHaveLength(1);
    // Terminada, no vuelve a avisar.
    await confirm(rem).expect(200);
    await automation.notifyStale();
    expect(await notices('sepa.remittance_incomplete', link)).toHaveLength(1);
  });

  it('cancelar o sustituir un mandato con un adeudo en una remesa viva avisa antes', async () => {
    const c = await newCustomer();
    const id = await issued(c.customerId);
    const rem = await remittance([id]);
    const { name } = await admin.sepaRemittance.findUniqueOrThrow({ where: { id: rem } });
    const status = async () =>
      (await admin.sepaMandate.findUniqueOrThrow({ where: { id: c.mandateId } })).status;

    const denied = await http().delete(`/sepa/mandates/${c.mandateId}`).set(auth()).expect(409);
    expect(denied.body.code).toBe('mandate_in_remittance');
    expect(denied.body.message).toContain(name);
    expect(denied.body.details.remittances).toEqual([
      expect.objectContaining({ id: rem, name, amount: 121 }),
    ]);
    const paper = {
      customerId: c.customerId,
      iban: OTHER_IBAN,
      signedOutside: true,
      signedAt: '2026-02-01',
    };
    const replaced = await http().post('/sepa/mandates').set(auth()).send(paper).expect(409);
    expect(replaced.body.code).toBe('mandate_in_remittance');
    expect(await status()).toBe('active');

    // Sabiéndolo, sigue adelante; el adeudo ya presentado se registra igual.
    await http()
      .post('/sepa/mandates')
      .set(auth())
      .send({ ...paper, acknowledgeLiveDebits: true })
      .expect(201);
    expect(await status()).toBe('cancelled');
    await confirm(rem).expect(200);
    expect(await payments(id)).toBe(1);

    // Sin adeudos vivos no pregunta.
    const next = await admin.sepaMandate.findFirstOrThrow({
      where: { customerId: c.customerId, status: 'active' },
    });
    await http().delete(`/sepa/mandates/${next.id}`).set(auth()).expect(204);
  });

  it('cancelar con la confirmación puesta cancela el mandato', async () => {
    const c = await newCustomer();
    await remittance([await issued(c.customerId)]);
    await http()
      .delete(`/sepa/mandates/${c.mandateId}?acknowledgeLiveDebits=true`)
      .set(auth())
      .expect(204);
    const m = await admin.sepaMandate.findUniqueOrThrow({ where: { id: c.mandateId } });
    expect(m.status).toBe('cancelled');
  });

  it('si es el inquilino quien firma otra cuenta, avisa al equipo', async () => {
    const c = await newCustomer();
    const rem = await remittance([await issued(c.customerId)]);
    const next = await http()
      .post('/sepa/mandates')
      .set(auth())
      .send({ customerId: c.customerId, iban: OTHER_IBAN })
      .expect(201);
    const signToken = (next.body.signingUrl as string).split('/sepa-mandate/')[1]!;
    await http()
      .post(`/public/sepa-mandates/${signToken}/sign`)
      .send({
        signerName: 'Ana Titular',
        address: 'Calle Falsa 123',
        postalCode: '28002',
        city: 'Madrid',
        country: 'ES',
        place: 'Madrid',
        method: 'typed',
        typedSignature: 'Ana Titular',
        accept: true,
      })
      .expect(200);
    const found = await notices('sepa.mandate_live_debit', `/sepa-remittances/${rem}`);
    expect(found).toHaveLength(1);
  });

  it('un mandato cancelado mientras se genera la remesa no entra en el fichero', async () => {
    // Varias veces: el orden en que llegan cambia.
    for (let n = 0; n < 6; n++) {
      const c = await newCustomer();
      const id = await issued(c.customerId);
      const [created, cancelled] = await Promise.all([
        http()
          .post('/sepa/remittances')
          .set(auth())
          .send({ name: 'Carrera', collectionDate: futureCollectionDate(20), invoiceIds: [id] }),
        http().delete(`/sepa/mandates/${c.mandateId}`).set(auth()),
      ]);
      // O entra en la remesa y la baja avisa, o se da de baja y no entra.
      expect([
        [201, 409],
        [400, 204],
      ]).toContainEqual([created.status, cancelled.status]);
    }
  });
});
