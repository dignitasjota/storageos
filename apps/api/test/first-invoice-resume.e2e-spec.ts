import request from 'supertest';

import { FirstInvoiceService } from '../src/modules/billing/first-invoice.service';
import { InvoicesService } from '../src/modules/billing/invoices.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { SignaturesService } from '../src/modules/move-in/signatures.service';
import {
  encodeMerchantParameters,
  signRequest,
} from '../src/modules/payments/redsys/redsys-signature';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { generalTermsHash } from './helpers/general-terms';
import { madridToday } from './helpers/madrid-date';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const TEST_KEY = 'sq7HjrUOBfKmC576ILgskD5srU870gJ7';

/**
 * La primera factura lleva detrás el cupón y la fianza: o queda todo preparado
 * o nada, y si la emisión falla basta con repetirla. Un cobro se comprueba antes
 * de emitir, y el que ya ha entrado no se pierde aunque no se pueda emitir.
 */
describe('Primera factura reanudable y cobro antes de emitir (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  async function setup(suffix: string) {
    const o = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${o.accessToken}` };
    const seriesId = await ensureDefaultSeries(app, o.accessToken);
    return { ...o, auth, seriesId };
  }

  /** Contrato del panel, en borrador. */
  async function contract(t: Awaited<ReturnType<typeof setup>>, extra: Record<string, unknown>) {
    const customerId = await createCustomer(app, t.accessToken);
    const { unitIds } = await createFacilityWithUnits(app, t.accessToken, {
      unitsCount: 1,
      pricePerUnit: 50,
    });
    const res = await http()
      .post('/contracts')
      .set(t.auth)
      .send({
        customerId,
        unitId: unitIds[0],
        startDate: madridToday(),
        priceMonthly: 50,
        ...extra,
      })
      .expect(201);
    return { contractId: res.body.id as string, customerId };
  }

  /** Reserva online firmada: su primera factura espera al cobro. */
  async function booking(suffix: string, deposit = 0) {
    const t = await setup(suffix);
    const { unitTypeId } = await createFacilityWithUnits(app, t.accessToken, { unitsCount: 1 });
    if (deposit) {
      await http()
        .patch(`/unit-types/${unitTypeId}`)
        .set(t.auth)
        .send({ defaultDepositAmount: deposit })
        .expect(200);
    }
    const avail = await http().get(`/public/move-in/book/${t.slug}/availability`);
    const facility = avail.body.facilities[0];
    const res = await http()
      .post(`/public/move-in/book/${t.slug}`)
      .send({
        facilityId: facility.id,
        unitTypeId: facility.unitTypes[0].id,
        startDate: madridToday(),
        customer: {
          phone: '600000000',
          documentNumber: '12345678Z',
          firstName: 'Lucía',
          lastName: 'Pardo',
          email: `fir-${suffix}-${Date.now()}@e2e.local`,
        },
      })
      .expect(201);
    const token = res.body.signingToken as string;
    const signed = await http()
      .post(`/public/move-in/sign/${token}`)
      .send({
        immediateStart: true,
        signerName: 'Lucía Pardo',
        method: 'typed',
        typedSignature: 'Lucía Pardo',
        accept: true,
        generalTermsHash: await generalTermsHash(app, token),
      })
      .expect(201);
    const contractId = res.body.contractId as string;
    const draft = await admin.invoice.findFirstOrThrow({ where: { contractId, kind: 'invoice' } });
    expect(draft).toMatchObject({ status: 'draft', issueOnPayment: true });
    return {
      ...t,
      contractId,
      draft,
      total: Number(draft.total),
      portal: { Authorization: `Bearer ${signed.body.portalToken as string}` },
    };
  }

  const setSeries = (id: string, isActive: boolean) =>
    admin.invoiceSeries.update({ where: { id }, data: { isActive } });

  const register = (
    t: { tenantId: string },
    invoiceId: string,
    amount: number,
    methodType: 'bank_transfer' | 'card' = 'bank_transfer',
  ) =>
    app.get(InvoicesService).registerManualPayment({
      tenantId: t.tenantId,
      userId: null,
      invoiceId,
      input: { amount, methodType, overridePaymentInFlight: true, allowInSepaRemittance: true },
      meta: {},
    });

  it('si no se puede emitir al firmar, la fianza y el cupón ya están; al emitirla, todo listo', async () => {
    const t = await setup('firpanel');
    await http()
      .post('/coupons')
      .set(t.auth)
      .send({
        code: 'TRESXDOS',
        name: 'Tres por dos',
        discountType: 'free_months',
        discountValue: 1,
        minMonths: 3,
      })
      .expect(201);
    const { contractId } = await contract(t, {
      depositAmount: 80,
      firstPaymentMonths: 3,
      couponCode: 'TRESXDOS',
    });

    const previous = process.env.E2E_SKIP_READINESS;
    process.env.E2E_SKIP_READINESS = 'false';
    try {
      await http().post(`/contracts/${contractId}/sign`).set(t.auth).expect(200);
    } finally {
      process.env.E2E_SKIP_READINESS = previous;
    }
    const draft = await admin.invoice.findFirstOrThrow({ where: { contractId, kind: 'invoice' } });
    expect(draft.status).toBe('draft');
    const receipt = await admin.invoice.findFirstOrThrow({
      where: { contractId, kind: 'deposit_receipt' },
    });
    expect(receipt).toMatchObject({ status: 'draft', bundledWithInvoiceId: draft.id });
    const use = await admin.couponRedemption.findFirstOrThrow({ where: { contractId } });
    expect(use.invoiceId).toBe(draft.id);
    const saved = await admin.contract.findUniqueOrThrow({ where: { id: contractId } });
    expect(saved.billingStartsOn).not.toBeNull();
    expect(
      await admin.notification.count({
        where: { tenantId: t.tenantId, type: 'invoice.first_invoice_failed' },
      }),
    ).toBe(1);

    const ok = await http().post(`/invoices/${draft.id}/issue`).set(t.auth).send({}).expect(200);
    expect(ok.body.invoiceNumber).toMatch(/\/00001$/);
    const after = await admin.invoice.findMany({ where: { contractId, kind: 'deposit_receipt' } });
    expect(after).toHaveLength(1);
    expect(after[0]!.status).toBe('issued');
    expect(after[0]!.dueDate?.toISOString().slice(0, 10)).toBe(ok.body.dueDate);
  });

  it('pedida varias veces a la vez, crea una sola factura y una sola fianza', async () => {
    const t = await setup('firtwice');
    const { contractId, customerId } = await contract(t, { depositAmount: 30 });
    const service = app.get(FirstInvoiceService);
    await Promise.all(
      [1, 2, 3].map(() => service.issueIfMissing(t.tenantId, contractId, customerId)),
    );
    const docs = await admin.invoice.findMany({ where: { contractId } });
    expect(docs.map((d) => d.kind).sort()).toEqual(['deposit_receipt', 'invoice']);
    expect(docs.every((d) => d.status === 'issued')).toBe(true);
    expect(
      await admin.notification.count({
        where: { tenantId: t.tenantId, type: 'invoice.first_invoice_failed' },
      }),
    ).toBe(0);
  });

  it('pago por Redsys sin poder emitir: el dinero queda en el borrador, se avisa y la reserva no caduca', async () => {
    const b = await booking('firredsys', 40);
    await http()
      .put('/settings/redsys')
      .set(b.auth)
      .send({
        merchantCode: '999008881',
        terminal: '1',
        secretKey: TEST_KEY,
        environment: 'test',
        enabled: true,
      })
      .expect(200);
    const redirect = () =>
      http().post(`/portal/me/invoices/${b.draft.id}/redsys-redirect`).set(b.portal).send({});
    const sent = await redirect().expect(200);
    const params = JSON.parse(
      Buffer.from(sent.body.merchantParameters, 'base64').toString('utf8'),
    ) as Record<string, string>;
    const order = params.DS_MERCHANT_ORDER!;
    await setSeries(b.seriesId, false);
    // Antes de cobrar ya se sabe que no se podría emitir: no se manda a pagar.
    expect((await redirect().expect(409)).body.code).toBe('invoice_series_inactive');

    const notice = encodeMerchantParameters({
      Ds_Order: order,
      Ds_Response: '0000',
      Ds_Amount: params.DS_MERCHANT_AMOUNT!,
    });
    const notify = () =>
      http()
        .post('/webhooks/redsys')
        .send({
          Ds_SignatureVersion: 'HMAC_SHA256_V1',
          Ds_MerchantParameters: notice,
          Ds_Signature: signRequest(notice, order, TEST_KEY),
        })
        .expect(200);
    await notify();
    await notify();

    const held = await admin.invoice.findUniqueOrThrow({ where: { id: b.draft.id } });
    expect(held).toMatchObject({ status: 'draft', sequenceNumber: 0 });
    expect(Number(held.amountPaid)).toBe(b.total);
    const notices = await admin.notification.findMany({
      where: { tenantId: b.tenantId, type: 'invoice.issue_after_payment_failed' },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain('La serie está desactivada');

    // Pagada: ni caduca ni se puede tirar el borrador.
    await admin.contract.update({
      where: { id: b.contractId },
      data: { firstPaymentDeadline: new Date(Date.now() - 60_000) },
    });
    await app.get(SignaturesService).expireUnpaidBookings();
    expect((await admin.contract.findUniqueOrThrow({ where: { id: b.contractId } })).status).toBe(
      'active',
    );
    const cancel = await http()
      .post(`/invoices/${b.draft.id}/cancel`)
      .set(b.auth)
      .send({ reason: 'x' })
      .expect(400);
    expect(cancel.body.code).toBe('invoice_has_payments');

    await setSeries(b.seriesId, true);
    const ok = await http().post(`/invoices/${b.draft.id}/issue`).set(b.auth).send({}).expect(200);
    expect(ok.body.status).toBe('paid');
    expect(ok.body.invoiceNumber).toMatch(/\/00001$/);
    expect(await admin.payment.count({ where: { invoiceId: b.draft.id } })).toBe(1);
    const receipt = await admin.invoice.findFirstOrThrow({
      where: { contractId: b.contractId, kind: 'deposit_receipt' },
    });
    expect(receipt.status).toBe('paid');
  });

  it('en el panel, un cobro que no se admite no deja la factura emitida', async () => {
    const b = await booking('firstrict');
    await admin.contract.update({ where: { id: b.contractId }, data: { irpfRetentionPct: 19 } });
    const pay = (body: Record<string, unknown>) =>
      http().post(`/invoices/${b.draft.id}/mark-paid`).set(b.auth).send(body);
    const untouched = async () => {
      expect(await admin.invoice.findUniqueOrThrow({ where: { id: b.draft.id } })).toMatchObject({
        status: 'draft',
        sequenceNumber: 0,
      });
      expect(await admin.payment.count({ where: { invoiceId: b.draft.id } })).toBe(0);
    };
    // El total sin descontar la retención que se aplica al emitir.
    const over = await pay({ amount: b.total, methodType: 'bank_transfer' }).expect(400);
    expect(over.body.code).toBe('overpayment');
    await untouched();
    const partial = await pay({ amount: 1, methodType: 'bank_transfer' }).expect(400);
    expect(partial.body.code).toBe('partial_only_cash');
    await untouched();
    const withheld = Math.round(Number(b.draft.subtotal) * 19) / 100;
    const due = Math.round((b.total - withheld) * 100) / 100;
    await setSeries(b.seriesId, false);
    const inactive = await pay({ amount: due, methodType: 'bank_transfer' }).expect(409);
    expect(inactive.body.code).toBe('invoice_series_inactive');
    await untouched();

    await setSeries(b.seriesId, true);
    const ok = await pay({ amount: due, methodType: 'bank_transfer' }).expect(200);
    expect(ok.body.status).toBe('paid');
    expect(ok.body.invoiceNumber).toMatch(/\/00001$/);
  });

  it('dinero ya cobrado por el total: el saldo a favor no lo rechaza y queda para la siguiente', async () => {
    const b = await booking('fircredit');
    await admin.contract.update({ where: { id: b.contractId }, data: { creditBalance: 5 } });
    const { invoice } = await register(b, b.draft.id, b.total, 'card');
    expect(invoice).toMatchObject({ status: 'paid', amountPaid: b.total });
    const c = await admin.contract.findUniqueOrThrow({ where: { id: b.contractId } });
    expect(Number(c.creditBalance)).toBe(5);
  });

  it('el cobro con la retención ya descontada, sin poder emitir, queda pagado al emitirla', async () => {
    const b = await booking('firirpf');
    await admin.contract.update({ where: { id: b.contractId }, data: { irpfRetentionPct: 19 } });
    const withheld = Math.round(Number(b.draft.subtotal) * 19) / 100;
    const due = Math.round((b.total - withheld) * 100) / 100;
    await setSeries(b.seriesId, false);
    const held = await register(b, b.draft.id, due);
    expect(held.invoice).toMatchObject({ status: 'draft', amountPaid: due });
    await setSeries(b.seriesId, true);
    const ok = await http().post(`/invoices/${b.draft.id}/issue`).set(b.auth).send({}).expect(200);
    expect(ok.body).toMatchObject({ status: 'paid', withholdingAmount: withheld });
  });

  it('dos cobros a la vez del mismo borrador: una emisión, un número y un pago', async () => {
    const b = await booking('firrace');
    const results = await Promise.allSettled([
      register(b, b.draft.id, b.total),
      register(b, b.draft.id, b.total),
      http().post(`/invoices/${b.draft.id}/issue`).set(b.auth).send({}),
    ]);
    expect(results.slice(0, 2).filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const inv = await admin.invoice.findUniqueOrThrow({ where: { id: b.draft.id } });
    expect(inv).toMatchObject({ status: 'paid', sequenceNumber: 1 });
    expect(Number(inv.amountPaid)).toBe(b.total);
    expect(await admin.payment.count({ where: { invoiceId: b.draft.id } })).toBe(1);
    const series = await admin.invoiceSeries.findUniqueOrThrow({ where: { id: b.seriesId } });
    expect(series.nextNumber).toBe(2);
  });
});
