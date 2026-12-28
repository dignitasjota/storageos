import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { InvoicesService } from '../src/modules/billing/invoices.service';
import {
  encodeMerchantParameters,
  signRequest,
} from '../src/modules/payments/redsys/redsys-signature';
import { StaleChargesService } from '../src/modules/payments/stale-charges.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const TEST_KEY = 'sq7HjrUOBfKmC576ILgskD5srU870gJ7';
const MINUTE = 60_000;

/**
 * Redsys: un pago aprobado por el banco se aplica exactamente una vez aunque el
 * proceso se corte a medias, y uno que no coincide con lo pedido no se aplica
 * solo, pero el equipo se entera.
 */
describe('Redsys: aplicar lo que cobra el banco (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let auth: { Authorization: string };
  let tenantId: string;
  let customerId: string;
  let token: string;

  const http = () => request(app.getHttpServer());
  const sweep = () => app.get(StaleChargesService, { strict: false }).run();

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const owner = await registerVerifiedUser(app, 'redsys-apply');
    token = owner.accessToken;
    tenantId = owner.tenantId;
    auth = { Authorization: `Bearer ${token}` };
    await http()
      .put('/settings/redsys')
      .set(auth)
      .send({
        merchantCode: '999008881',
        terminal: '1',
        secretKey: TEST_KEY,
        environment: 'test',
        enabled: true,
        cardOnFileEnabled: true,
      })
      .expect(200);
    customerId = await createCustomer(app, token);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  async function issuedInvoice(): Promise<string> {
    const id = await createDraftInvoice(app, token, customerId, { unitPrice: 100 });
    await http().post(`/invoices/${id}/issue`).set(auth).expect(200);
    return id;
  }

  async function redirect(invoiceId: string): Promise<string> {
    const res = await http()
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({})
      .expect(200);
    const params = JSON.parse(
      Buffer.from(res.body.merchantParameters, 'base64').toString('utf8'),
    ) as Record<string, string>;
    return params.DS_MERCHANT_ORDER!;
  }

  function notify(order: string, extra: Record<string, string> = {}) {
    const mp = encodeMerchantParameters({
      Ds_Order: order,
      Ds_Response: '0000',
      Ds_Amount: '12100',
      Ds_Currency: '978',
      ...extra,
    });
    return http()
      .post('/webhooks/redsys')
      .send({
        Ds_SignatureVersion: 'HMAC_SHA256_V1',
        Ds_MerchantParameters: mp,
        Ds_Signature: signRequest(mp, order, TEST_KEY),
      })
      .expect(200);
  }

  const orderOf = (order: string) => admin.redsysOrder.findUniqueOrThrow({ where: { order } });
  const invoiceOf = (id: string) => admin.invoice.findUniqueOrThrow({ where: { id } });
  const age = (order: string, minutes: number, paidMinutes = minutes) =>
    admin.redsysOrder.update({
      where: { order },
      data: {
        applyingAt: new Date(Date.now() - minutes * MINUTE),
        paidAt: new Date(Date.now() - paidMinutes * MINUTE),
      },
    });
  const notices = (order: string) =>
    admin.notification.findMany({
      where: { tenantId, type: { startsWith: 'redsys.' }, body: { contains: order } },
    });
  /** La base de datos (o el proceso) falla justo al ir a registrar el cobro. */
  const breakOnce = () =>
    jest
      .spyOn(app.get(InvoicesService, { strict: false }), 'markPaidManually')
      .mockRejectedValueOnce(new Error('conexión perdida'));

  it('corte al aplicarlo: no se puede pagar otra vez y se termina de aplicar una sola vez', async () => {
    const invoiceId = await issuedInvoice();
    const order = await redirect(invoiceId);
    breakOnce();
    await notify(order);
    expect((await orderOf(order)).status).toBe('applying');
    expect((await invoiceOf(invoiceId)).status).toBe('issued');

    // Recién aprobada: puede estar aplicándola otro proceso, ni el reenvío ni el
    // repaso la tocan, y no se puede volver a pagar.
    await notify(order);
    await sweep();
    expect(await admin.payment.count({ where: { invoiceId } })).toBe(0);
    const again = await http()
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({});
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('payment_in_progress');

    // Pasado el margen, repasos y reenvíos a la vez: un solo cobro.
    await age(order, 10);
    await Promise.all([sweep(), sweep(), notify(order), notify(order)]);
    expect((await orderOf(order)).status).toBe('paid');
    const invoice = await invoiceOf(invoiceId);
    expect(invoice.status).toBe('paid');
    expect(Number(invoice.amountPaid)).toBe(121);
    expect(await admin.payment.count({ where: { invoiceId } })).toBe(1);
    expect(await notices(order)).toHaveLength(0);

    await notify(order);
    await sweep();
    expect(await admin.payment.count({ where: { invoiceId } })).toBe(1);
  });

  it('el reenvío de Redsys también retoma la que se quedó a medias', async () => {
    const invoiceId = await issuedInvoice();
    const order = await redirect(invoiceId);
    breakOnce();
    await notify(order);
    await age(order, 10);
    await notify(order);
    expect((await orderOf(order)).status).toBe('paid');
    expect((await invoiceOf(invoiceId)).status).toBe('paid');
  });

  it('corte entre dos facturas de la misma orden: solo aplica la que faltaba', async () => {
    const [first, second] = [await issuedInvoice(), await issuedInvoice()];
    const order = `7${Date.now().toString().slice(-11)}`;
    await admin.redsysOrder.create({
      data: {
        order,
        tenantId,
        invoiceId: first,
        extraInvoiceIds: [second],
        amountCents: 24200,
        status: 'pending',
      },
    });
    const invoices = app.get(InvoicesService, { strict: false });
    const original = invoices.markPaidManually.bind(invoices);
    jest
      .spyOn(invoices, 'markPaidManually')
      .mockImplementationOnce(original)
      .mockRejectedValueOnce(new Error('conexión perdida'));
    await notify(order, { Ds_Amount: '24200' });
    expect((await invoiceOf(first)).status).toBe('paid');
    expect((await invoiceOf(second)).status).toBe('issued');

    await age(order, 10);
    await sweep();
    expect((await invoiceOf(second)).status).toBe('paid');
    expect(await admin.payment.count({ where: { invoiceId: first } })).toBe(1);
    expect(await admin.payment.count({ where: { invoiceId: second } })).toBe(1);
    expect((await orderOf(order)).status).toBe('paid');
    expect(await notices(order)).toHaveLength(0);
  });

  it('una hora sin poder aplicarla: un solo aviso, y si luego no cabe, otro', async () => {
    const invoiceId = await issuedInvoice();
    const order = await redirect(invoiceId);
    breakOnce();
    await notify(order);
    for (let i = 0; i < 2; i++) {
      await age(order, 10, 90);
      breakOnce();
      await sweep();
    }
    expect((await orderOf(order)).status).toBe('applying');
    expect(await notices(order)).toHaveLength(1);

    // Entretanto se cobró en efectivo: lo de Redsys sobra.
    await http()
      .post(`/invoices/${invoiceId}/mark-paid`)
      .set(auth)
      .send({ amount: 121, methodType: 'cash' })
      .expect(200);
    await age(order, 10, 90);
    await sweep();
    expect((await orderOf(order)).status).toBe('paid');
    expect(await notices(order)).toHaveLength(2);
    expect(await admin.payment.count({ where: { invoiceId } })).toBe(1);
  });

  it('tarjeta guardada: el pago en curso toma el resultado que ya tenía su orden', async () => {
    const cases = [
      { status: 'applying', payment: 'succeeded', invoice: 'paid' },
      { status: 'paid', payment: 'succeeded', invoice: 'paid' },
      { status: 'failed', payment: 'failed', invoice: 'issued' },
    ];
    const rows: { invoiceId: string; order: string; expected: (typeof cases)[number] }[] = [];
    for (const [i, expected] of cases.entries()) {
      const invoiceId = await issuedInvoice();
      const order = `6${i}${Date.now().toString().slice(-10)}`;
      const old = new Date(Date.now() - 30 * MINUTE);
      await admin.redsysOrder.create({
        data: {
          order,
          tenantId,
          invoiceId,
          amountCents: 12100,
          status: expected.status,
          dsResponse: expected.status === 'failed' ? '0190' : '0000',
          ...(expected.status === 'failed' ? {} : { paidAt: old, applyingAt: old }),
        },
      });
      await admin.payment.create({
        data: {
          tenantId,
          invoiceId,
          customerId,
          amount: 121,
          status: 'processing',
          methodType: 'card',
          gateway: 'redsys',
          gatewayPaymentId: order,
          createdAt: old,
        },
      });
      rows.push({ invoiceId, order, expected });
    }
    await Promise.all([sweep(), sweep()]);
    for (const { invoiceId, order, expected } of rows) {
      const payments = await admin.payment.findMany({ where: { invoiceId } });
      expect(payments.map((p) => p.status)).toEqual([expected.payment]);
      const invoice = await invoiceOf(invoiceId);
      expect(invoice.status).toBe(expected.invoice);
      expect(Number(invoice.amountPaid)).toBe(expected.invoice === 'paid' ? 121 : 0);
      expect((await orderOf(order)).status).toBe(expected.status === 'failed' ? 'failed' : 'paid');
    }
  });

  it('tarjeta guardada, cobro parcial: el corte antes de cerrar la orden no lo registra dos veces', async () => {
    const invoiceId = await issuedInvoice();
    const order = `65${Date.now().toString().slice(-10)}`;
    const old = new Date(Date.now() - 30 * MINUTE);
    await admin.redsysOrder.create({
      data: {
        order,
        tenantId,
        invoiceId,
        amountCents: 6050,
        status: 'applying',
        dsResponse: '0000',
        paidAt: old,
        applyingAt: old,
      },
    });
    await admin.payment.create({
      data: {
        tenantId,
        invoiceId,
        customerId,
        amount: 60.5,
        status: 'succeeded',
        paidAt: old,
        methodType: 'card',
        gateway: 'redsys',
        gatewayPaymentId: order,
      },
    });
    await admin.invoice.update({ where: { id: invoiceId }, data: { amountPaid: 60.5 } });
    await Promise.all([sweep(), sweep()]);
    expect((await orderOf(order)).status).toBe('paid');
    expect(await admin.payment.count({ where: { invoiceId } })).toBe(1);
    expect(Number((await invoiceOf(invoiceId)).amountPaid)).toBe(60.5);
    expect(await notices(order)).toHaveLength(0);
  });

  it.each([
    ['otro importe', { Ds_Amount: '100' }],
    ['otra moneda', { Ds_Currency: '840' }],
  ])('aviso firmado con %s: no se aplica y el equipo se entera una vez', async (_, extra) => {
    const invoiceId = await issuedInvoice();
    const order = await redirect(invoiceId);
    await notify(order, extra);
    await notify(order, extra);
    const row = await orderOf(order);
    expect(row.status).toBe('review');
    expect(row.reviewNotifiedAt).not.toBeNull();
    const invoice = await invoiceOf(invoiceId);
    expect(invoice.status).toBe('issued');
    expect(Number(invoice.amountPaid)).toBe(0);
    expect(await admin.payment.count({ where: { invoiceId } })).toBe(0);
    const found = await notices(order);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      type: 'redsys.notice_mismatch',
      link: `/invoices/${invoiceId}`,
    });

    // Un aviso posterior que sí cuadra se aplica.
    await notify(order);
    expect((await orderOf(order)).status).toBe('paid');
    expect((await invoiceOf(invoiceId)).status).toBe('paid');
  });

  it('un aviso que no cuadra y no se pudo avisar lo recupera el repaso', async () => {
    const invoiceId = await issuedInvoice();
    const order = await redirect(invoiceId);
    await notify(order, { Ds_Amount: '100' });
    await admin.notification.deleteMany({ where: { tenantId, body: { contains: order } } });
    await admin.redsysOrder.update({
      where: { order },
      data: { reviewNotifiedAt: null, paidAt: new Date(Date.now() - 10 * MINUTE) },
    });
    await sweep();
    await sweep();
    expect(await notices(order)).toHaveLength(1);
  });
});
