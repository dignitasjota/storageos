import { BadRequestException } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import request from 'supertest';

import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { PlatformInvoicesRepairCron } from '../src/modules/billing-saas/platform-invoices.cron';
import { PlatformOwnTenantInvoicingService } from '../src/modules/billing-saas/platform-own-tenant-invoicing.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { fakePlatformPdfBrowser } from './helpers/fake-pdf-browser';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, enableVerifactu } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ISSUER = {
  legalName: 'TrasterOS SL',
  taxId: 'B12345674',
  address: 'Calle Mayor 1',
  city: 'Madrid',
  postalCode: '28001',
  country: 'ES',
  taxRate: 21,
  seriesPrefix: 'SAAS',
  pricesIncludeVat: true,
};

/** CIF válido distinto para cada tenant (el NIF no se repite entre empresas). */
let cifSeq = 3000000 + Math.floor(Math.random() * 900000);
function nextCif(): string {
  const digits = String((cifSeq += 1))
    .padStart(7, '0')
    .slice(-7);
  let sum = 0;
  for (let i = 0; i < 7; i += 1) {
    const d = Number(digits[i]);
    if (i % 2 === 0) {
      const x = d * 2;
      sum += Math.floor(x / 10) + (x % 10);
    } else sum += d;
  }
  return `B${digits}${(10 - (sum % 10)) % 10}`;
}

type Inv = {
  id: string;
  fullNumber: string;
  status: string;
  total: number;
  baseAmount: number;
  taxAmount: number;
  concept: string | null;
  hasPdf: boolean;
  invoiceType: string;
  correctionMethod: string | null;
  ownTenantInvoiceId: string | null;
  paymentId: string | null;
  rectifies: { id: string } | null;
  creditPending: { amount: number } | null;
};

/**
 * Revisión de «Facturas emitidas» (2026-12-03): PDF, céntimo del negocio
 * propio, cobros sin factura, abonos pendientes, sustituciones que no cuentan
 * dos veces, concepto legal, exportación y menores.
 */
