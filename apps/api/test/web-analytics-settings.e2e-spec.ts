import request from 'supertest';

import { browserPurchase } from '../src/common/ga4-purchase';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/** Configuración → Integraciones → Analítica y publicidad. */
describe('Analítica y publicidad de la web (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  const http = () => request(app.getHttpServer());

  async function owner(suffix: string) {
    const user = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${user.accessToken}` };
    await createFacilityWithUnits(app, user.accessToken, { unitsCount: 1 });
    const save = (body: Record<string, unknown>) =>
      http().patch('/settings/tenant/web-analytics').set(auth).send(body);
    const brand = async () =>
      (await http().get(`/public/landing/brand/${user.slug}`).expect(200)).body;
    return { user, auth, save, brand };
  }

  it('GTM solo llega a la web con dominio propio activo, y cada negocio ve lo suyo', async () => {
    const a = await owner('gtma');
    const b = await owner('gtmb');
    const initial = await http().get('/settings/tenant/web-analytics').set(a.auth).expect(200);
    expect(initial.body).toEqual({
      enabled: true,
      googleAnalyticsId: null,
      gtmContainerId: null,
      ga4ViaGtm: false,
      googleAdsId: null,
      ecommerce: true,
      attribution: true,
      customDomain: null,
      directAdsConversions: false,
    });

    const saved = await a
      .save({
        googleAnalyticsId: 'g-gtma1234',
        gtmContainerId: 'gtm-aaaa111',
        googleAdsId: 'AW-123456789',
        ga4ViaGtm: true,
      })
      .expect(200);
    expect(saved.body).toMatchObject({
      googleAnalyticsId: 'G-GTMA1234',
      gtmContainerId: 'GTM-AAAA111',
      ga4ViaGtm: true,
    });

    // Sin dominio propio, GA4 sigue directo: nunca se queda sin medir.
    expect(await a.brand()).toMatchObject({
      googleAnalyticsId: 'G-GTMA1234',
      webAnalytics: { gtmContainerId: null, ga4ViaGtm: false, googleAdsId: null },
    });

    await admin.tenant.update({
      where: { slug: a.user.slug },
      data: { customDomain: `${a.user.slug}.example`, customDomainVerifiedAt: new Date() },
    });
    expect((await a.brand()).webAnalytics).toEqual({
      gtmContainerId: 'GTM-AAAA111',
      ga4ViaGtm: true,
      googleAdsId: 'AW-123456789',
      ecommerce: true,
      attribution: true,
    });
    expect(await b.brand()).toMatchObject({
      googleAnalyticsId: null,
      webAnalytics: { gtmContainerId: null, googleAdsId: null },
    });
    const cookies = await http().get(`/public/landing/${a.user.slug}/legal/cookies`).expect(200);
    expect(cookies.body.markdown).toContain('Google Tag Manager');

    // Quitar el contenedor devuelve GA4 a la web.
    const removed = await a.save({ gtmContainerId: '' }).expect(200);
    expect(removed.body).toMatchObject({ gtmContainerId: null, ga4ViaGtm: false });
  });

  it('valida los identificadores y pide los dos para ir por GTM', async () => {
    const a = await owner('gtmval');
    await a.save({ gtmContainerId: 'G-1234567' }).expect(400);
    await a.save({ gtmContainerId: "GTM-A');alert(1)//" }).expect(400);
    await a.save({ googleAdsId: '123456789' }).expect(400);
    const res = await a.save({ gtmContainerId: 'GTM-AAAA111', ga4ViaGtm: true }).expect(400);
    expect(res.body.code).toBe('gtm_and_ga4_required');
    await http().get('/settings/tenant/web-analytics').expect(401);
  });

  it('apagada, no sale ningún identificador y el servidor deja de mandar compras', async () => {
    const a = await owner('gtmoff');
    await setTenantFeatureOverride(a.user.slug, 'web_premium', true);
    await http()
      .patch('/settings/tenant/branding')
      .set(a.auth)
      .send({ googleAnalyticsId: 'G-OFF12345', ga4ApiSecret: 'Abc123_secret-XYZ' })
      .expect(200);
    expect(await a.brand()).toMatchObject({
      googleAnalyticsId: 'G-OFF12345',
      serverConversion: true,
    });

    await a.save({ ecommerce: false }).expect(200);
    expect(await a.brand()).toMatchObject({ serverConversion: false });

    await a.save({ ecommerce: true, enabled: false, attribution: false }).expect(200);
    expect(await a.brand()).toMatchObject({
      googleAnalyticsId: null,
      serverConversion: false,
      webAnalytics: { gtmContainerId: null, attribution: false },
    });
    const booking = await http()
      .get(`/public/move-in/book/${a.user.slug}/availability`)
      .expect(200);
    expect(booking.body.googleAnalyticsId).toBeNull();
    const tenant = await admin.tenant.findUniqueOrThrow({ where: { slug: a.user.slug } });
    // El ID se conserva para cuando se vuelva a encender.
    expect(tenant.googleAnalyticsId).toBe('G-OFF12345');
    await expect(
      browserPurchase(admin, 'x'.repeat(32), { tenantId: tenant.id, invoiceId: tenant.id }),
    ).resolves.toBeNull();
    const audit = await admin.auditLog.count({
      where: { tenantId: tenant.id, action: 'tenant.web_analytics_changed' },
    });
    expect(audit).toBe(2);
  });
});
