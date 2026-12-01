import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

/** Imagen para redes (Open Graph) de la web del tenant (SEO web F9). */
describe('Imagen para redes de la web del tenant (e2e)', () => {
  let app: INestApplication;
  const db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await db.$disconnect();
  });

  const http = () => request(app.getHttpServer());

  async function upload(auth: Record<string, string>, mimeType: string, body: Buffer) {
    const presign = await http()
      .post('/settings/tenant/branding/og-image-upload-url')
      .set(auth)
      .send({ mimeType });
    expect(presign.status).toBe(200);
    const put = await fetch(presign.body.uploadUrl as string, {
      method: 'PUT',
      headers: presign.body.requiredHeaders as Record<string, string>,
      body,
    });
    expect(put.status).toBe(200);
    return presign.body.key as string;
  }

  it('sube, sale en la web pública, rechaza ficheros falsos y se quita', async () => {
    const owner = await registerVerifiedUser(app, 'ogimage');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    // Sin imagen: la web usa la generada.
    const branding0 = await http().get('/settings/tenant/branding').set(auth);
    expect(branding0.body.ogImageUrl).toBeNull();

    const key = await upload(auth, 'image/jpeg', JPG);
    expect(key.startsWith(`${owner.tenantId}/og-image/`)).toBe(true);
    expect(key.endsWith('.jpg')).toBe(true);
    const changedAt = () =>
      db.tenant
        .findUniqueOrThrow({ where: { id: owner.tenantId }, select: { webContentUpdatedAt: true } })
        .then((t) => t.webContentUpdatedAt?.getTime() ?? 0);
    const before = await changedAt();
    const set = await http().put('/settings/tenant/branding/og-image').set(auth).send({ key });
    expect(set.status).toBe(200);
    expect(set.body.ogImageUrl).toContain(key);
    // Cambia la web: el sitemap debe llevar la fecha nueva (M11).
    expect(await changedAt()).toBeGreaterThan(before);

    // PNG también vale; la anterior se sustituye.
    const pngKey = await upload(auth, 'image/png', PNG);
    const setPng = await http()
      .put('/settings/tenant/branding/og-image')
      .set(auth)
      .send({ key: pngKey });
    expect(setPng.status).toBe(200);
    expect(setPng.body.ogImageUrl).toContain(pngKey);
    expect(setPng.body.ogImageUrl).not.toContain(key);
    // La web pública la recibe (todos los planes, como el favicon).
    const landing = await http().get(`/public/landing/${owner.slug}`).expect(200);
    expect(landing.body.ogImageUrl).toContain(pngKey);

    // Un fichero que no es una imagen se rechaza aunque se pidiera como JPG.
    const fake = await upload(auth, 'image/jpeg', Buffer.from('<html><script>x</script>'));
    const bad = await http()
      .put('/settings/tenant/branding/og-image')
      .set(auth)
      .send({ key: fake });
    expect(bad.status).toBe(400);

    // La clave tiene que ser del propio tenant y de su carpeta.
    const other = await registerVerifiedUser(app, 'ogimage-b');
    const foreign = await http()
      .put('/settings/tenant/branding/og-image')
      .set({ Authorization: `Bearer ${other.accessToken}` })
      .send({ key: pngKey });
    expect(foreign.status).toBe(400);
    expect(foreign.body.code).toBe('invalid_og_image_key');

    // SVG y WebP no se admiten.
    for (const mimeType of ['image/svg+xml', 'image/webp']) {
      await http()
        .post('/settings/tenant/branding/og-image-upload-url')
        .set(auth)
        .send({ mimeType })
        .expect(400);
    }

    // Quitar.
    const removed = await http()
      .put('/settings/tenant/branding/og-image')
      .set(auth)
      .send({ key: null });
    expect(removed.status).toBe(200);
    expect(removed.body.ogImageUrl).toBeNull();
    const landing2 = await http().get(`/public/landing/${owner.slug}`).expect(200);
    expect(landing2.body.ogImageUrl).toBeNull();
  });

  it('sin sesión no se puede pedir la subida', async () => {
    await http()
      .post('/settings/tenant/branding/og-image-upload-url')
      .send({ mimeType: 'image/png' })
      .expect(401);
  });
});
