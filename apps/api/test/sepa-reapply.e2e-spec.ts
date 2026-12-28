import { BadRequestException } from '@nestjs/common';
import request from 'supertest';

import { InvoicesService } from '../src/modules/billing/invoices.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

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

interface Row {
  itemId: string;
  invoiceId: string;
  itemStatus: string;
  endToEndId: string;
  unappliedResolved: boolean;
}

/**
 * Lo que el banco cobró no acaba rechazado, sin aplicar ni en otra remesa por
 * un error nuestro, y lo que quedó sin aplicar se puede volver a aplicar.
 */
describe('Remesas SEPA: errores técnicos y volver a aplicar (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let invoices: InvoicesService;
  let token: string;
  let tenantId: string;
  let customerId: string;

  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function newCustomer(): Promise<string> {
    const id = await createCustomer(app, token, {
      email: `reapply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@e2e.local`,
    });
    await http()
      .post('/sepa/mandates')
      .set(auth())
      .send({ customerId: id, iban: DEBTOR_IBAN, signedOutside: true, signedAt: '2026-01-15' })
      .expect(201);
    return id;
  }

  async function issued(unitPrice = 100): Promise<string> {
    const id = await createDraftInvoice(app, token, customerId, { unitPrice });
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

  const rows = async (id: string) =>
    (await http().get(`/sepa/remittances/${id}/prenotices`).set(auth()).expect(200)).body as Row[];
  const rowOf = async (id: string, invoiceId: string) =>
    (await rows(id)).find((i) => i.invoiceId === invoiceId)!;
  const confirm = (id: string, body: object = {}) =>
    http().post(`/sepa/remittances/${id}/confirm`).set(auth()).send(body);
  const isEligible = async (invoiceId: string) => {
    const p = await http().post('/sepa/remittances/preview').set(auth()).expect(200);
    return (p.body.eligible as { invoiceId: string }[]).some((e) => e.invoiceId === invoiceId);
  };
  const payments = (invoiceId: string) => admin.payment.count({ where: { invoiceId } });
  const notices = (type: string, link?: string) =>
    admin.notification.findMany({ where: { tenantId, type, ...(link ? { link } : {}) } });

  /** Un adeudo que se quedó «sin aplicar» por un fallo técnico, como antes. */
  async function legacyUnapplied(): Promise<{ rem: string; invoice: string; item: string }> {
    const invoice = await issued();
    const rem = await remittance([invoice]);
    const item = (await rowOf(rem, invoice)).itemId;
    await admin.sepaRemittance.update({
      where: { id: rem },
      data: { status: 'confirmed', confirmedAt: new Date() },
    });
    await admin.sepaRemittanceItem.update({ where: { id: item }, data: { status: 'unapplied' } });
    return { rem, invoice, item };
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    invoices = app.get(InvoicesService);
    const owner = await registerVerifiedUser(app, 'separeapply');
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
    customerId = await newCustomer();
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('un error técnico deja el adeudo por registrar y se termina después', async () => {
    const a = await issued(100);
    const b = await issued(40);
    const rem = await remittance([a, b]);
    jest
      .spyOn(invoices, 'registerManualPayment')
      .mockRejectedValueOnce(new Error('Transaction already closed'));

    const first = await confirm(rem).expect(200);
    expect(first.body).toMatchObject({
      status: 'confirmed',
      collectedCount: 1,
      pendingCount: 1,
      unappliedCount: 0,
      failedCount: 0,
    });
    const stuck = (await rows(rem)).find((i) => i.itemStatus === 'pending')!;
    expect(await payments(stuck.invoiceId)).toBe(0);
    // Ni entra en otra remesa ni se cobra por otra vía mientras tanto.
    expect(await isEligible(stuck.invoiceId)).toBe(false);
    await http()
      .post(`/invoices/${stuck.invoiceId}/mark-paid`)
      .set(auth())
      .send({ amount: 1, methodType: 'cash' })
      .expect(409);
    expect(await notices('sepa.remittance_incomplete', `/sepa-remittances/${rem}`)).toHaveLength(1);

    // Terminó con errores: se puede acabar ya, sin esperar los minutos de un corte.
    const done = await confirm(rem).expect(200);
    expect(done.body).toMatchObject({ collectedCount: 2, pendingCount: 0, unappliedCount: 0 });
    expect(await payments(a)).toBe(1);
    expect(await payments(b)).toBe(1);
    await confirm(rem).expect(400);
  });

  it('un error después de registrar el cobro no lo deja sin aplicar ni lo repite', async () => {
    const id = await issued();
    const rem = await remittance([id]);
    const original = invoices.registerManualPayment.bind(invoices);
    jest.spyOn(invoices, 'registerManualPayment').mockImplementationOnce(async (args) => {
      await original(args);
      throw new Error('Connection terminated');
    });
    const r = await confirm(rem).expect(200);
    expect(r.body).toMatchObject({ collectedCount: 1, pendingCount: 0, unappliedCount: 0 });
    const item = await admin.sepaRemittanceItem.findFirstOrThrow({ where: { remittanceId: rem } });
    expect(item.paymentId).not.toBeNull();
    expect(await payments(id)).toBe(1);
  });

  it('dos registros a la vez cobran una vez y ninguno deja el adeudo sin aplicar', async () => {
    const ids = [await issued(10), await issued(20), await issued(30)];
    const rem = await remittance(ids);
    // El primero sigue en marcha cuando otra persona lo reanuda.
    const original = invoices.registerManualPayment.bind(invoices);
    let resumed: Promise<request.Response> | null = null;
    jest.spyOn(invoices, 'registerManualPayment').mockImplementation(async (args) => {
      if (!resumed) {
        await admin.sepaRemittance.update({
          where: { id: rem },
          data: { confirmedAt: new Date(Date.now() - 10 * 60_000) },
        });
        resumed = confirm(rem).then((x) => x);
        await new Promise((ok) => setTimeout(ok, 150));
      }
      return original(args);
    });
    const first = await confirm(rem);
    const second = await resumed!;
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((await rows(rem)).map((i) => i.itemStatus)).toEqual([
      'collected',
      'collected',
      'collected',
    ]);
    for (const id of ids) expect(await payments(id)).toBe(1);
  });

  it('los rechazados quedan marcados aunque falle el registro del resto', async () => {
    const ok = await issued(100);
    const rejected = await issued(50);
    const rem = await remittance([ok, rejected]);
    const item = (await rowOf(rem, rejected)).itemId;
    jest.spyOn(invoices, 'registerManualPayment').mockRejectedValueOnce(new Error('timeout'));
    const r = await confirm(rem, { rejectedItemIds: [item] }).expect(200);
    expect(r.body).toMatchObject({ failedCount: 1, pendingCount: 1, collectedCount: 0 });
    // Al terminar, sin volver a marcarlo, el rechazado no se cobra.
    await confirm(rem).expect(200);
    expect(await payments(rejected)).toBe(0);
    expect(await payments(ok)).toBe(1);
  });

  it('un rechazo de la factura sí lo deja sin aplicar; se aplica después y solo una vez', async () => {
    const id = await issued();
    const rem = await remittance([id]);
    jest
      .spyOn(invoices, 'registerManualPayment')
      .mockRejectedValueOnce(
        new BadRequestException({ code: 'invoice_not_payable', message: 'No pagable' }),
      );
    const r = await confirm(rem).expect(200);
    expect(r.body).toMatchObject({ unappliedCount: 1, pendingCount: 0 });
    const { itemId } = await rowOf(rem, id);
    // El banco ya la cobró: no entra en otra remesa.
    expect(await isEligible(id)).toBe(false);
    const other = await http()
      .post('/sepa/remittances')
      .set(auth())
      .send({ name: 'Otra remesa', collectionDate: futureCollectionDate(20), invoiceIds: [id] })
      .expect(400);
    expect(other.body.code).toBe('no_eligible_invoices');

    const apply = () => http().post(`/sepa/remittances/${rem}/items/${itemId}/apply`).set(auth());
    const both = await Promise.all([apply(), apply()]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await rowOf(rem, id)).itemStatus).toBe('collected');
    expect(await payments(id)).toBe(1);
    const paid = await admin.invoice.findUniqueOrThrow({ where: { id } });
    expect(paid.status).toBe('paid');
    // Con la fecha del cargo, no la de hoy.
    const row = await admin.sepaRemittance.findUniqueOrThrow({ where: { id: rem } });
    expect(paid.paidAt!.toISOString().slice(0, 10)).toBe(
      row.collectionDate.toISOString().slice(0, 10),
    );
    expect((await apply()).body.code).toBe('item_not_unapplied');
  });

  it('si su cobro ya se había registrado, aplicarlo solo lo enlaza', async () => {
    // El cobro entró y se perdió la respuesta: antes quedaba «sin aplicar».
    const { rem, invoice, item } = await legacyUnapplied();
    const { endToEndId } = await rowOf(rem, invoice);
    const { paymentId } = await invoices.registerManualPayment({
      tenantId,
      userId: null,
      invoiceId: invoice,
      input: {
        amount: 121,
        methodType: 'sepa_debit',
        notes: `Remesa SEPA x · ${endToEndId}`,
        overridePaymentInFlight: true,
      },
      meta: {},
    });
    await http().post(`/sepa/remittances/${rem}/items/${item}/apply`).set(auth()).expect(200);
    const row = await admin.sepaRemittanceItem.findUniqueOrThrow({ where: { id: item } });
    expect(row).toMatchObject({ status: 'collected', paymentId });
    expect(await payments(invoice)).toBe(1);
  });

  it('no se aplica sobre una factura ya pagada: se marca resuelto', async () => {
    const { rem, invoice, item } = await legacyUnapplied();
    await http()
      .post(`/invoices/${invoice}/mark-paid`)
      .set(auth())
      .send({ amount: 121, methodType: 'cash' })
      .expect(200);
    const denied = await http()
      .post(`/sepa/remittances/${rem}/items/${item}/apply`)
      .set(auth())
      .expect(400);
    expect(denied.body.code).toBe('invoice_not_payable');
    expect((await rowOf(rem, invoice)).itemStatus).toBe('unapplied');

    const resolved = await http()
      .post(`/sepa/remittances/${rem}/items/${item}/resolve`)
      .set(auth())
      .expect(200);
    expect(resolved.body.unappliedCount).toBe(0);
    expect((await rowOf(rem, invoice)).unappliedResolved).toBe(true);
    expect(
      await admin.auditLog.count({ where: { tenantId, action: 'sepa.item_unapplied_resolved' } }),
    ).toBe(1);
    // Resuelto: ni se aplica ni se resuelve otra vez.
    for (const action of ['apply', 'resolve']) {
      const again = await http()
        .post(`/sepa/remittances/${rem}/items/${item}/${action}`)
        .set(auth())
        .expect(409);
      expect(again.body.code).toBe('item_not_unapplied');
    }
  });

  it('resuelto (dinero devuelto), la factura puede volver a domiciliarse', async () => {
    const { rem, invoice, item } = await legacyUnapplied();
    expect(await isEligible(invoice)).toBe(false);
    await http().post(`/sepa/remittances/${rem}/items/${item}/resolve`).set(auth()).expect(200);
    expect(await isEligible(invoice)).toBe(true);
  });

  it('con la factura en otra remesa pendiente no se aplica encima', async () => {
    const { rem, invoice, item } = await legacyUnapplied();
    // Antes de este cambio podía haber entrado en la siguiente remesa.
    const src = await admin.sepaRemittanceItem.findUniqueOrThrow({ where: { id: item } });
    const next = await admin.sepaRemittance.create({
      data: {
        tenantId,
        name: 'Remesa siguiente',
        messageId: `REM-${Date.now()}`,
        collectionDate: new Date('2027-06-01T00:00:00Z'),
        items: {
          create: {
            tenantId,
            invoiceId: invoice,
            mandateId: src.mandateId,
            amount: src.amount,
            sequenceType: 'RCUR',
            endToEndId: `E2E-NEXT-${Date.now()}`,
          },
        },
      },
    });
    const denied = await http()
      .post(`/sepa/remittances/${rem}/items/${item}/apply`)
      .set(auth())
      .expect(409);
    expect(denied.body.code).toBe('invoice_in_sepa_remittance');
    expect(denied.body.message).toContain('Remesa siguiente');
    expect(await payments(invoice)).toBe(0);
    await http().post(`/sepa/remittances/${next.id}/cancel`).set(auth()).expect(200);
    await http().post(`/sepa/remittances/${rem}/items/${item}/apply`).set(auth()).expect(200);
    expect(await payments(invoice)).toBe(1);
  });

  it('si el banco devuelve un adeudo sin aplicar, deja de estar por devolver', async () => {
    const { rem, invoice } = await legacyUnapplied();
    const { messageId } = await admin.sepaRemittance.findUniqueOrThrow({ where: { id: rem } });
    const { endToEndId } = await rowOf(rem, invoice);
    const r = await http()
      .post('/sepa/remittances/bank-response')
      .set(auth())
      .send({
        content: `<Document><CstmrPmtStsRpt><OrgnlGrpInfAndSts><OrgnlMsgId>${messageId}</OrgnlMsgId></OrgnlGrpInfAndSts><OrgnlPmtInfAndSts><TxInfAndSts><OrgnlEndToEndId>${endToEndId}</OrgnlEndToEndId><TxSts>RJCT</TxSts><StsRsnInf><Rsn><Cd>AM04</Cd></Rsn></StsRsnInf></TxInfAndSts></OrgnlPmtInfAndSts></CstmrPmtStsRpt></Document>`,
      })
      .expect(200);
    expect(r.body.returned).toBe(1);
    expect((await rowOf(rem, invoice)).itemStatus).toBe('returned');
    expect(await isEligible(invoice)).toBe(true);
  });
});
