import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Nota de estrellas (`aggregateRating`) de la landing: TODAS las valoraciones
 * enviadas con estrellas y con permiso de publicación, solo con 5 o más, y sin
 * cambiar las opiniones visibles.
 */
describe('Landing: nota de estrellas (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  /** Crea un cliente, le pide la valoración y la envía con (o sin) estrellas. */
  async function submitReview(
    ownerToken: string,
    tag: string,
    index: number,
    rating: number | null,
    publishConsent = true,
  ): Promise<void> {
    const customer = await request(app.getHttpServer())
      .post('/customers')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        customerType: 'individual',
        firstName: `Nota${index}`,
        lastName: 'Cliente',
        email: `rating-${tag}-${index}@e2e.local`,
        country: 'ES',
      });
    expect(customer.status).toBe(201);
    const req = await request(app.getHttpServer())
      .post('/reviews/request')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ customerId: customer.body.id, channel: 'email' });
    expect(req.status).toBe(201);
    const token = (req.body.reviewUrl as string).split('/review/')[1] ?? '';
    const body: Record<string, unknown> = { npsScore: 9, publishConsent };
    if (rating !== null) body.rating = rating;
    const sent = await request(app.getHttpServer()).post(`/public/reviews/${token}`).send(body);
    expect(sent.status).toBe(201);
  }

  it('sin 5 valoraciones con estrellas no publica nota (4 con estrellas + 3 sin estrellas)', async () => {
    const owner = await registerVerifiedUser(app, 'rating-few');
    await createFacilityWithUnits(app, owner.accessToken, { facilityName: 'Local Uno' });
    const ratings = [5, 4, 5, 4];
    for (let i = 0; i < ratings.length; i += 1) {
      await submitReview(owner.accessToken, 'few', i, ratings[i] as number);
    }
    for (let i = 0; i < 3; i += 1) {
      await submitReview(owner.accessToken, 'few', 10 + i, null);
    }

    const res = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.aggregateRating).toBeNull();

    const fac = res.body.facilities[0];
    const facRes = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/${fac.publicSlug}`,
    );
    expect(facRes.status).toBe(200);
    expect(facRes.body.aggregateRating).toBeNull();
  });

  it('con 5 valoraciones con estrellas publica la media (sin contar las que no tienen estrellas)', async () => {
    const owner = await registerVerifiedUser(app, 'rating-enough');
    await createFacilityWithUnits(app, owner.accessToken, { facilityName: 'Local Dos' });
    // Media de 5, 5, 4, 4, 5 = 4.6
    const ratings = [5, 5, 4, 4, 5];
    for (let i = 0; i < ratings.length; i += 1) {
      await submitReview(owner.accessToken, 'enough', i, ratings[i] as number);
    }
    // Sin estrellas: no entran en la media.
    await submitReview(owner.accessToken, 'enough', 20, null);
    await submitReview(owner.accessToken, 'enough', 21, null);

    const res = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.aggregateRating).toEqual({ ratingValue: 4.6, ratingCount: 5 });

    const fac = res.body.facilities[0];
    const facRes = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/${fac.publicSlug}`,
    );
    expect(facRes.status).toBe(200);
    expect(facRes.body.aggregateRating).toEqual({ ratingValue: 4.6, ratingCount: 5 });
  });

  it('las valoraciones sin permiso de publicación no cuentan', async () => {
    const owner = await registerVerifiedUser(app, 'rating-consent');
    await createFacilityWithUnits(app, owner.accessToken, { facilityName: 'Local Tres' });
    // 4 con permiso y 3 sin él: no llega a 5.
    for (let i = 0; i < 4; i += 1) await submitReview(owner.accessToken, 'consent', i, 5);
    for (let i = 0; i < 3; i += 1) {
      await submitReview(owner.accessToken, 'consent', 10 + i, 1, false);
    }
    const res = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.aggregateRating).toBeNull();
    // Con la quinta con permiso, la media es solo de las que lo dieron.
    await submitReview(owner.accessToken, 'consent', 20, 4);
    const again = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(again.body.aggregateRating).toEqual({ ratingValue: 4.8, ratingCount: 5 });
  });

  it('con Web Premium, la nota sigue el interruptor de la sección de opiniones', async () => {
    const owner = await registerVerifiedUser(app, 'rating-section');
    await createFacilityWithUnits(app, owner.accessToken, { facilityName: 'Local Cuatro' });
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);
    for (let i = 0; i < 5; i += 1) await submitReview(owner.accessToken, 'section', i, 4);
    // Sección de opiniones apagada (lo que trae un negocio que no la ha activado).
    const off = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(off.status).toBe(200);
    expect(off.body.aggregateRating).toBeNull();
    await request(app.getHttpServer())
      .patch('/settings/tenant/web')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ sections: { testimonials: true } })
      .expect(200);
    const on = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}`);
    expect(on.body.aggregateRating).toEqual({ ratingValue: 4, ratingCount: 5 });
  });
});
