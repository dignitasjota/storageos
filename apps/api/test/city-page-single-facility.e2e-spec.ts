import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import {
  cleanupTestTenants,
  setTenantFeatureOverride,
  withAdminDb,
} from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const SUPER_EMAIL = 'city-page-single-super@storageos.local';
const SUPPORT_EMAIL = 'city-page-single-support@storageos.local';
const PASSWORD = 'AdminTest!23';

interface AreaLink {
  path: string;
}
interface SitemapEntry {
  tenantSlug: string;
  facilitySlugs: string[];
  citySlugs: string[];
}

/**
 * Página de ciudad propia con un solo local (SEO web D1). Con el ajuste apagado
 * (por defecto) todo sigue como antes: la ciudad redirige a la portada y la
 * ficha no se redirige. Con el ajuste encendido (solo lo activa el super admin)
 * la ciudad es la página con reserva e indexable, la ficha apunta a ella, y el
 * sitemap lleva la ciudad y no la ficha. La portada no cambia.
 */
describe('Página de ciudad con un solo local (e2e, SEO web D1)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let superToken: string;
  let supportToken: string;

  const http = () => request(app.getHttpServer());

  async function landing(slug: string) {
    const res = await http().get(`/public/landing/${slug}`);
    expect(res.status).toBe(200);
    return res.body as {
      cityPageForSingleFacility: boolean;
      areaLinks: AreaLink[];
      facilities: { publicSlug: string | null }[];
    };
  }

  async function facilityLanding(slug: string, facilitySlug: string) {
    const res = await http().get(`/public/landing/${slug}/${facilitySlug}`);
    expect(res.status).toBe(200);
    return res.body as { areaPage: { slug: string } | null; singleFacility: boolean };
  }

  async function sitemapFor(slug: string): Promise<SitemapEntry | undefined> {
    const res = await http().get('/public/landing/sitemap');
    expect(res.status).toBe(200);
    return (res.body.entries as SitemapEntry[]).find((e) => e.tenantSlug === slug);
  }

  async function setCityPage(enabled: boolean, token = superToken) {
    return http()
      .put(`/admin/web-indexing/tenants/${tenant.tenantId}/city-page`)
      .set('Authorization', `Bearer ${token}`)
      .send({ enabled, reason: 'test' });
  }

  async function oneLocalTenant(suffix: string, city: string) {
    const user = await registerVerifiedUser(app, suffix);
    const f = await createFacilityWithUnits(app, user.accessToken, {
      facilityName: `Centro ${city}`,
      unitsCount: 1,
      pricePerUnit: 30,
    });
    const res = await http()
      .patch(`/facilities/${f.facilityId}`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({ city });
    expect(res.status).toBe(200);
    return {
      slug: user.slug,
      tenantId: user.tenantId,
      accessToken: user.accessToken,
      facilitySlug: res.body.publicSlug as string,
    };
  }

  let tenant: { slug: string; tenantId: string; accessToken: string; facilitySlug: string };
  let other: { slug: string; tenantId: string; accessToken: string; facilitySlug: string };

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: { in: [SUPER_EMAIL, SUPPORT_EMAIL] } } });
    const passwordHash = await argonHash(PASSWORD);
    await db.superAdmin.create({
      data: { email: SUPER_EMAIL, passwordHash, fullName: 'Super Ciudad', role: 'superadmin' },
    });
    await db.superAdmin.create({
      data: { email: SUPPORT_EMAIL, passwordHash, fullName: 'Soporte Ciudad', role: 'support' },
    });
    app = await createTestApp();
    superToken = (
      await http().post('/admin/auth/login').send({ email: SUPER_EMAIL, password: PASSWORD })
    ).body.accessToken as string;
    supportToken = (
      await http().post('/admin/auth/login').send({ email: SUPPORT_EMAIL, password: PASSWORD })
    ).body.accessToken as string;

    tenant = await oneLocalTenant('city-single', 'Mislata');
    other = await oneLocalTenant('city-other', 'Paterna');
    // Texto propio para el panel de páginas de zona (y la ciudad aparece en el overview).
    await setTenantFeatureOverride(tenant.slug, 'local_seo', true);
  });

  afterAll(async () => {
    await app.close();
    await db.superAdmin.deleteMany({ where: { email: { in: [SUPER_EMAIL, SUPPORT_EMAIL] } } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('con el ajuste apagado (por defecto) la ciudad redirige a la portada y la ficha no', async () => {
    const data = await landing(tenant.slug);
    expect(data.cityPageForSingleFacility).toBe(false);
    expect(data.areaLinks).toEqual([]);
    const fac = await facilityLanding(tenant.slug, tenant.facilitySlug);
    expect(fac.areaPage).toBeNull();
    expect(fac.singleFacility).toBe(true);
    const sm = await sitemapFor(tenant.slug);
    expect(sm?.citySlugs).toEqual([]);
  });

  it('solo el super admin lo cambia; soporte da 403; sin token, 401', async () => {
    expect((await setCityPage(true, supportToken)).status).toBe(403);
    expect(
      (
        await http()
          .put(`/admin/web-indexing/tenants/${tenant.tenantId}/city-page`)
          .send({ enabled: true })
      ).status,
    ).toBe(401);
  });

  it('encendido: la ciudad es página propia, la ficha apunta a ella y el sitemap lleva la ciudad', async () => {
    const res = await setCityPage(true);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      cityPageForSingleFacility: true,
      decision: { indexable: true, inSitemap: true },
    });

    const data = await landing(tenant.slug);
    expect(data.cityPageForSingleFacility).toBe(true);
    expect(data.areaLinks.map((l) => l.path)).toEqual(['trasteros-en-mislata']);

    const fac = await facilityLanding(tenant.slug, tenant.facilitySlug);
    expect(fac.areaPage?.slug).toBe('mislata');

    const sm = await sitemapFor(tenant.slug);
    expect(sm?.citySlugs).toEqual(['mislata']);
    // La ficha redirigida no va al sitemap.
    expect(sm?.facilitySlugs).toEqual([]);
  });

  it('el panel de páginas de zona ya muestra la ciudad como página con reserva', async () => {
    const res = await http()
      .get('/settings/web/area-pages')
      .set('Authorization', `Bearer ${tenant.accessToken}`);
    expect(res.status).toBe(200);
    expect(res.body.overview).toContainEqual(
      expect.objectContaining({ slug: 'mislata', redirect: null, indexable: true }),
    );
  });

  it('un negocio sin ajuste sigue redirigiendo; su ciudad no cambia', async () => {
    const data = await landing(other.slug);
    expect(data.cityPageForSingleFacility).toBe(false);
    expect(data.areaLinks).toEqual([]);
    const fac = await facilityLanding(other.slug, other.facilitySlug);
    expect(fac.areaPage).toBeNull();
  });

  it('con el ajuste apagado de nuevo, vuelve a redirigir y sale del sitemap la ciudad', async () => {
    expect((await setCityPage(false)).status).toBe(200);
    const data = await landing(tenant.slug);
    expect(data.cityPageForSingleFacility).toBe(false);
    expect(data.areaLinks).toEqual([]);
    const fac = await facilityLanding(tenant.slug, tenant.facilitySlug);
    expect(fac.areaPage).toBeNull();
    expect((await sitemapFor(tenant.slug))?.citySlugs).toEqual([]);
  });

  it('un cambio que no cambia el estado no genera auditoría ni altera nada', async () => {
    expect((await setCityPage(false)).status).toBe(200);
    const rows = await withAdminDb((d) =>
      d.auditLog.count({
        where: {
          tenantId: tenant.tenantId,
          action: 'admin.tenant.city_page_single_facility_changed',
        },
      }),
    );
    // Solo los dos cambios reales (encender y apagar), no el repetido.
    expect(rows).toBe(2);
  });
});
