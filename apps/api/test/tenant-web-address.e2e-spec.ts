import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import {
  cleanupTenantsById,
  setVerifiedCustomDomain,
  withAdminDb,
} from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Direcciones de la web del negocio (funcionalidad 3 de la revisión SEO 2): los
 * datos públicos llevan `subdomainReady` (marcado «Hecho» o comodín activo)
 * para que la web enlace su subdominio y no `/s/<slug>`, y los enlaces que
 * construye el API (reserva del catálogo, legales) siguen la misma regla.
 */
describe('Direcciones de la web del negocio (e2e)', () => {
  let app: INestApplication;
  const createdIds: string[] = [];

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await withAdminDb((db) =>
      db.platformSubdomainSettings.updateMany({
        data: { wildcardEnabled: false, wildcardEnabledAt: null },
      }),
    );
    await app.close();
    await cleanupTenantsById(createdIds);
  });

  const publicData = async (slug: string) => {
    const landing = await request(app.getHttpServer()).get(`/public/landing/${slug}`).expect(200);
    const brand = await request(app.getHttpServer())
      .get(`/public/landing/brand/${slug}`)
      .expect(200);
    const legal = await request(app.getHttpServer())
      .get(`/public/landing/${slug}/legal/aviso-legal`)
      .expect(200);
    const fac = landing.body.facilities[0] as { publicSlug: string };
    const facility = await request(app.getHttpServer())
      .get(`/public/landing/${slug}/${fac.publicSlug}`)
      .expect(200);
    return { landing: landing.body, brand: brand.body, legal: legal.body, facility: facility.body };
  };

  it('sin subdominio listo: subdomainReady false y los legales con /s/<slug>', async () => {
    const owner = await registerVerifiedUser(app, 'addr-plain');
    createdIds.push(owner.tenantId);
    await createFacilityWithUnits(app, owner.accessToken, { facilityName: 'Local Plano' });
    const d = await publicData(owner.slug);
    expect(d.landing.subdomainReady).toBe(false);
    expect(d.brand.subdomainReady).toBe(false);
    expect(d.legal.subdomainReady).toBe(false);
    expect(d.facility.subdomainReady).toBe(false);
    expect(d.legal.markdown).toContain(`/s/${owner.slug}`);
  });

  it('subdominio marcado «Hecho»: todos los datos públicos lo dicen', async () => {
    const owner = await registerVerifiedUser(app, 'addr-ready');
    createdIds.push(owner.tenantId);
    await createFacilityWithUnits(app, owner.accessToken, { facilityName: 'Local Listo' });
    await withAdminDb((db) =>
      db.tenant.update({ where: { slug: owner.slug }, data: { subdomainReadyAt: new Date() } }),
    );
    const d = await publicData(owner.slug);
    expect(d.landing.subdomainReady).toBe(true);
    expect(d.brand.subdomainReady).toBe(true);
    expect(d.legal.subdomainReady).toBe(true);
    expect(d.facility.subdomainReady).toBe(true);
    // Los legales nombran la dirección pública real: el subdominio.
    expect(d.legal.markdown).toContain(`${owner.slug}.`);
    expect(d.legal.markdown).not.toContain(`/s/${owner.slug}`);
  });

  it('con el comodín activo: listo sin marcar nada; el dominio propio sigue mandando', async () => {
    const owner = await registerVerifiedUser(app, 'addr-wild');
    createdIds.push(owner.tenantId);
    await createFacilityWithUnits(app, owner.accessToken, { facilityName: 'Local Comodin' });
    // El ajuste es un solo registro global (se crea si no existe).
    await withAdminDb(async (db) => {
      const row = await db.platformSubdomainSettings.findFirst({ select: { id: true } });
      const data = { wildcardEnabled: true, wildcardEnabledAt: new Date() };
      if (row) await db.platformSubdomainSettings.update({ where: { id: row.id }, data });
      else await db.platformSubdomainSettings.create({ data });
    });
    const d = await publicData(owner.slug);
    expect(d.landing.subdomainReady).toBe(true);
    expect(d.brand.subdomainReady).toBe(true);

    await setVerifiedCustomDomain(owner.slug, 'addr-wild.example');
    const after = await publicData(owner.slug);
    expect(after.landing.customDomain).toBe('addr-wild.example');
    expect(after.legal.markdown).toContain('https://addr-wild.example');
  });
});
