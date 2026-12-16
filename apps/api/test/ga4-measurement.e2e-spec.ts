import { ConfigService } from '@nestjs/config';
import request from 'supertest';

import { CryptoService } from '../src/common/crypto/crypto.service';
import { browserPurchase } from '../src/common/ga4-purchase';
import { PLATFORM_GA4_MP_AAD } from '../src/common/ga4-server-conversion';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { Ga4MeasurementService } from '../src/modules/ga4-measurement/ga4-measurement.service';
import { GA4_MP_CLIENT, StubGa4MpClient } from '../src/modules/ga4-measurement/ga4-mp.client';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { generalTermsHash } from './helpers/general-terms';
import { madridToday } from './helpers/madrid-date';
import { extractToken, waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import {
  cleanupTestTenants,
  setTenantFeatureOverride,
  uniqueTestIds,
} from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Conversiones medidas en el servidor (GA4 Measurement Protocol): el primer
 * pago de una reserva hecha desde la web del negocio y el alta en
 * trasteros.pro. En los tests el cliente es el simulado (no sale a la red).
 */
describe('GA4 Measurement Protocol (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let client: StubGa4MpClient;
  let measurement: Ga4MeasurementService;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    client = app.get<StubGa4MpClient>(GA4_MP_CLIENT);
    measurement = app.get(Ga4MeasurementService);
  });

  afterAll(async () => {
    await admin.platformWebsite.deleteMany();
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  const http = () => request(app.getHttpServer());

  async function waitForEvent(where: { dedupeKey: string; eventName: string }) {
    for (let i = 0; i < 50; i++) {
      const row = await admin.ga4MeasurementEvent.findFirst({ where });
      if (row && row.status !== 'sending' && (row.status !== 'pending' || row.attempts > 0)) {
        return row;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return admin.ga4MeasurementEvent.findFirst({ where });
  }

  async function tenantWithGa4(suffix: string, opts: { secret?: boolean } = {}) {
    const owner = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 2 });
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);
    const res = await http()
      .patch('/settings/tenant/branding')
      .set(auth)
      .send({
        googleAnalyticsId: 'G-TEST123',
        ...(opts.secret === false ? {} : { ga4ApiSecret: 'Abc123_secret-XYZ' }),
      })
      .expect(200);
    return { owner, auth, branding: res.body };
  }

  async function bookAndSign(
    slug: string,
    ga4?: { clientId: string; sessionId?: string },
    extra: Record<string, unknown> = {},
  ) {
    const avail = await http().get(`/public/move-in/book/${slug}/availability`).expect(200);
    const facility = avail.body.facilities[0];
    const booking = await http()
      .post(`/public/move-in/book/${slug}`)
      .send({
        facilityId: facility.id,
        unitTypeId: facility.unitTypes[0].id,
        startDate: madridToday(),
        customer: {
          phone: '600000000',
          documentNumber: '12345678Z',
          firstName: 'Lucía',
          lastName: 'Pardo',
          email: `ga4-${slug}-${Date.now()}@e2e.local`,
        },
        ...(ga4 ? { ga4 } : {}),
        ...extra,
      })
      .expect(201);
    const token = booking.body.signingToken as string;
    await http()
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
    return booking.body.contractId as string;
  }

  async function payFirstInvoice(auth: Record<string, string>, contractId: string) {
    const draft = await admin.invoice.findFirstOrThrow({
      where: { contractId, kind: 'invoice' },
      orderBy: { createdAt: 'asc' },
    });
    await http()
      .post(`/invoices/${draft.id}/mark-paid`)
      .set(auth)
      .send({ amount: Number(draft.total), methodType: 'bank_transfer' })
      .expect(200);
    return draft.id;
  }

  it('la clave se guarda cifrada, no se devuelve y la web deja de mandar el pago', async () => {
    const { owner, auth, branding } = await tenantWithGa4('ga4key');
    expect(branding).toMatchObject({
      googleAnalyticsId: 'G-TEST123',
      ga4ApiSecretConfigured: true,
      ga4ServerConversion: true,
    });
    expect(JSON.stringify(branding)).not.toContain('Abc123_secret-XYZ');
    const row = await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
    expect(row.ga4ApiSecretEncrypted).toBeTruthy();
    expect(row.ga4ApiSecretEncrypted).not.toContain('Abc123');

    // La vuelta del pago y la firma lo saben (no mandan `purchase`).
    const brand = await http().get(`/public/landing/brand/${owner.slug}`).expect(200);
    expect(brand.body.serverConversion).toBe(true);

    // Sin Web Premium: no se puede poner y deja de estar activo.
    await setTenantFeatureOverride(owner.slug, 'web_premium', false);
    await http()
      .patch('/settings/tenant/branding')
      .set(auth)
      .send({ ga4ApiSecret: 'Otra123_clave' })
      .expect(403);
    const off = await http().get('/settings/tenant/branding').set(auth).expect(200);
    expect(off.body).toMatchObject({ ga4ApiSecretConfigured: true, ga4ServerConversion: false });
    // Quitarla siempre se puede.
    const removed = await http()
      .patch('/settings/tenant/branding')
      .set(auth)
      .send({ ga4ApiSecret: '' })
      .expect(200);
    expect(removed.body.ga4ApiSecretConfigured).toBe(false);
  });

  it('el primer pago de una reserva desde la web se manda una vez, sin datos personales', async () => {
    const { owner, auth } = await tenantWithGa4('ga4pay');
    const contractId = await bookAndSign(owner.slug, {
      clientId: '111222333.1700000000',
      sessionId: '1700000123',
    });
    const contract = await admin.contract.findUniqueOrThrow({ where: { id: contractId } });
    expect(contract.ga4ClientId).toBe('111222333.1700000000');
    expect(contract.ga4SessionId).toBe('1700000123');

    const before = client.sent.length;
    const invoiceId = await payFirstInvoice(auth, contractId);
    const row = await waitForEvent({ dedupeKey: contractId, eventName: 'purchase' });
    expect(row).toMatchObject({ status: 'sent', destination: 'tenant', attempts: 1 });

    const sent = client.sent.slice(before).filter((s) => s.measurementId === 'G-TEST123');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toEqual({
      client_id: '111222333.1700000000',
      events: [
        {
          name: 'purchase',
          params: expect.objectContaining({
            transaction_id: expect.stringMatching(/^[0-9a-f]{32}$/),
            payment_method: 'bank_transfer',
            payment_provider: 'manual',
            session_id: '1700000123',
            engagement_time_msec: 1,
          }),
        },
      ],
    });
    const params = sent[0]!.body.events[0]!.params;
    // Importe sin IVA ni fianza, y los artículos lo suman.
    const invoice = await admin.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: { items: true },
    });
    const net = invoice.items.reduce((n, i) => n + Number(i.total) - Number(i.taxAmount), 0);
    expect(params.value).toBeCloseTo(net, 2);
    expect(params).toMatchObject({ currency: 'EUR' });
    const items = params.items as { price: number; quantity: number; item_category: string }[];
    expect(items.reduce((n, i) => n + i.price * i.quantity, 0)).toBeCloseTo(net, 2);
    expect(items[0]!.item_category).toBe('Trasteros');
    // El id interno del contrato no sale a GA4: va su huella (estable).
    expect(JSON.stringify(sent[0]!.body)).not.toContain(contractId);
    expect(JSON.stringify(params)).not.toMatch(/Lucía|Pardo|@e2e|12345678Z/);

    // Otra confirmación del mismo pago no lo repite (la fila es la reserva).
    expect(await measurement.queuePurchase(owner.tenantId, invoiceId)).toBe(false);
    expect(
      await admin.ga4MeasurementEvent.count({
        where: { dedupeKey: contractId, eventName: 'purchase' },
      }),
    ).toBe(1);
  });

  it('paga 2 y disfruta 3: importe pagado, meses y cupón; la cuota siguiente no es otra venta', async () => {
    const { owner, auth } = await tenantWithGa4('ga4promo');
    await http()
      .post('/coupons')
      .set(auth)
      .send({
        code: 'APERTURA',
        name: 'Apertura',
        discountType: 'free_months',
        discountValue: 1,
        minMonths: 3,
      })
      .expect(201);
    const contractId = await bookAndSign(
      owner.slug,
      { clientId: '12.34' },
      { months: 3, couponCode: 'APERTURA' },
    );
    const contract = await admin.contract.findUniqueOrThrow({ where: { id: contractId } });
    const price = Number(contract.priceMonthly);
    const invoiceId = await payFirstInvoice(auth, contractId);
    const row = await waitForEvent({ dedupeKey: contractId, eventName: 'purchase' });
    expect(row!.params).toMatchObject({
      value: price * 2,
      coupon: 'APERTURA',
      rental_period_months: 3,
      prepaid_months: 2,
      free_months: 1,
      monthly_rental_price: price,
      items: [expect.objectContaining({ price, quantity: 2 })],
    });

    // La cuota siguiente del mismo contrato se cobra, pero no es una venta nueva.
    const first = await admin.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const next = await http()
      .post('/invoices')
      .set(auth)
      .send({
        customerId: first.customerId,
        contractId,
        items: [{ description: 'Alquiler', quantity: 1, unitPrice: 50, taxRate: 21 }],
      })
      .expect(201);
    await http().post(`/invoices/${next.body.id}/issue`).set(auth).expect(200);
    await http()
      .post(`/invoices/${next.body.id}/mark-paid`)
      .set(auth)
      .send({ amount: 60.5, methodType: 'bank_transfer' })
      .expect(200);
    expect(await measurement.queuePurchase(owner.tenantId, next.body.id)).toBe(false);

    // Dos devoluciones parciales: dos `refund` de la misma compra, sin IVA.
    for (const amount of [12.1, 24.2]) {
      await http()
        .post(`/invoices/${invoiceId}/refund`)
        .set(auth)
        .send({ amount, reason: 'prueba' })
        .expect(200);
      await new Promise((r) => setTimeout(r, 300));
    }
    const refunds = await admin.ga4MeasurementEvent.findMany({
      where: { tenantId: owner.tenantId, eventName: 'refund' },
      orderBy: { createdAt: 'asc' },
    });
    const tx = (row!.params as { transaction_id: string }).transaction_id;
    expect(refunds.map((r) => r.params)).toEqual([
      { transaction_id: tx, value: 10, currency: 'EUR' },
      { transaction_id: tx, value: 20, currency: 'EUR' },
    ]);
    // Devolver la otra factura no toca la compra.
    await http()
      .post(`/invoices/${next.body.id}/refund`)
      .set(auth)
      .send({ amount: 12.1, reason: 'prueba' })
      .expect(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(
      await admin.ga4MeasurementEvent.count({
        where: { tenantId: owner.tenantId, eventName: 'refund' },
      }),
    ).toBe(2);
  });

  it('sin clave, la compra la cuenta el navegador; con clave, solo el servidor', async () => {
    const key = app.get(ConfigService).get<string>('MASTER_ENCRYPTION_KEY')!;
    const noKey = await tenantWithGa4('ga4brow', { secret: false });
    const contractId = await bookAndSign(noKey.owner.slug, { clientId: '9.9' });
    const draft = await admin.invoice.findFirstOrThrow({ where: { contractId, kind: 'invoice' } });
    const args = { tenantId: noKey.owner.tenantId, invoiceId: draft.id };
    const found = await browserPurchase(admin, key, args);
    expect(found).toMatchObject({
      tenantSlug: noKey.owner.slug,
      purchase: { transaction_id: expect.stringMatching(/^[0-9a-f]{32}$/), currency: 'EUR' },
    });
    // Nunca la compra de otro negocio.
    const other = await tenantWithGa4('ga4other');
    expect(
      await browserPurchase(admin, key, { ...args, tenantId: other.owner.tenantId }),
    ).toBeNull();
    const withKey = await bookAndSign(other.owner.slug, { clientId: '8.8' });
    const draft2 = await admin.invoice.findFirstOrThrow({
      where: { contractId: withKey, kind: 'invoice' },
    });
    expect(
      await browserPurchase(admin, key, {
        tenantId: other.owner.tenantId,
        invoiceId: draft2.id,
      }),
    ).toBeNull();
  });

  it('sin consentimiento (sin identificador) o sin clave, nada', async () => {
    const withKey = await tenantWithGa4('ga4nocons');
    const noConsent = await bookAndSign(withKey.owner.slug);
    await payFirstInvoice(withKey.auth, noConsent);

    const noKey = await tenantWithGa4('ga4nokey', { secret: false });
    const brand = await http().get(`/public/landing/brand/${noKey.owner.slug}`).expect(200);
    expect(brand.body.serverConversion).toBe(false);
    const withoutKey = await bookAndSign(noKey.owner.slug, { clientId: '5.6' });
    await payFirstInvoice(noKey.auth, withoutKey);

    await new Promise((r) => setTimeout(r, 500));
    expect(
      await admin.ga4MeasurementEvent.count({
        where: { dedupeKey: { in: [noConsent, withoutKey] } },
      }),
    ).toBe(0);
  });

  it('si GA4 falla, se reintenta más tarde y no se manda dos veces', async () => {
    const { owner, auth } = await tenantWithGa4('ga4retry');
    const contractId = await bookAndSign(owner.slug, { clientId: '77.88' });
    client.failNext = 1;
    await payFirstInvoice(auth, contractId);
    const failed = await waitForEvent({ dedupeKey: contractId, eventName: 'purchase' });
    expect(failed).toMatchObject({ status: 'pending', attempts: 1 });
    expect(failed!.lastError).toContain('503');
    expect(failed!.lastError).not.toContain('Abc123');

    // Aún no toca: nada.
    expect(await measurement.retryDue()).toBe(0);
    // A los 6 minutos, sí.
    const later = new Date(Date.now() + 6 * 60_000);
    expect(await measurement.retryDue(later)).toBeGreaterThanOrEqual(1);
    const sent = await admin.ga4MeasurementEvent.findFirstOrThrow({
      where: { dedupeKey: contractId, eventName: 'purchase' },
    });
    expect(sent).toMatchObject({ status: 'sent', attempts: 2, lastError: null });
    // Y no vuelve a salir.
    expect(await measurement.retryDue(new Date(later.getTime() + 60 * 60_000))).toBe(0);
  });

  it('trasteros.pro: alta y verificación del correo desde el servidor', async () => {
    const crypto = app.get(CryptoService);
    await admin.platformWebsite.deleteMany();
    await admin.platformWebsite.create({
      data: {
        seo: {
          title: '',
          description: '',
          googleVerification: '',
          bingVerification: '',
          ga4MeasurementId: 'G-PLATFORM1',
          indexable: true,
          organizationName: '',
        },
        ga4ApiSecretEncrypted: crypto.encryptString('Plat_secret-123', PLATFORM_GA4_MP_AAD),
      },
    });
    const pub = await http().get('/platform-website').expect(200);
    expect(pub.body.seo).toMatchObject({ ga4ServerEvents: true, ga4ApiSecretConfigured: true });
    expect(JSON.stringify(pub.body)).not.toContain('Plat_secret');

    const ids = uniqueTestIds('ga4signup');
    const before = client.sent.length;
    const reg = await http()
      .post('/auth/register')
      .send({
        tenantName: 'Test ga4signup',
        tenantSlug: ids.slug,
        fullName: 'Ana Prueba',
        email: ids.email,
        password: 'Secret123',
        acceptTerms: true,
        planSlug: 'pro',
        ga4: { clientId: '999.1700000000', sessionId: '1700000000' },
      })
      .expect(201);
    const tenantId = reg.body.tenant.id as string;
    const signUp = await waitForEvent({ dedupeKey: tenantId, eventName: 'sign_up' });
    expect(signUp).toMatchObject({ status: 'sent', destination: 'platform' });

    const mail = await waitForEmail(ids.email, { subjectIncludes: 'Verifica' });
    await http()
      .post('/auth/verify-email')
      .send({ token: extractToken(mail.Text, '/verify-email') })
      .expect(200);
    const verified = await waitForEvent({ dedupeKey: tenantId, eventName: 'email_verified' });
    expect(verified).toMatchObject({ status: 'sent', destination: 'platform' });

    const sent = client.sent.slice(before).filter((s) => s.measurementId === 'G-PLATFORM1');
    expect(sent.map((s) => s.body.events[0]!.name).sort()).toEqual(['email_verified', 'sign_up']);
    for (const s of sent) {
      expect(s.body.client_id).toBe('999.1700000000');
      expect(JSON.stringify(s.body)).not.toMatch(/Ana|@|ga4signup/);
    }
    expect(sent.find((s) => s.body.events[0]!.name === 'sign_up')!.body.events[0]!.params).toEqual(
      expect.objectContaining({ method: 'email', plan: 'pro', session_id: '1700000000' }),
    );
  });

  it('la activación manual del correo desde el panel admin no cuenta como email_verified', async () => {
    const ids = uniqueTestIds('ga4manual');
    const reg = await http()
      .post('/auth/register')
      .send({
        tenantName: 'Test ga4manual',
        tenantSlug: ids.slug,
        fullName: 'Eva Prueba',
        email: ids.email,
        password: 'Secret123',
        acceptTerms: true,
        planSlug: 'pro',
        ga4: { clientId: '555.1700000000' },
      })
      .expect(201);
    const tenantId = reg.body.tenant.id as string;
    await waitForEvent({ dedupeKey: tenantId, eventName: 'sign_up' });
    await app.get(Ga4MeasurementService).onOwnerVerified({ tenantId, source: 'admin' });
    expect(
      await admin.ga4MeasurementEvent.count({
        where: { dedupeKey: tenantId, eventName: 'email_verified' },
      }),
    ).toBe(0);
  });

  it('la clave de trasteros.pro la pone el superadmin, cifrada y sin devolverla', async () => {
    await http()
      .put('/admin/platform/website/ga4-api-secret')
      .send({ secret: 'x123456789' })
      .expect(401);
    const sa = await seedSuperAdmin('ga4mp');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    expect(login.body.accessToken).toBeTruthy();
    const auth = { Authorization: `Bearer ${login.body.accessToken}` };
    await admin.platformWebsite.deleteMany();
    const res = await http()
      .put('/admin/platform/website/ga4-api-secret')
      .set(auth)
      .send({ secret: 'Nueva_clave-789' })
      .expect(200);
    // Sin ID de GA4 aún: guardada pero no activa.
    expect(res.body.seo).toMatchObject({ ga4ApiSecretConfigured: true, ga4ServerEvents: false });
    expect(JSON.stringify(res.body)).not.toContain('Nueva_clave');
    const row = await admin.platformWebsite.findFirstOrThrow();
    expect(
      app.get(CryptoService).decryptString(row.ga4ApiSecretEncrypted!, PLATFORM_GA4_MP_AAD),
    ).toBe('Nueva_clave-789');
    await http()
      .put('/admin/platform/website/ga4-api-secret')
      .set(auth)
      .send({ secret: 'con espacios' })
      .expect(400);
    const removed = await http()
      .put('/admin/platform/website/ga4-api-secret')
      .set(auth)
      .send({ secret: '' })
      .expect(200);
    expect(removed.body.seo.ga4ApiSecretConfigured).toBe(false);
  });
});
