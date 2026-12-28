import request from 'supertest';

import { CryptoService } from '../src/common/crypto/crypto.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { PAYMENT_GATEWAY, PaymentGateway } from '../src/modules/payments/payment-gateway.interface';
import { PaymentMethodsService } from '../src/modules/payments/payment-methods.service';
import { PaymentsService } from '../src/modules/payments/payments.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { futureCollectionDate } from './helpers/platform-sepa';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const DAY = 86_400_000;

/**
 * Una factura admite varios cobros de pasarela confirmados (cuotas de un plan,
 * cobros parciales), pero solo uno en curso, y nada se cobra si la factura
 * cambió entre que se leyó y se reservó el cobro.
 */
describe('Varios cobros de pasarela por factura (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let gateway: PaymentGateway;
  let methods: PaymentMethodsService;
  let owner: { slug: string; accessToken: string; tenantId: string };
  let intents = 0;
  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${owner.accessToken}` });

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    gateway = app.get<PaymentGateway>(PAYMENT_GATEWAY);
    methods = app.get(PaymentMethodsService);
    owner = await registerVerifiedUser(app, 'gwpart');
    await ensureDefaultSeries(app, owner.accessToken);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  /** La tarjeta guardada se cobra en el momento (simulada). */
  function cardWorks(delayMs = 0) {
    return jest.spyOn(gateway, 'charge').mockImplementation(async () => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      intents += 1;
      return { gatewayPaymentId: `pi_part_${Date.now()}_${intents}`, status: 'succeeded' };
    });
  }

  /** Inquilino con tarjeta guardada y una factura vencida de 121 €. */
  async function setup() {
    const customerId = await createCustomer(app, owner.accessToken);
    await admin.paymentMethod.create({
      data: {
        tenantId: owner.tenantId,
        customerId,
        type: 'card',
        gateway: 'stripe',
        gatewayCustomerId: 'cus_part',
        gatewayTokenEncrypted: app.get(CryptoService).encryptString('pm_part', owner.tenantId),
        isDefault: true,
      },
    });
    const invoiceId = await createDraftInvoice(app, owner.accessToken, customerId, {
      unitPrice: 100,
    });
    await http().post(`/invoices/${invoiceId}/issue`).set(auth()).expect(200);
    await admin.invoice.update({
      where: { id: invoiceId },
      data: { status: 'overdue', dueDate: new Date(Date.now() - 10 * DAY) },
    });
    const invoice = async () => {
      const i = await admin.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      return { status: i.status, amountPaid: Number(i.amountPaid) };
    };
    const payments = async () =>
      (await admin.payment.findMany({ where: { invoiceId }, orderBy: { createdAt: 'asc' } })).map(
        (p) => ({ gateway: p.gateway, status: p.status, amount: Number(p.amount) }),
      );
    const charge = (body: object = {}) =>
      http().post(`/payments/invoices/${invoiceId}/charge`).set(auth()).send(body);
    const notices = () =>
      admin.notification.findMany({
        where: {
          tenantId: owner.tenantId,
          type: 'payment.overpaid',
          link: `/invoices/${invoiceId}`,
        },
      });
    /** Los cobros de antes dejan de ser «de hace un momento». */
    const later = () =>
      admin.payment.updateMany({
        where: { invoiceId },
        data: { paidAt: new Date(Date.now() - DAY) },
      });
    return { customerId, invoiceId, invoice, payments, charge, notices, later };
  }

  /** Hace algo justo entre la lectura de la factura y la reserva del cobro. */
  function between(fn: () => Promise<unknown>) {
    const original = methods.cardContext.bind(methods);
    jest.spyOn(methods, 'cardContext').mockImplementationOnce(async (tenantId) => {
      await fn();
      return original(tenantId);
    });
  }

  it('el inquilino paga con su tarjeta guardada todas las cuotas de su plan', async () => {
    const t = await setup();
    const spy = cardWorks();
    await http()
      .post('/payment-plans')
      .set(auth())
      .send({
        customerId: t.customerId,
        invoiceIds: [t.invoiceId],
        installmentsCount: 2,
        firstDueDate: new Date(Date.now() + 3 * DAY).toISOString().slice(0, 10),
        notifyCustomer: false,
      })
      .expect(201);
    const link = await http().post(`/customers/${t.customerId}/portal-link`).set(auth());
    const token = new URL(link.body.url as string).searchParams.get('token')!;
    const session = await http().post('/portal/login/consume').send({ token }).expect(200);
    const portal = { Authorization: `Bearer ${session.body.accessToken as string}` };
    const payInstallment = () =>
      http()
        .post(`/portal/me/invoices/${t.invoiceId}/charge`)
        .set(portal)
        .send({ installment: true });

    // Doble clic: a la vez y nada más terminar. Solo se cobra una cuota.
    const both = await Promise.all([payInstallment(), payInstallment()]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await payInstallment()).body.code).toBe('duplicate_payment');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await t.invoice()).toEqual({ status: 'overdue', amountPaid: 60.5 });

    await t.later();
    expect((await payInstallment()).body.status).toBe('succeeded');
    expect(await t.payments()).toEqual([
      { gateway: 'stripe', status: 'succeeded', amount: 60.5 },
      { gateway: 'stripe', status: 'succeeded', amount: 60.5 },
    ]);
    expect(await t.invoice()).toEqual({ status: 'paid', amountPaid: 121 });
    expect(await t.notices()).toHaveLength(0);
  });

  it('dos cobros a la vez por el total: un solo cargo', async () => {
    const t = await setup();
    const spy = cardWorks(200);
    const rs = await Promise.all([t.charge(), t.charge(), t.charge()]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await t.invoice()).toEqual({ status: 'paid', amountPaid: 121 });
  });

  it('un parcial nunca pasa de lo que queda pendiente', async () => {
    const t = await setup();
    const spy = cardWorks();
    await t.charge({ amount: 100 }).expect(200);
    await t.later();
    expect((await t.charge({ amount: 100 })).body.code).toBe('invalid_amount');
    await t.charge().expect(200);
    expect(spy.mock.calls.map(([a]) => a.amountCents)).toEqual([10_000, 2_100]);
    expect(await t.invoice()).toEqual({ status: 'paid', amountPaid: 121 });
  });

  it('se paga en efectivo justo antes de reservar el cobro: no se cobra la tarjeta', async () => {
    const t = await setup();
    const spy = cardWorks();
    between(() =>
      http()
        .post(`/invoices/${t.invoiceId}/mark-paid`)
        .set(auth())
        .send({ amount: 121, methodType: 'cash' })
        .expect(200),
    );
    const res = await t.charge().expect(409);
    expect(res.body.code).toBe('invoice_changed');
    expect(spy).not.toHaveBeenCalled();
    expect(await t.payments()).toEqual([{ gateway: 'manual', status: 'succeeded', amount: 121 }]);
  });

  it('se paga una parte justo antes: no se cobra por el importe leído', async () => {
    const t = await setup();
    const spy = cardWorks();
    between(() =>
      http()
        .post(`/invoices/${t.invoiceId}/mark-paid`)
        .set(auth())
        .send({ amount: 21, methodType: 'cash' })
        .expect(200),
    );
    expect((await t.charge().expect(409)).body.code).toBe('invoice_changed');
    expect(spy).not.toHaveBeenCalled();
    await t.charge().expect(200);
    expect(spy.mock.calls[0]![0].amountCents).toBe(10_000);
  });

  it('se anula justo antes de reservar el cobro: no se cobra', async () => {
    const t = await setup();
    const spy = cardWorks();
    between(() =>
      http()
        .post(`/invoices/${t.invoiceId}/cancel`)
        .set(auth())
        .send({ reason: 'Emitida por error' })
        .expect(200),
    );
    expect((await t.charge().expect(409)).body.code).toBe('invoice_changed');
    expect(spy).not.toHaveBeenCalled();
    expect((await t.payments()).filter((p) => p.gateway === 'stripe')).toEqual([]);
  });

  it('entra en una remesa SEPA justo antes de reservar el cobro: no se cobra', async () => {
    await setTenantPlan(owner.slug, 'pro');
    const t = await setup();
    await http()
      .put('/sepa/settings')
      .set(auth())
      .send({
        creditorName: 'Trasteros SL',
        creditorId: 'ES97ZZZB12345678',
        creditorIban: 'ES9121000418450200051332',
        creditorAddress: 'Calle Mayor 1',
        creditorCity: 'Madrid',
        creditorPostalCode: '28001',
        enabled: true,
      })
      .expect(200);
    await http()
      .post('/sepa/mandates')
      .set(auth())
      .send({
        customerId: t.customerId,
        iban: 'ES7921000813610123456789',
        signedOutside: true,
        signedAt: '2026-01-15',
      })
      .expect(201);
    const spy = cardWorks();
    between(() =>
      http()
        .post('/sepa/remittances')
        .set(auth())
        .send({
          name: 'Remesa',
          collectionDate: futureCollectionDate(20),
          invoiceIds: [t.invoiceId],
        })
        .expect(201),
    );
    expect((await t.charge().expect(409)).body.code).toBe('invoice_in_sepa_remittance');
    expect(spy).not.toHaveBeenCalled();
  });

  it('cobro manual y cobro por pasarela a la vez: la factura se cobra una vez', async () => {
    for (let i = 0; i < 4; i += 1) {
      const t = await setup();
      cardWorks(50);
      const rs = await Promise.all([
        t.charge(),
        http()
          .post(`/invoices/${t.invoiceId}/mark-paid`)
          .set(auth())
          .send({ amount: 121, methodType: 'cash' }),
      ]);
      expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
      expect(await t.invoice()).toEqual({ status: 'paid', amountPaid: 121 });
      expect((await t.payments()).filter((p) => p.status === 'succeeded')).toHaveLength(1);
      jest.restoreAllMocks();
    }
  });

  it('si al confirmarse la factura ya estaba pagada, el cobro queda registrado y se avisa', async () => {
    const t = await setup();
    // Se registra a mano (confirmando que hay un cobro en curso) mientras se cobra la tarjeta.
    jest.spyOn(gateway, 'charge').mockImplementation(async () => {
      await http()
        .post(`/invoices/${t.invoiceId}/mark-paid`)
        .set(auth())
        .send({ amount: 121, methodType: 'cash', overridePaymentInFlight: true })
        .expect(200);
      return { gatewayPaymentId: `pi_over_${Date.now()}`, status: 'succeeded' };
    });
    await t.charge().expect(200);
    expect((await t.payments()).map((p) => p.status)).toEqual(['succeeded', 'succeeded']);
    expect(await t.invoice()).toEqual({ status: 'paid', amountPaid: 242 });
    const notices = await t.notices();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain('121.00 €');
  });

  it('un cobro confirmado de una factura anulada se registra y se avisa entero', async () => {
    const t = await setup();
    const gatewayPaymentId = `pi_void_${Date.now()}`;
    await admin.payment.create({
      data: {
        tenantId: owner.tenantId,
        invoiceId: t.invoiceId,
        customerId: t.customerId,
        amount: 121,
        status: 'processing',
        methodType: 'sepa_debit',
        gateway: 'stripe',
        gatewayPaymentId,
      },
    });
    await admin.invoice.update({ where: { id: t.invoiceId }, data: { status: 'cancelled' } });
    const confirm = () =>
      app.get(PaymentsService).syncFromWebhook({
        tenantId: owner.tenantId,
        gatewayPaymentId,
        newStatus: 'succeeded',
        paidAt: new Date(),
      });
    await Promise.all([confirm(), confirm()]);
    expect((await t.payments()).map((p) => p.status)).toEqual(['succeeded']);
    const notices = await t.notices();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.title).toContain('factura anulada');
  });

  it('cobrada en dos pagos, se devuelve cada uno por su lado', async () => {
    const t = await setup();
    cardWorks();
    await t.charge({ amount: 100 }).expect(200);
    await t.later();
    await t.charge().expect(200);
    const refund = jest
      .spyOn(gateway, 'refund')
      .mockResolvedValue({ gatewayRefundId: 're_part', status: 'succeeded' });
    const back = (amount: number) =>
      http().post(`/invoices/${t.invoiceId}/refund`).set(auth()).send({ amount, reason: 'Baja' });
    const all = await back(121).expect(400);
    expect(all.body.message).toContain('varios pagos');
    expect(refund).not.toHaveBeenCalled();
    await back(100).expect(200);
    await back(21).expect(200);
    expect(refund.mock.calls.map(([a]) => a.amountCents)).toEqual([10_000, 2_100]);
    expect((await t.payments()).map((p) => p.status)).toEqual(['refunded', 'refunded']);
    expect((await t.invoice()).status).toBe('refunded');
  });

  it('una devolución sin confirmar se repite en su mismo pago antes de devolver el otro', async () => {
    const t = await setup();
    cardWorks();
    await t.charge({ amount: 100 }).expect(200);
    await t.later();
    await t.charge().expect(200);
    const [first, second] = await admin.payment.findMany({
      where: { invoiceId: t.invoiceId },
      orderBy: { createdAt: 'asc' },
    });
    const refund = jest
      .spyOn(gateway, 'refund')
      .mockResolvedValueOnce({ gatewayRefundId: '', status: 'unknown' })
      .mockResolvedValue({ gatewayRefundId: 're_part', status: 'succeeded' });
    const back = (amount: number) =>
      http().post(`/invoices/${t.invoiceId}/refund`).set(auth()).send({ amount, reason: 'Baja' });

    // Se pide devolver el de 100 € y la pasarela no contesta.
    expect((await back(100).expect(409)).body.code).toBe('refund_unconfirmed');
    // El otro pago (21 €) no se devuelve mientras tanto.
    expect((await back(21)).status).toBeGreaterThanOrEqual(400);
    expect(refund).toHaveBeenCalledTimes(1);

    await back(100).expect(200);
    await back(21).expect(200);
    expect(
      refund.mock.calls.map(([a]) => [a.gatewayPaymentId, a.idempotencyKey, !!a.checkExisting]),
    ).toEqual([
      [first!.gatewayPaymentId, `refund-${first!.id}-10000`, false],
      [first!.gatewayPaymentId, `refund-${first!.id}-10000`, true],
      [second!.gatewayPaymentId, `refund-${second!.id}-2100`, false],
    ]);
    const after = await admin.payment.findMany({ where: { invoiceId: t.invoiceId } });
    expect(after.map((p) => [p.status, p.refundUnconfirmedAt])).toEqual([
      ['refunded', null],
      ['refunded', null],
    ]);
    expect((await t.invoice()).status).toBe('refunded');
  });
});
