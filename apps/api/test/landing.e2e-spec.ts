import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

describe('Landing pública por tenant (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('devuelve tenant + facilities con disponibilidad y precio (sin auth)', async () => {
    const owner = await registerVerifiedUser(app, 'landing-ok');
    await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Centro',
      unitsCount: 3,
      pricePerUnit: 65,
    });

    const res = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.tenantSlug).toBe(owner.slug);
    expect(Array.isArray(res.body.facilities)).toBe(true);
    const fac = res.body.facilities.find((f: { name: string }) => f.name === 'Local Centro');
    expect(fac).toBeTruthy();
    expect(fac.unitTypes.length).toBeGreaterThanOrEqual(1);
    expect(fac.unitTypes[0].available).toBeGreaterThan(0);
    expect(fac.unitTypes[0].priceMonthly).toBe(65);
    // Área representativa para la calculadora de espacio (widthM 2 × depthM 3 = 6 m²).
    expect(fac.unitTypes[0].areaM2).toBe(6);
  });

  it('/precios: fianza de cada tamaño y condiciones de baja y fianza del negocio', async () => {
    const owner = await registerVerifiedUser(app, 'landing-prices');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const fac = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Precios',
      unitsCount: 1,
      pricePerUnit: 50,
    });

    // Sin fianza configurada: 0; condiciones por defecto del negocio.
    const before = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    const f0 = before.body.facilities.find((f: { id: string }) => f.id === fac.facilityId);
    expect(f0.unitTypes[0].depositAmount).toBe(0);
    expect(before.body.rentalConditions).toEqual({
      moveOutEndOfMonth: true,
      depositReturnDays: 15,
    });

    // Con fianza en el tamaño y otras condiciones del negocio.
    await request(app.getHttpServer())
      .patch(`/unit-types/${fac.unitTypeId}`)
      .set(auth)
      .send({ defaultDepositAmount: 80 })
      .expect(200);
    const admin = app.get(PrismaAdminService);
    await admin.tenant.update({
      where: { slug: owner.slug },
      data: { moveOutEndOfMonth: false, depositReturnDays: 30 },
    });
    const after = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    const f1 = after.body.facilities.find((f: { id: string }) => f.id === fac.facilityId);
    expect(f1.unitTypes[0].depositAmount).toBe(80);
    expect(after.body.rentalConditions).toEqual({
      moveOutEndOfMonth: false,
      depositReturnDays: 30,
    });
  });

  it('cada local solo lista sus tamaños, con el precio del más barato disponible y su IVA', async () => {
    const owner = await registerVerifiedUser(app, 'landing-sizes');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const a = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local A',
      unitsCount: 3,
      pricePerUnit: 60,
    });
    const b = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local B',
      unitsCount: 1,
      pricePerUnit: 700,
    });
    // Un trastero de A más barato que el precio del tamaño.
    await request(app.getHttpServer())
      .patch(`/units/${a.unitIds[2]}`)
      .set(auth)
      .send({ basePriceMonthly: 45 })
      .expect(200);
    // El tamaño de B es una vivienda (exenta de IVA).
    await setTenantFeatureOverride(owner.slug, 'housing', true);
    await request(app.getHttpServer())
      .patch(`/unit-types/${b.unitTypeId}`)
      .set(auth)
      .send({ propertyKind: 'housing' })
      .expect(200);

    const res = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    const facA = res.body.facilities.find((f: { id: string }) => f.id === a.facilityId);
    const facB = res.body.facilities.find((f: { id: string }) => f.id === b.facilityId);
    // A no anuncia el tamaño de B como «agotado».
    expect(facA.unitTypes.map((t: { id: string }) => t.id)).toEqual([a.unitTypeId]);
    expect(facA.unitTypes[0]).toMatchObject({ priceMonthly: 45, taxRate: 21, available: 3 });
    expect(facB.unitTypes[0]).toMatchObject({ id: b.unitTypeId, taxRate: 0 });

    // La reserva asigna ese trastero más barato y lo cobra a ese precio.
    const quote = await request(app.getHttpServer())
      .post(`/public/move-in/book/${owner.slug}/quote`)
      .send({ facilityId: a.facilityId, unitTypeId: a.unitTypeId, months: 1 });
    expect(quote.status).toBe(200);
    expect(quote.body.monthlyPrice).toBe(45);
    const avail = await request(app.getHttpServer()).get(
      `/public/move-in/book/${owner.slug}/availability`,
    );
    const availA = avail.body.facilities.find((f: { id: string }) => f.id === a.facilityId);
    expect(availA.unitTypes[0]).toMatchObject({ priceMonthly: 45, taxRate: 21 });

    // Sin trasteros libres sigue saliendo («Agotado»), con su m².
    for (const id of a.unitIds) {
      await request(app.getHttpServer())
        .post(`/units/${id}/change-status`)
        .set(auth)
        .send({ status: 'maintenance', reason: 'test' })
        .expect(200);
    }
    const soldOut = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    const soldA = soldOut.body.facilities.find((f: { id: string }) => f.id === a.facilityId);
    expect(soldA.unitTypes[0]).toMatchObject({ available: 0, areaM2: 6 });
  });

  it('promoción activa: se destaca en la landing y respeta ventana de fechas/usos', async () => {
    const owner = await registerVerifiedUser(app, 'landing-promo');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });

    // Sin promociones -> null.
    const before = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(before.body.activePromotion).toBeNull();

    // Una promoción sin marcar «Anunciar en la web» no sale (la aplica el equipo).
    const create = await request(app.getHttpServer()).post('/promotions').set(auth).send({
      code: 'VERANO20',
      name: 'Descuento de verano',
      discountType: 'percentage',
      discountValue: 20,
    });
    expect(create.status).toBe(201);
    const promotionId = create.body.id;
    const internal = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(internal.body.activePromotion).toBeNull();
    // Anunciada y sin fechas -> se destaca.
    await request(app.getHttpServer())
      .patch(`/promotions/${promotionId}`)
      .set(auth)
      .send({ announceOnWeb: true })
      .expect(200);
    const withPromo = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(withPromo.body.activePromotion).toEqual({
      code: 'VERANO20',
      name: 'Descuento de verano',
      discountType: 'percentage',
      discountValue: 20,
      kind: 'promotion',
      durationMonths: null,
    });

    // Inactiva -> ya no se muestra.
    await request(app.getHttpServer())
      .patch(`/promotions/${promotionId}`)
      .set(auth)
      .send({ isActive: false })
      .expect(200);
    const afterOff = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(afterOff.body.activePromotion).toBeNull();

    // Reactivada pero ya caducada (validUntil en el pasado) -> tampoco se muestra.
    await request(app.getHttpServer())
      .patch(`/promotions/${promotionId}`)
      .set(auth)
      .send({ isActive: true, validUntil: new Date(Date.now() - 60_000).toISOString() })
      .expect(200);
    const expired = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(expired.body.activePromotion).toBeNull();
  });

  it('el banner no anuncia recompensas de referidos ni ofertas de un trastero', async () => {
    const owner = await registerVerifiedUser(app, 'landing-promo-private');
    const fac = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const admin = app.get(PrismaAdminService);
    const tenant = await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
    const referrer = await createCustomer(app, owner.accessToken, { email: 'ref-a@e2e.local' });
    const referred = await createCustomer(app, owner.accessToken, { email: 'ref-b@e2e.local' });

    // Recompensa personal de un referido (código de un solo uso de otra persona).
    const reward = await admin.promotion.create({
      data: {
        tenantId: tenant.id,
        code: 'REF-PRIVADO',
        name: 'Recompensa por recomendar',
        discountType: 'percentage',
        discountValue: 10,
        maxUses: 1,
      },
    });
    await admin.referral.create({
      data: {
        tenantId: tenant.id,
        referrerCustomerId: referrer,
        referredCustomerId: referred,
        status: 'converted',
        rewardPromotionId: reward.id,
      },
    });
    // Oferta de un trastero concreto.
    await admin.promotion.create({
      data: {
        tenantId: tenant.id,
        code: 'OFERTA-T1',
        name: 'Oferta del trastero',
        discountType: 'free_months',
        discountValue: 1,
        maxUses: 1,
        appliesTo: { unitId: fac.unitIds[0] },
        announceOnWeb: true,
      },
    });
    const res = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(res.body.activePromotion).toBeNull();

    // Una promoción general sí se anuncia.
    await admin.promotion.create({
      data: {
        tenantId: tenant.id,
        code: 'PARATODOS',
        name: 'Para todos',
        discountType: 'percentage',
        discountValue: 5,
        announceOnWeb: true,
      },
    });
    const after = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(after.body.activePromotion?.code).toBe('PARATODOS');
  });

  it('horario de apertura: se expone en la landing pública, con la timezone del local', async () => {
    const owner = await registerVerifiedUser(app, 'landing-hours');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const created = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Horario',
      unitsCount: 1,
    });
    await request(app.getHttpServer())
      .patch(`/facilities/${created.facilityId}`)
      .set(auth)
      .send({
        timezone: 'Europe/Madrid',
        openingHours: { mon: { open: '09:00', close: '20:00' }, sun: null },
      })
      .expect(200);

    const res = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(res.status).toBe(200);
    const fac = res.body.facilities.find((f: { name: string }) => f.name === 'Local Horario');
    expect(fac.timezone).toBe('Europe/Madrid');
    expect(fac.openingHours.mon).toEqual({ open: '09:00', close: '20:00' });
    expect(fac.openingHours.sun).toBeNull();

    // También en la página por local.
    const facPage = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/local-horario`,
    );
    expect(facPage.body.facility.timezone).toBe('Europe/Madrid');
    expect(facPage.body.facility.openingHours.mon).toEqual({ open: '09:00', close: '20:00' });
  });

  it('mapa + vídeo: coordenadas y videoUrl se exponen en la landing pública', async () => {
    const owner = await registerVerifiedUser(app, 'landing-map-video');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const created = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Mapa',
      unitsCount: 1,
    });

    // Sin coordenadas ni vídeo -> null.
    const before = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    const facBefore = before.body.facilities.find((f: { name: string }) => f.name === 'Local Mapa');
    expect(facBefore.latitude).toBeNull();
    expect(facBefore.longitude).toBeNull();
    expect(facBefore.videoUrl).toBeNull();

    await request(app.getHttpServer())
      .patch(`/facilities/${created.facilityId}`)
      .set(auth)
      .send({
        latitude: 40.4168,
        longitude: -3.7038,
        videoUrl: 'https://vimeo.com/76979871',
      })
      .expect(200);

    const after = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    const facAfter = after.body.facilities.find((f: { name: string }) => f.name === 'Local Mapa');
    expect(facAfter.latitude).toBe(40.4168);
    expect(facAfter.longitude).toBe(-3.7038);
    expect(facAfter.videoUrl).toBe('https://vimeo.com/76979871');
  });

  it('insignia de Google: se expone en la landing pública cuando el tenant la configura', async () => {
    const owner = await registerVerifiedUser(app, 'landing-google');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });

    const before = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(before.body.googleReviewUrl).toBeNull();

    const GOOGLE_URL = 'https://g.page/r/mock-google-review-link/review';
    await request(app.getHttpServer())
      .patch('/settings/tenant/reviews')
      .set(auth)
      .send({ googleReviewUrl: GOOGLE_URL })
      .expect(200);

    const after = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(after.body.googleReviewUrl).toBe(GOOGLE_URL);
  });

  it('slug desconocido devuelve 404', async () => {
    const res = await request(app.getHttpServer()).get('/public/landing/no-existe-xyz');
    expect(res.status).toBe(404);
  });

  it('white-label: la landing devuelve el color y logo de marca del operador', async () => {
    const owner = await registerVerifiedUser(app, 'landing-brand');
    await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Marca',
      unitsCount: 1,
      pricePerUnit: 40,
    });
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    // Sin branding configurado → null.
    const before = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(before.body.brandColor).toBeNull();
    expect(before.body.logoUrl).toBeNull();

    // Configura marca (reutiliza el white-label del portal). IP pública
    // literal (93.184.216.34 = example.com) para no depender de resolución
    // DNS real en el test — `portalLogoUrl` se valida server-side (SSRF,
    // ver `portal-branding.e2e-spec.ts`), mismo patrón que `external-site`.
    await request(app.getHttpServer())
      .patch('/settings/tenant/branding')
      .set(auth)
      .send({ portalBrandColor: '#ff6600', portalLogoUrl: 'https://93.184.216.34/logo.png' })
      .expect(200);

    const after = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(after.body.brandColor).toBe('#ff6600');
    expect(after.body.logoUrl).toBe('https://93.184.216.34/logo.png');
    expect(after.body.webHeaderBranded).toBe(false);

    // Cabecera con el color de la marca.
    const branded = await request(app.getHttpServer())
      .patch('/settings/tenant/branding')
      .set(auth)
      .send({ webHeaderBranded: true })
      .expect(200);
    expect(branded.body.webHeaderBranded).toBe(true);
    expect(branded.body.portalBrandColor).toBe('#ff6600');
    const withHeader = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(withHeader.body.webHeaderBranded).toBe(true);

    // También en la página por local.
    const fac = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}/local-marca`);
    expect(fac.body.brandColor).toBe('#ff6600');
    expect(fac.body.logoUrl).toBe('https://93.184.216.34/logo.png');
  });

  it('página por local: GET /public/landing/:slug/:facilitySlug devuelve el local', async () => {
    const owner = await registerVerifiedUser(app, 'landing-fac');
    await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Norte',
      unitsCount: 2,
      pricePerUnit: 50,
    });

    // El publicSlug se autogenera del nombre: "Local Norte" → "local-norte".
    const res = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}/local-norte`);
    expect(res.status).toBe(200);
    expect(res.body.facility.name).toBe('Local Norte');
    expect(res.body.facility.publicSlug).toBe('local-norte');
    expect(res.body.facility.unitTypes.length).toBeGreaterThanOrEqual(1);
    // Sin entradas de blog publicadas -> false (controla el enlace "Blog" del nav).
    expect(res.body.hasBlog).toBe(false);
    // La ficha toma el aspecto de la plantilla (sin Web Premium, la estándar).
    expect(res.body.webTemplate).toBe('default');

    const missing = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/no-existe`,
    );
    expect(missing.status).toBe(404);
  });

  it('páginas por ciudad: con dos locales, la ficha enlaza a su ciudad y va al sitemap', async () => {
    const owner = await registerVerifiedUser(app, 'landing-city');
    await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Uno',
      unitsCount: 1,
    });
    const one = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}/local-uno`);
    // Con un solo local no hay página de ciudad (sería la portada).
    expect(one.body.cityPage).toBeNull();

    await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Dos',
      unitsCount: 1,
    });
    const two = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}/local-uno`);
    expect(two.body.cityPage).toEqual({ name: 'Madrid', slug: 'madrid' });
    const sitemap = await request(app.getHttpServer()).get('/public/landing/sitemap');
    const entry = (sitemap.body.entries as { tenantSlug: string; citySlugs: string[] }[]).find(
      (e) => e.tenantSlug === owner.slug,
    );
    expect(entry?.citySlugs).toEqual(['madrid']);
  });

  it('sitemap: incluye el tenant y los slugs de sus locales', async () => {
    const owner = await registerVerifiedUser(app, 'landing-sitemap');
    await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Sur',
      unitsCount: 1,
    });
    // Con un solo local su ficha apunta a la portada y no va al sitemap.
    await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Norte',
      unitsCount: 1,
    });

    const res = await request(app.getHttpServer()).get('/public/landing/sitemap');
    expect(res.status).toBe(200);
    const entry = (res.body.entries as { tenantSlug: string; facilitySlugs: string[] }[]).find(
      (e) => e.tenantSlug === owner.slug,
    );
    expect(entry).toBeTruthy();
    expect(entry!.facilitySlugs).toContain('local-sur');
    expect((entry as unknown as { customDomain: string | null }).customDomain).toBeNull();

    // Con dominio propio verificado, el sitemap lo dice (va en el de su dominio).
    const domain = `${owner.slug}.example.com`;
    await app.get(PrismaAdminService).tenant.update({
      where: { slug: owner.slug },
      data: { customDomain: domain, customDomainVerifiedAt: new Date() },
    });
    const after = await request(app.getHttpServer()).get('/public/landing/sitemap');
    const withDomain = (after.body.entries as { tenantSlug: string; customDomain: string }[]).find(
      (e) => e.tenantSlug === owner.slug,
    );
    expect(withDomain!.customDomain).toBe(domain);
  });

  it('web premium: sin la feature, el settings da 403 y la landing usa default', async () => {
    const owner = await registerVerifiedUser(app, 'web-off');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });

    // El endpoint de ajustes está gateado por la feature → 403 sin ella.
    await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({ template: 'modern', headline: 'Mi web' })
      .expect(403);

    // La landing pública siempre responde, con plantilla por defecto y sin textos.
    const landing = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(landing.status).toBe(200);
    expect(landing.body.webTemplate).toBe('default');
    expect(landing.body.webHeadline).toBeNull();
    expect(landing.body.webAbout).toBeNull();
  });

  it('web premium: textos SEO de portada, precios y contacto', async () => {
    const owner = await registerVerifiedUser(app, 'web-seo');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });

    // Sin la feature la landing no expone textos SEO.
    const before = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(before.body.webSeo).toBeNull();

    await setTenantFeatureOverride(owner.slug, 'web_premium', true);
    const save = await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({
        seo: {
          homeTitle: 'Trasteros baratos en Mislata',
          pricesTitle: 'Precios desde 35 €',
          contactDescription: 'Llámanos o escríbenos.',
        },
      });
    expect(save.status).toBe(200);
    expect(save.body.seo).toEqual({
      homeTitle: 'Trasteros baratos en Mislata',
      pricesTitle: 'Precios desde 35 €',
      contactDescription: 'Llámanos o escríbenos.',
    });

    // Merge parcial: '' quita un campo y los demás se conservan.
    const cleared = await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({ seo: { pricesTitle: '' } });
    expect(cleared.body.seo).toEqual({
      homeTitle: 'Trasteros baratos en Mislata',
      contactDescription: 'Llámanos o escríbenos.',
    });

    const landing = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(landing.body.webSeo).toEqual(cleared.body.seo);

    // Título demasiado largo → 400.
    await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({ seo: { homeTitle: 'x'.repeat(71) } })
      .expect(400);
  });

  it('web premium: con la feature, se guarda y la landing aplica plantilla + textos', async () => {
    const owner = await registerVerifiedUser(app, 'web-on');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    // Guardar plantilla + textos.
    const save = await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({ template: 'modern', headline: 'Guarda con seguridad', about: 'Somos el mejor.' });
    expect(save.status).toBe(200);
    expect(save.body).toMatchObject({
      template: 'modern',
      headline: 'Guarda con seguridad',
      about: 'Somos el mejor.',
    });

    // La landing pública refleja la plantilla y los textos.
    const landing = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(landing.body.webTemplate).toBe('modern');
    expect(landing.body.webHeadline).toBe('Guarda con seguridad');
    expect(landing.body.webAbout).toBe('Somos el mejor.');

    // Vaciar el about ('' = borrar) lo pone a null.
    await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({ about: '' })
      .expect(200);
    const after = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(after.body.webAbout).toBeNull();
    expect(after.body.webTemplate).toBe('modern'); // se conserva
  });

  it('web premium: la plantilla «corporate» se guarda y la landing la aplica', async () => {
    // Regresión: `UpdateWebSettingsSchema.template` vivía como enum duplicado
    // a mano en vez de derivarse de `WEB_TEMPLATES` — una plantilla nueva
    // pasaba el selector data-driven del frontend pero el backend la
    // rechazaba con 400 al guardar.
    const owner = await registerVerifiedUser(app, 'web-corp');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    const save = await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({ template: 'corporate' });
    expect(save.status).toBe(200);
    expect(save.body.template).toBe('corporate');

    const landing = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(landing.body.webTemplate).toBe('corporate');
  });

  it('web premium: la plantilla «onepagemovil» se aplica y trae las últimas entradas del blog', async () => {
    const owner = await registerVerifiedUser(app, 'web-opm');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    const save = await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({ template: 'onepagemovil' });
    expect(save.status).toBe(200);
    expect(save.body.template).toBe('onepagemovil');

    // Sin entradas: no hay blog.
    const empty = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(empty.body.webTemplate).toBe('onepagemovil');
    expect(empty.body.hasBlog).toBe(false);
    expect(empty.body.latestBlogPosts).toEqual([]);

    for (const title of ['Primera', 'Segunda', 'Tercera', 'Cuarta', 'Quinta']) {
      await request(app.getHttpServer())
        .post('/blog-posts')
        .set(auth)
        .send({ title, contentMarkdown: 'Contenido.', isPublished: true })
        .expect(201);
    }
    await request(app.getHttpServer())
      .post('/blog-posts')
      .set(auth)
      .send({ title: 'Borrador', contentMarkdown: 'No publicado.' })
      .expect(201);

    const landing = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(landing.body.hasBlog).toBe(true);
    // Solo las 4 últimas publicadas, de la más reciente a la más antigua.
    expect(landing.body.latestBlogPosts.map((p: { title: string }) => p.title)).toEqual([
      'Quinta',
      'Cuarta',
      'Tercera',
      'Segunda',
    ]);
    expect(landing.body.latestBlogPosts[0]).toMatchObject({
      slug: expect.any(String),
      publishedAt: expect.any(String),
    });

    // Sin la feature, vuelve a la plantilla estándar y sin blog.
    await setTenantFeatureOverride(owner.slug, 'web_premium', false);
    const off = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(off.body.webTemplate).toBe('default');
    expect(off.body.latestBlogPosts).toEqual([]);
  });

  it('web premium: la plantilla «trstrom» se aplica con sus textos editables', async () => {
    const owner = await registerVerifiedUser(app, 'web-trr');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    const save = await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({
        template: 'trstrom',
        content: {
          heroSubtitle: 'Tu trastero a dos calles',
          advantages: ['Sin permanencia'],
          services: [{ title: 'Mudanzas', text: 'Guarda tus muebles.' }],
          steps: [{ title: 'Elige', text: 'Tu tamaño.' }],
        },
      });
    expect(save.status).toBe(200);
    expect(save.body.template).toBe('trstrom');

    const landing = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(landing.body.webTemplate).toBe('trstrom');
    expect(landing.body.webContent).toMatchObject({
      heroSubtitle: 'Tu trastero a dos calles',
      advantages: ['Sin permanencia'],
    });

    // Sin la feature, vuelve a la plantilla estándar.
    await setTenantFeatureOverride(owner.slug, 'web_premium', false);
    const off = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(off.body.webTemplate).toBe('default');
  });

  it('web premium: la plantilla «cabe» se aplica', async () => {
    const owner = await registerVerifiedUser(app, 'web-cabe');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);
    const save = await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({ template: 'cabe', content: { advantages: ['Cerca de ti'] } });
    expect(save.status).toBe(200);
    expect(save.body.template).toBe('cabe');
    const landing = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(landing.body.webTemplate).toBe('cabe');
    expect(landing.body.webContent.advantages).toEqual(['Cerca de ti']);
  });

  it('secciones: testimonios (reseña NPS≥9), FAQ y contacto→lead', async () => {
    const owner = await registerVerifiedUser(app, 'web-sec');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    // Una reseña promotora con comentario (via request → submit público).
    const customerId = await createCustomer(app, owner.accessToken, { email: 'sec@e2e.local' });
    const reqRes = await request(app.getHttpServer())
      .post('/reviews/request')
      .set(auth)
      .send({ customerId, channel: 'email' });
    const token = (reqRes.body.reviewUrl as string).match(/review\/([^/?#]+)/)?.[1];
    await request(app.getHttpServer())
      .post(`/public/reviews/${token}`)
      .send({
        npsScore: 10,
        rating: 5,
        comment: 'Trato excelente y muy limpio',
        publishConsent: true,
      })
      .expect(201);
    // Solo salen en la web las que el equipo publica.
    await request(app.getHttpServer())
      .patch(`/reviews/${reqRes.body.id}/web`)
      .set(auth)
      .send({ published: true })
      .expect(200);

    // Una FAQ publicada.
    await request(app.getHttpServer())
      .post('/faq-entries')
      .set(auth)
      .send({ question: '¿Horario?', answer: '24/7 con tu código', isPublished: true })
      .expect(201);

    // Activar las 3 secciones.
    await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({ sections: { testimonials: true, faq: true, contact: true } })
      .expect(200);

    // La landing las expone.
    const landing = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(landing.body.contactEnabled).toBe(true);
    expect(landing.body.testimonials.length).toBe(1);
    expect(landing.body.testimonials[0].comment).toContain('excelente');
    expect(landing.body.testimonials[0].rating).toBe(5);
    expect(landing.body.faqs.length).toBe(1);
    expect(landing.body.faqs[0].question).toBe('¿Horario?');

    // El formulario de contacto crea un lead (source web).
    const contact = await request(app.getHttpServer())
      .post(`/public/landing/${owner.slug}/contact`)
      .send({ firstName: 'Pepe', email: 'pepe@web.local', message: 'Quiero un trastero' });
    expect(contact.status).toBe(201);
    expect(contact.body.source).toBe('web');

    // Honeypot relleno → rechazado por el schema (400) antes de crear nada.
    await request(app.getHttpServer())
      .post(`/public/landing/${owner.slug}/contact`)
      .send({ firstName: 'Bot', email: 'bot@web.local', hp: 'spam' })
      .expect(400);

    // El lead aparece en el panel del staff.
    const leads = await request(app.getHttpServer()).get('/leads?source=web').set(auth);
    expect(leads.body.some((l: { email: string }) => l.email === 'pepe@web.local')).toBe(true);
  });

  it('secciones: sin la feature, no se exponen ni el contacto funciona', async () => {
    const owner = await registerVerifiedUser(app, 'web-sec-off');
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });

    const landing = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(landing.body.testimonials).toEqual([]);
    expect(landing.body.faqs).toEqual([]);
    // Sin Web Premium se muestran las preguntas por defecto.
    expect(landing.body.faqEnabled).toBe(true);
    expect(landing.body.contactEnabled).toBe(false);

    // Con Web Premium y la sección apagada, no.
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);
    await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({ sections: { testimonials: false, faq: false, contact: false } })
      .expect(200);
    const off = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(off.body.faqEnabled).toBe(false);
    await setTenantFeatureOverride(owner.slug, 'web_premium', false);

    // El endpoint de contacto responde 404 (sección desactivada).
    await request(app.getHttpServer())
      .post(`/public/landing/${owner.slug}/contact`)
      .send({ firstName: 'X', email: 'x@web.local' })
      .expect(404);
  });

  it('rendimiento de la web: gating + cuenta los leads captados por la web', async () => {
    const owner = await registerVerifiedUser(app, 'web-perf');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });

    // Sin la feature → 403.
    await request(app.getHttpServer()).get('/analytics/web-performance').set(auth).expect(403);

    // Con la feature + contacto activo → un envío de contacto crea un lead web.
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);
    await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set(auth)
      .send({ sections: { contact: true } })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/public/landing/${owner.slug}/contact`)
      .send({
        firstName: 'Web',
        email: 'perf@web.local',
        message: 'Info',
        utmSource: 'instagram',
        utmMedium: 'social',
        utmCampaign: 'verano',
      })
      .expect(201);
    // El contacto guarda de dónde vino el visitante.
    const leads = await request(app.getHttpServer()).get('/leads').set(auth).expect(200);
    const lead = (leads.body as { email: string; utmSource: string | null }[]).find(
      (l) => l.email === 'perf@web.local',
    );
    expect(lead).toMatchObject({
      utmSource: 'instagram',
      utmMedium: 'social',
      utmCampaign: 'verano',
    });

    const perf = await request(app.getHttpServer()).get('/analytics/web-performance').set(auth);
    expect(perf.status).toBe(200);
    expect(perf.body.totalLeads).toBe(1);
    expect(perf.body.totalMrr).toBe(0); // aún sin contrato convertido
    const web = (perf.body.bySource as { source: string; leads: number }[]).find(
      (s) => s.source === 'web',
    );
    expect(web?.leads).toBe(1);
    expect(perf.body).toHaveProperty('conversionRate');
  });
});