describe('Facturas de suscripción: arreglos de la revisión (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let auth: { Authorization: string };
  const http = () => request(app.getHttpServer());
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());

  const pay = async (tenantId: string, amount: number, extra: Record<string, unknown> = {}) =>
    (
      await http()
        .post(`/admin/tenants/${tenantId}/saas-payments/manual`)
        .set(auth)
        .send({ provider: 'bank_transfer', amount, durationMonths: 1, ...extra })
        .expect(201)
    ).body as { id: string };
  const invoicesOf = async (tenantId: string): Promise<Inv[]> =>
    (await http().get(`/admin/tenants/${tenantId}/platform-invoices`).set(auth).expect(200))
      .body as Inv[];
  const cifs = new Map<string, string>();
  const billingDetails = (token: string, name: string) =>
    http()
      .post('/settings/saas-billing/billing-details')
      .set({ Authorization: `Bearer ${token}` })
      .send({
        legalName: name,
        taxId: cifs.get(token) ?? cifs.set(token, nextCif()).get(token)!,
        address: 'C/ Dos 2',
        city: 'Valencia',
        postalCode: '46001',
      })
      .expect(200);
  const invoiced = async (): Promise<number> =>
    (await http().get('/admin/finance?months=1').set(auth).expect(200)).body
      .invoicedTotal as number;

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    app = await createTestApp();
    // La tarea de reparación (minuto 25 de cada hora) factura los mismos cobros:
    // si coincide, el guardado de los datos la deja terminar y no la espera.
    app.get(SchedulerRegistry).getCronJob('platform-invoices.repair').stop();
    admin = app.get(PrismaAdminService);
    fakePlatformPdfBrowser(app);
    const sa = await seedSuperAdmin('pinvrev');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    auth = { Authorization: `Bearer ${login.body.accessToken}` };
    await http()
      .put('/admin/platform-billing/settings')
      .set(auth)
      .send({ ...ISSUER, enabled: true, ownTenantSlug: '' })
      .expect(200);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await admin.platformBillingSettings.updateMany({ data: { ownTenantId: null } });
    await admin.superAdminNotification.deleteMany({
      where: { type: { startsWith: 'platform_invoice.' } },
    });
    await app.close();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('numeración propia: PDF, concepto, sustitución que no cuenta dos veces y abonos', async () => {
    const t = await registerVerifiedUser(app, 'pinvnum');
    const before = await invoiced();

    // Concepto legal: la nota interna del pago no va a la factura.
    const p1 = await pay(t.tenantId, 49, { description: 'Recibo 23, lo trajo Paco en mano' });
    let [inv] = await invoicesOf(t.tenantId);
    expect(inv!.paymentId).toBe(p1.id);
    expect(inv!.concept).toMatch(/^Suscripción a TrasterOS/);
    expect(inv!.concept).not.toMatch(/Paco/);
    expect(Math.round((inv!.baseAmount + inv!.taxAmount) * 100)).toBe(4900);
    // El tenant no ve la nota interna en su historial de pagos.
    const mine = await http()
      .get('/settings/saas-billing/payments')
      .set({ Authorization: `Bearer ${t.accessToken}` })
      .expect(200);
    expect(mine.body[0].description).toBeNull();

    // El PDF se sube (antes nunca: cliente S3 sin protocolo ni puerto).
    expect(inv!.hasPdf).toBe(true);
    // Una factura sin PDF se regenera (tarea idempotente tras desplegar).
    await admin.platformInvoice.update({ where: { id: inv!.id }, data: { pdfUrl: null } });
    const repair = await http()
      .post('/admin/platform-invoices/generate-missing-pdfs')
      .set(auth)
      .expect(200);
    expect(repair.body.generated).toBeGreaterThanOrEqual(1);
    expect((await invoicesOf(t.tenantId))[0]!.hasPdf).toBe(true);

    // Sustitución con datos completos y después se anula el pago: el abono va a
    // la sustitutiva, la original sigue «Sustituida» y el neto es 0.
    await billingDetails(t.accessToken, 'Trasteros Num SL');
    const sub = await http()
      .post(`/admin/platform-invoices/${inv!.id}/rectify`)
      .set(auth)
      .send({ method: 'substitution', reason: 'Faltaban datos' })
      .expect(201);
    expect(await invoiced()).toBeCloseTo(before + 49, 2);
    await http()
      .post(`/admin/tenants/${t.tenantId}/saas-payments/${p1.id}/void`)
      .set(auth)
      .send({ reason: 'Registrado por error' })
      .expect(200);
    const all = await invoicesOf(t.tenantId);
    inv = all.find((i) => i.id === inv!.id);
    expect(inv!.status).toBe('rectified');
    const credit = all.find((i) => i.correctionMethod === 'differences');
    expect(credit).toMatchObject({ total: -49, rectifies: { id: sub.body.id } });
    expect(all.find((i) => i.id === sub.body.id)!.status).toBe('cancelled');
    expect(await invoiced()).toBeCloseTo(before, 2);
    // IVA del trimestre: lo mismo.
    const year = Number(today.slice(0, 4));
    const vat = await http().get(`/admin/finance/vat-quarterly?year=${year}`).set(auth).expect(200);
    expect(vat.body.totals.total).toBeCloseTo(0, 2);

    // CSV del servidor: estados traducidos, coma decimal y columnas netas.
    const csv = await http()
      .get(`/admin/platform-billing/export?year=${year}`)
      .set(auth)
      .expect(200);
    expect(csv.text).toContain('Sustituida');
    expect(csv.text).not.toMatch(/;rectified\b/);
    expect(csv.text).toContain('49,00');
    expect(csv.text).toContain('Total neto');
  });

  it('dos abonos totales a la vez: solo uno', async () => {
    const t = await registerVerifiedUser(app, 'pinvconc');
    await pay(t.tenantId, 121);
    const [inv] = await invoicesOf(t.tenantId);
    const send = () =>
      http()
        .post(`/admin/platform-invoices/${inv!.id}/rectify`)
        .set(auth)
        .send({ method: 'differences', reason: 'Baja' });
    const [a, b] = await Promise.all([send(), send()]);
    expect([a.status, b.status].sort()).toEqual([201, 400]);
    const credits = (await invoicesOf(t.tenantId)).filter(
      (i) => i.correctionMethod === 'differences',
    );
    expect(credits).toHaveLength(1);
  });

  it('menores: fecha mal escrita, reenviar y exportación de un cobro devuelto en parte', async () => {
    expect(
      (await http().get('/admin/platform-invoices?from=abc').set(auth).expect(400)).body.code,
    ).toBe('invalid_date');

    const t = await registerVerifiedUser(app, 'pinvmin');
    // Sin email de facturación: «Reenviar» lo dice (antes 204 sin enviar nada).
    await admin.tenant.update({ where: { id: t.tenantId }, data: { billingEmail: null } });
    const p = await pay(t.tenantId, 242);
    const [inv] = await invoicesOf(t.tenantId);
    expect(
      (await http().post(`/admin/platform-invoices/${inv!.id}/resend`).set(auth).expect(400)).body
        .code,
    ).toBe('no_billing_email');
    await admin.tenant.update({
      where: { id: t.tenantId },
      data: { billingEmail: 'facturas@pinvmin.local' },
    });
    const sent = await http()
      .post(`/admin/platform-invoices/${inv!.id}/resend`)
      .set(auth)
      .expect(200);
    expect(sent.body.sentTo).toBe('facturas@pinvmin.local');
    await http().post(`/admin/platform-invoices/${inv!.id}/resend`).set(auth).expect(429);

    // Devolución parcial: el cobro sigue en la exportación y la devolución sale en negativo.
    await app.get(BillingSaasService).syncSubscriptionRefund(p.id, 42);
    const exp = await http()
      .get(`/admin/platform-billing/accountant-export?from=${today}&to=${today}`)
      .set(auth)
      .expect(200);
    const rows = (exp.body.payments as { invoiceNumber: string | null; amount: number }[]).filter(
      (r) => r.invoiceNumber === inv!.fullNumber,
    );
    expect(rows.map((r) => r.amount).sort((x, y) => x - y)).toEqual([-42, 242]);
    // Y la factura recibió su abono de 42.
    const credit = (await invoicesOf(t.tenantId)).find((i) => i.correctionMethod === 'differences');
    expect(credit!.total).toBe(-42);
  });

  it('negocio propio: céntimo, cobro sin factura, abono pendiente, corregir datos y clientes', async () => {
    const own = await registerVerifiedUser(app, 'pinvown');
    await enableVerifactu(own.slug);
    await ensureDefaultSeries(app, own.accessToken);
    await admin.tenant.update({ where: { id: own.tenantId }, data: { taxId: 'B12345674' } });
    await http()
      .put('/admin/platform-billing/settings')
      .set(auth)
      .send({ ...ISSUER, enabled: true, ownTenantSlug: own.slug })
      .expect(200);
    const ownTenant = app.get(PlatformOwnTenantInvoicingService);

    // G1: 49 € y 24 € con IVA incluido → la factura real cuadra al céntimo.
    const client = await registerVerifiedUser(app, 'pinvcli');
    await billingDetails(client.accessToken, 'Trasteros Cliente SL');
    const p49 = await pay(client.tenantId, 49);
    const p24 = await pay(client.tenantId, 24);
    for (const [p, cents] of [
      [p49, 4900],
      [p24, 2400],
    ] as const) {
      const real = await admin.invoice.findFirstOrThrow({ where: { platformPaymentId: p.id } });
      expect(Math.round(Number(real.total) * 100)).toBe(cents);
      expect(Math.round(Number(real.amountPaid) * 100)).toBe(cents);
      expect(real.status).toBe('paid');
    }
    // Devolver el cobro de 24 € entero: su abono sale (antes «excede lo cobrado»).
    await app.get(BillingSaasService).syncSubscriptionRefund(p24.id, 24);
    const real24 = await admin.invoice.findFirstOrThrow({ where: { platformPaymentId: p24.id } });
    expect(Number(real24.amountRefunded)).toBe(24);
    const inv24 = (await invoicesOf(client.tenantId)).find((i) => i.paymentId === p24.id)!;
    expect(inv24.creditPending).toBeNull();

    // G2: la emisión falla (p. ej. NIF que la AEAT no acepta) → cobro sin
    // factura con motivo y aviso; al guardar el tenant sus datos se emite.
    const spy = jest.spyOn(ownTenant, 'issue').mockRejectedValueOnce(
      new BadRequestException({
        code: 'customer_tax_id_required',
        message: 'El cliente necesita un NIF válido',
      }),
    );
    const pFail = await pay(client.tenantId, 79);
    spy.mockRestore();
    const failed = await admin.tenantSubscriptionPayment.findUniqueOrThrow({
      where: { id: pFail.id },
    });
    expect(failed.invoicingError).toBe('El cliente necesita un NIF válido');
    expect(
      await admin.superAdminNotification.count({ where: { type: 'platform_invoice.not_issued' } }),
    ).toBeGreaterThanOrEqual(1);
    const review = await http().get('/admin/platform-invoices/review').set(auth).expect(200);
    expect(
      (review.body.uninvoiced as { paymentId: string; error: string | null }[]).find(
        (u) => u.paymentId === pFail.id,
      )?.error,
    ).toBe('El cliente necesita un NIF válido');
    await billingDetails(client.accessToken, 'Trasteros Cliente SL');
    expect((await invoicesOf(client.tenantId)).some((i) => i.paymentId === pFail.id)).toBe(true);
    expect(
      (await admin.tenantSubscriptionPayment.findUniqueOrThrow({ where: { id: pFail.id } }))
        .invoicingError,
    ).toBeNull();

    // M3: el abono falla → queda pendiente (no se pierde) y se reintenta.
    const refundSpy = jest
      .spyOn(ownTenant, 'refund')
      .mockRejectedValueOnce(new Error('La caja de hoy está cerrada'));
    await app.get(BillingSaasService).syncSubscriptionRefund(pFail.id, 79);
    refundSpy.mockRestore();
    let invFail = (await invoicesOf(client.tenantId)).find((i) => i.paymentId === pFail.id)!;
    expect(invFail.creditPending).toEqual({ amount: 79, error: 'La caja de hoy está cerrada' });
    await http().post(`/admin/platform-invoices/${invFail.id}/retry-credit`).set(auth).expect(200);
    invFail = (await invoicesOf(client.tenantId)).find((i) => i.paymentId === pFail.id)!;
    expect(invFail.creditPending).toBeNull();
    const realFail = await admin.invoice.findFirstOrThrow({
      where: { platformPaymentId: pFail.id },
    });
    expect(Number(realFail.amountRefunded)).toBe(79);

    // M5: «Corregir datos» de una factura ya cobrada del negocio propio.
    await admin.tenant.update({ where: { id: client.tenantId }, data: { billingAddress: null } });
    const pFix = await pay(client.tenantId, 121);
    const inv121 = (await invoicesOf(client.tenantId)).find((i) => i.paymentId === pFix.id)!;
    // Sin los datos completos → 400.
    expect(
      (
        await http()
          .post(`/admin/platform-invoices/${inv121.id}/substitute`)
          .set(auth)
          .send({ reason: 'Faltaba el domicilio' })
          .expect(400)
      ).body.code,
    ).toBe('tenant_billing_incomplete');
    await billingDetails(client.accessToken, 'Trasteros Cliente SL');
    const fixed = await http()
      .post(`/admin/platform-invoices/${inv121.id}/substitute`)
      .set(auth)
      .send({ reason: 'Faltaba el domicilio' })
      .expect(200);
    expect(fixed.body).toMatchObject({ correctionMethod: 'substitution', total: 121 });
    const origReal = await admin.invoice.findUniqueOrThrow({
      where: { id: inv121.ownTenantInvoiceId! },
    });
    expect(origReal.status).toBe('rectified');
    const subReal = await admin.invoice.findUniqueOrThrow({
      where: { id: fixed.body.ownTenantInvoiceId },
    });
    expect(subReal).toMatchObject({ status: 'paid', platformPaymentId: pFix.id });
    expect(Number(subReal.amountPaid)).toBe(121);
    expect((await invoicesOf(client.tenantId)).find((i) => i.id === inv121.id)!.status).toBe(
      'rectified',
    );
    // Devolver el cobro: el reembolso va a la sustitutiva (la que vale).
    await app.get(BillingSaasService).syncSubscriptionRefund(pFix.id, 121);
    const subAfter = await admin.invoice.findUniqueOrThrow({ where: { id: subReal.id } });
    expect(Number(subAfter.amountRefunded)).toBe(121);

    // M6: el tenant-cliente no sale entre los inquilinos del negocio propio.
    const customers = await http()
      .get('/customers')
      .set({ Authorization: `Bearer ${own.accessToken}` })
      .expect(200);
    const list = (Array.isArray(customers.body) ? customers.body : customers.body.items) as {
      companyName: string | null;
    }[];
    expect(list.some((c) => c.companyName === 'Trasteros Cliente SL')).toBe(false);

    // La tarea de reparación no hace nada si no queda nada pendiente.
    const run = await app.get(PlatformInvoicesRepairCron).run();
    expect(run.credits).toBe(0);
  });
});
