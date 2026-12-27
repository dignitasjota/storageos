import request from 'supertest';

import { deleteFacePhotos } from '../src/modules/access/face-photos';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { FilesService } from '../src/modules/files/files.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * El acceso facial está retirado: no se dan altas ni se ofrece, y las fotos
 * guardadas se borran con `scripts/delete-face-photos.ts`.
 */
describe('Acceso facial retirado (e2e)', () => {
  jest.setTimeout(240_000);
  let app: INestApplication;
  let files: FilesService;
  let admin: PrismaAdminService;
  let adminAuth: { Authorization: string };

  const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2Q==', 'base64');

  beforeAll(async () => {
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    app = await createTestApp();
    files = app.get(FilesService);
    admin = app.get(PrismaAdminService);
    const sa = await seedSuperAdmin('facial');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  const http = () => request(app.getHttpServer());

  async function setup(slug: string) {
    const owner = await registerVerifiedUser(app, slug);
    const tenantId = (await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customerId = await createCustomer(app, owner.accessToken);
    return { owner, tenantId, auth, customerId };
  }

  it('no admite altas faciales, ni siquiera con la función activada', async () => {
    const s = await setup('facial-closed');
    await setTenantFeatureOverride(s.owner.slug, 'facial_access', true);

    const res = await http()
      .post('/access/credentials/face')
      .set(s.auth)
      .send({ customerId: s.customerId, photoBase64: JPEG.toString('base64') });
    expect(res.status).toBe(404);

    const plain = await http()
      .post('/access/credentials')
      .set(s.auth)
      .send({ customerId: s.customerId, method: 'face', allFacilities: true });
    expect(plain.status).toBe(400);
    expect(await admin.accessCredential.count({ where: { tenantId: s.tenantId } })).toBe(0);
  });

  it('no se concede de cortesía ni se pone a la venta', async () => {
    const s = await setup('facial-offer');
    const enable = () =>
      http()
        .put(`/admin/tenants/${s.tenantId}/features`)
        .set(adminAuth)
        .send({ overrides: [{ feature: 'facial_access', enabled: true }] });
    const denied = await enable();
    expect(denied.status).toBe(400);
    expect(denied.body.code).toBe('feature_retired');

    const slug = `facial-${Date.now()}`;
    const addon = await http()
      .post('/admin/addons')
      .set(adminAuth)
      .send({ slug, name: 'Caras', priceMonthly: 5, feature: 'facial_access', isActive: true });
    expect(addon.status).toBe(400);
    expect(addon.body.code).toBe('feature_retired');

    const plan = await http()
      .post('/subscription-plans')
      .set(adminAuth)
      .send({
        slug,
        name: 'Con caras',
        priceMonthly: 29,
        priceYearly: 290,
        currency: 'EUR',
        features: {},
        tenantFeatures: ['facial_access'],
      });
    expect(plan.status).toBe(400);
    expect(plan.body.code).toBe('feature_retired');

    // Quien ya la tenía la conserva al guardar su ficha.
    await setTenantFeatureOverride(s.owner.slug, 'facial_access', true);
    const kept = await enable();
    expect(kept.status).toBe(200);
    expect(kept.body.effective).toContain('facial_access');
  });

  it('el script solo lista sin --apply y con él borra las fotos y revoca', async () => {
    const s = await setup('facial-delete');
    const key = () => `${s.tenantId}/customers/${s.customerId}/face/${crypto.randomUUID()}.jpg`;
    const [used, loose] = [key(), key()];
    const other = `${s.tenantId}/customers/${s.customerId}/dni.jpg`;
    for (const k of [used, loose, other]) {
      await files.putObject({ bucket: 'uploads', key: k, body: JPEG, contentType: 'image/jpeg' });
    }
    const credential = await admin.accessCredential.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        method: 'face',
        status: 'active',
        facePhotoKey: used,
      },
    });
    const read = () => admin.accessCredential.findUniqueOrThrow({ where: { id: credential.id } });

    const dry = await deleteFacePhotos(admin, files, { apply: false, tenantId: s.tenantId });
    expect(dry.photos).toEqual([used, loose].sort());
    expect(dry.credentials.map((c) => c.id)).toEqual([credential.id]);
    expect(await files.objectSize('uploads', used)).toBe(JPEG.length);
    expect((await read()).status).toBe('active');

    const report = await deleteFacePhotos(admin, files, { apply: true, tenantId: s.tenantId });
    expect(report.failed).toEqual([]);
    expect(await files.objectSize('uploads', used)).toBeNull();
    expect(await files.objectSize('uploads', loose)).toBeNull();
    expect(await files.objectSize('uploads', other)).toBe(JPEG.length);
    expect(await read()).toMatchObject({ status: 'revoked', facePhotoKey: null });
    await files.deleteObjects('uploads', [other]);

    const again = await deleteFacePhotos(admin, files, { apply: true, tenantId: s.tenantId });
    expect(again).toEqual({ photos: [], credentials: [], failed: [] });
  });
});
