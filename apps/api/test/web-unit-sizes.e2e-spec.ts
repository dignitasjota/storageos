import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

type SizeRow = { id: string; areaM2: number | null; available: number; priceMonthly: number };

/**
 * Un tipo de trastero puede tener trasteros de distintos m²: la web los separa
 * por m² y la reserva asigna el más barato del tamaño elegido (lo que ve el
 * visitante es lo que se le asigna).
 */
describe('Tamaños reales de un tipo en la web (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  const customer = (tag: string) => ({
    phone: '600000000',
    documentNumber: '12345678Z',
    firstName: 'Ana',
    lastName: 'Ruiz',
    email: `sizes-${tag}-${Date.now()}@e2e.local`,
  });

  it('separa por m², reserva el tamaño elegido y mantiene el otro disponible', async () => {
    const owner = await registerVerifiedUser(app, 'web-sizes');
    await ensureDefaultSeries(app, owner.accessToken);
    // 2 trasteros de 6 m² (2 × 3) a 50 €…
    const fac = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Tamaños',
      typeName: 'Pequeño',
      unitsCount: 2,
      pricePerUnit: 50,
    });
    // …y uno de 3 m² (1,5 × 2) del MISMO tipo, más barato.
    const small = await request(app.getHttpServer())
      .post('/units')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        facilityId: fac.facilityId,
        unitTypeId: fac.unitTypeId,
        code: `S-${Date.now().toString(36)}`,
        widthM: 1.5,
        depthM: 2,
        heightM: 2.5,
        basePriceMonthly: 30,
      });
    expect(small.status).toBe(201);

    // La portada saca una entrada por cada m² del tipo.
    const landing = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    const f = landing.body.facilities.find((x: { id: string }) => x.id === fac.facilityId);
    const sizes = (f.unitTypes as SizeRow[]).filter((t) => t.id === fac.unitTypeId);
    expect(sizes.map((t) => t.areaM2)).toEqual([3, 6]);
    expect(sizes[0]).toMatchObject({ available: 1, priceMonthly: 30 });
    expect(sizes[1]).toMatchObject({ available: 2, priceMonthly: 50 });

    // La reserva lo ve igual.
    const avail = await request(app.getHttpServer()).get(
      `/public/move-in/book/${owner.slug}/availability`,
    );
    const bf = avail.body.facilities.find((x: { id: string }) => x.id === fac.facilityId);
    expect((bf.unitTypes as SizeRow[]).map((t) => t.areaM2)).toEqual([3, 6]);

    // El resumen y la reserva de 6 m² se llevan uno de 6 m² (no el de 3, que es más barato).
    const book6 = await request(app.getHttpServer())
      .post(`/public/move-in/book/${owner.slug}`)
      .send({
        facilityId: fac.facilityId,
        unitTypeId: fac.unitTypeId,
        areaM2: 6,
        startDate: '2026-05-01',
        customer: customer('a'),
      });
    expect(book6.status).toBe(201);

    const after6 = await request(app.getHttpServer()).get(
      `/public/move-in/book/${owner.slug}/availability`,
    );
    const rows6 = (
      after6.body.facilities.find((x: { id: string }) => x.id === fac.facilityId)
        .unitTypes as SizeRow[]
    ).map((t) => ({ area: t.areaM2, available: t.available }));
    expect(rows6).toEqual([
      { area: 3, available: 1 },
      { area: 6, available: 1 },
    ]);

    // Y el de 3 m² se lleva el de 3 m²: ese tamaño se agota.
    const book3 = await request(app.getHttpServer())
      .post(`/public/move-in/book/${owner.slug}`)
      .send({
        facilityId: fac.facilityId,
        unitTypeId: fac.unitTypeId,
        areaM2: 3,
        startDate: '2026-05-01',
        customer: customer('b'),
      });
    expect(book3.status).toBe(201);
    const after3 = await request(app.getHttpServer()).get(
      `/public/move-in/book/${owner.slug}/availability`,
    );
    const rows3 = (
      after3.body.facilities.find((x: { id: string }) => x.id === fac.facilityId)
        .unitTypes as SizeRow[]
    ).map((t) => t.areaM2);
    expect(rows3).toEqual([6]);

    // Un tamaño que ya no queda → 409.
    const none = await request(app.getHttpServer())
      .post(`/public/move-in/book/${owner.slug}`)
      .send({
        facilityId: fac.facilityId,
        unitTypeId: fac.unitTypeId,
        areaM2: 3,
        startDate: '2026-05-01',
        customer: customer('c'),
      });
    expect(none.status).toBe(409);
    expect(none.body.code).toBe('no_units_available');
  });

  it('sin m² sigue reservando el más barato del tipo (compatible con enlaces antiguos)', async () => {
    const owner = await registerVerifiedUser(app, 'web-sizes-old');
    await ensureDefaultSeries(app, owner.accessToken);
    const fac = await createFacilityWithUnits(app, owner.accessToken, {
      typeName: 'Mediano',
      unitsCount: 1,
      pricePerUnit: 60,
    });
    const res = await request(app.getHttpServer())
      .post(`/public/move-in/book/${owner.slug}`)
      .send({
        facilityId: fac.facilityId,
        unitTypeId: fac.unitTypeId,
        startDate: '2026-05-01',
        customer: customer('d'),
      });
    expect(res.status).toBe(201);
  });
});
