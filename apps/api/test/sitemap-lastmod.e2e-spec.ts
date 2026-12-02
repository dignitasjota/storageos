import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants, withAdminDb } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { PublicSitemapEntryDto } from '@storageos/shared';

/**
 * `lastmod` real del sitemap de las webs de los negocios (SEO web M11): cada
 * página con la fecha en que cambió lo que enseña (ajustes de la web, locales,
 * trasteros, tamaños, preguntas frecuentes), nunca la de la petición.
 */
describe('lastmod del sitemap de las webs de los negocios (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const iso = (d: string) => new Date(d).toISOString();

  it('cada página lleva la fecha de su último cambio y no la de la petición', async () => {
    const owner = await registerVerifiedUser(app, 'lastmod');
    const a = auth(owner.accessToken);
    const norte = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Centro Norte',
      typeName: 'Pequeño',
      unitsCount: 1,
    });
    const sur = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Centro Sur',
      typeName: 'Grande',
      unitsCount: 1,
    });

    // Fechas conocidas en el pasado para todo lo que enseña la web.
    await withAdminDb(async (db) => {
      const tenant = await db.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
      await db.$executeRaw`UPDATE tenants SET web_content_updated_at = '2026-01-01T00:00:00Z' WHERE id = ${tenant.id}::uuid`;
      await db.$executeRaw`UPDATE unit_types SET updated_at = '2026-01-05T00:00:00Z' WHERE tenant_id = ${tenant.id}::uuid`;
      await db.$executeRaw`UPDATE units SET updated_at = '2026-01-10T00:00:00Z' WHERE tenant_id = ${tenant.id}::uuid`;
      await db.$executeRaw`UPDATE facilities SET updated_at = '2026-02-01T00:00:00Z' WHERE id = ${norte.facilityId}::uuid`;
      await db.$executeRaw`UPDATE facilities SET updated_at = '2026-01-15T00:00:00Z' WHERE id = ${sur.facilityId}::uuid`;
    });
    const slugs = await withAdminDb((db) =>
      db.facility.findMany({
        where: { id: { in: [norte.facilityId, sur.facilityId] } },
        select: { id: true, publicSlug: true },
      }),
    );
    const slugOf = (id: string) => slugs.find((f) => f.id === id)!.publicSlug!;

    const entry = async (): Promise<PublicSitemapEntryDto> =>
      (await http().get('/public/landing/sitemap')).body.entries.find(
        (e: PublicSitemapEntryDto) => e.tenantSlug === owner.slug,
      );

    const first = await entry();
    expect(first.facilitySlugs.sort()).toEqual(
      [slugOf(norte.facilityId), slugOf(sur.facilityId)].sort(),
    );
    expect(first.lastmods).toEqual({
      site: iso('2026-02-01'),
      contact: iso('2026-02-01'),
      facilities: {
        [slugOf(norte.facilityId)]: iso('2026-02-01'),
        [slugOf(sur.facilityId)]: iso('2026-01-15'),
      },
      // La página de la ciudad (los dos locales están en Madrid): el último cambio de sus locales.
      cities: { madrid: iso('2026-02-01') },
      promos: {},
    });

    // Pedirlo otra vez no cambia nada: no es la hora de la petición.
    await new Promise((r) => setTimeout(r, 1100));
    expect((await entry()).lastmods).toEqual(first.lastmods);

    // Un trastero de Sur cambia (precio o disponibilidad): su ficha y la portada.
    await withAdminDb(
      (db) =>
        db.$executeRaw`UPDATE units SET updated_at = '2026-03-01T00:00:00Z' WHERE facility_id = ${sur.facilityId}::uuid`,
    );
    const second = await entry();
    expect(second.lastmods?.facilities[slugOf(sur.facilityId)]).toBe(iso('2026-03-01'));
    expect(second.lastmods?.facilities[slugOf(norte.facilityId)]).toBe(iso('2026-02-01'));
    expect(second.lastmods?.site).toBe(iso('2026-03-01'));
    expect(second.lastmods?.cities.madrid).toBe(iso('2026-03-01'));
    // El contacto enseña los datos de los locales, no sus trasteros.
    expect(second.lastmods?.contact).toBe(iso('2026-02-01'));

    // Cambiar el nombre del negocio (sale en toda la web) cuenta como cambio de la web.
    const before = Date.now();
    const profile = await http()
      .patch('/settings/tenant/profile')
      .set(a)
      .send({ name: 'Trasteros Lastmod' });
    expect(profile.status).toBe(200);
    const third = await entry();
    for (const d of [
      third.lastmods!.site,
      third.lastmods!.contact,
      ...Object.values(third.lastmods!.facilities),
    ]) {
      expect(new Date(d).getTime()).toBeGreaterThanOrEqual(before - 1000);
    }

    // Borrar una pregunta frecuente no deja fecha propia: cuenta como cambio de la web.
    await withAdminDb(async (db) => {
      const tenant = await db.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
      await db.$executeRaw`UPDATE tenants SET web_content_updated_at = '2026-01-01T00:00:00Z' WHERE id = ${tenant.id}::uuid`;
    });
    const faq = await http()
      .post('/faq-entries')
      .set(a)
      .send({ question: '¿Abrís los domingos?', answer: 'Sí, todo el día.' });
    expect(faq.status).toBe(201);
    await withAdminDb(
      (db) =>
        db.$executeRaw`UPDATE faq_entries SET updated_at = '2026-01-02T00:00:00Z' WHERE id = ${faq.body.id}::uuid`,
    );
    expect((await entry()).lastmods?.contact).toBe(iso('2026-02-01'));
    const del = await http().delete(`/faq-entries/${faq.body.id}`).set(a);
    expect(del.status).toBeLessThan(300);
    const fourth = await entry();
    expect(new Date(fourth.lastmods!.contact).getTime()).toBeGreaterThan(
      new Date('2026-03-01').getTime(),
    );
  });
  it('con ?slug= solo ese negocio, igual que su entrada en el de todos', async () => {
    const owner = await registerVerifiedUser(app, 'lastmod-one');
    await createFacilityWithUnits(app, owner.accessToken, { facilityName: 'Uno', unitsCount: 1 });
    const other = await registerVerifiedUser(app, 'lastmod-other');
    await createFacilityWithUnits(app, other.accessToken, { facilityName: 'Otro', unitsCount: 1 });

    const all = (await http().get('/public/landing/sitemap')).body.entries.find(
      (e: PublicSitemapEntryDto) => e.tenantSlug === owner.slug,
    );
    const one = await http().get('/public/landing/sitemap').query({ slug: owner.slug });
    expect(one.status).toBe(200);
    expect(one.body.entries).toHaveLength(1);
    expect(one.body.entries[0]).toEqual(all);

    // Un negocio que no existe o no va al sitemap: lista vacía.
    const none = await http().get('/public/landing/sitemap').query({ slug: 'no-existe-zz' });
    expect(none.body.entries).toEqual([]);
  });
});
