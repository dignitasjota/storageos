import { PrismaClient } from '@prisma/client';
import request from 'supertest';

import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  process.env.DATABASE_URL ??
  'postgresql://storageos:storageos@localhost:5432/storageos?schema=public';

/**
 * Blog de TrasterOS, PR 12 de SEO: al cambiar la dirección de una entrada
 * publicada, la antigua redirige a la nueva; el autor y las fechas se devuelven.
 */
describe('Blog de TrasterOS: redirección por dirección antigua (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let adminAuth: { Authorization: string };
  const stamp = Date.now().toString(36);
  const slugs: string[] = [];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupSuperAdmins();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const admin = await seedSuperAdmin('blogredir');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await db.platformBlogPost.deleteMany({ where: { slug: { in: slugs } } });
    await db.$disconnect();
    await app.close();
    await cleanupSuperAdmins();
  });

  async function createPublished(title: string, authorName?: string) {
    const created = await http()
      .post('/admin/platform/blog')
      .set(adminAuth)
      .send({
        title,
        contentMarkdown: 'Texto de prueba para la redirección.',
        isPublished: true,
        ...(authorName ? { authorName } : {}),
      })
      .expect(201);
    slugs.push(created.body.slug);
    return created.body as { id: string; slug: string };
  }

  it('al cambiar la dirección, la antigua redirige a la nueva y la nueva sirve la entrada', async () => {
    const post = await createPublished(`Redirección ${stamp}`, 'Equipo TrasterOS');
    const oldSlug = post.slug;
    expect((await http().get(`/platform-blog/${oldSlug}`).expect(200)).body).toMatchObject({
      authorName: 'Equipo TrasterOS',
    });

    const newSlug = `${oldSlug}-nueva`;
    await http()
      .patch(`/admin/platform/blog/${post.id}`)
      .set(adminAuth)
      .send({ slug: newSlug })
      .expect(200);
    slugs.push(newSlug);

    expect((await http().get(`/platform-blog/${oldSlug}/redirect`).expect(200)).body).toEqual({
      slug: newSlug,
    });
    await http().get(`/platform-blog/${newSlug}`).expect(200);
    // La dirección antigua ya no sirve la entrada: se redirige, no se duplica.
    await http().get(`/platform-blog/${oldSlug}`).expect(404);
  });

  it('una dirección antigua de una entrada despublicada no redirige (404)', async () => {
    const post = await createPublished(`Despublicada ${stamp}`);
    const newSlug = `${post.slug}-otra`;
    await http()
      .patch(`/admin/platform/blog/${post.id}`)
      .set(adminAuth)
      .send({ slug: newSlug, isPublished: false })
      .expect(200);
    slugs.push(newSlug);
    await http().get(`/platform-blog/${post.slug}/redirect`).expect(404);
    // Al volver a publicarla, la redirección funciona otra vez.
    await http()
      .patch(`/admin/platform/blog/${post.id}`)
      .set(adminAuth)
      .send({ isPublished: true })
      .expect(200);
    expect((await http().get(`/platform-blog/${post.slug}/redirect`).expect(200)).body).toEqual({
      slug: newSlug,
    });
  });

  it('una entrada nueva que toma una dirección antigua deja de redirigir a otra al publicarse', async () => {
    const post = await createPublished(`Tomada ${stamp}`);
    const oldSlug = post.slug;
    await http()
      .patch(`/admin/platform/blog/${post.id}`)
      .set(adminAuth)
      .send({ slug: `${oldSlug}-movida` })
      .expect(200);
    slugs.push(`${oldSlug}-movida`);
    await http().get(`/platform-blog/${oldSlug}/redirect`).expect(200);

    const taker = await http()
      .post('/admin/platform/blog')
      .set(adminAuth)
      .send({ title: 'Otra', slug: oldSlug, contentMarkdown: 'Otra entrada.' })
      .expect(201);
    slugs.push(taker.body.slug);
    expect(taker.body.slug).toBe(oldSlug);
    // En borrador todavía no: la dirección antigua se quedaría en un 404.
    await http().get(`/platform-blog/${oldSlug}/redirect`).expect(200);
    await http()
      .patch(`/admin/platform/blog/${taker.body.id}`)
      .set(adminAuth)
      .send({ isPublished: true })
      .expect(200);
    await http().get(`/platform-blog/${oldSlug}/redirect`).expect(404);
  });

  it('borrar la entrada destino borra sus redirecciones', async () => {
    const post = await createPublished(`Borrada ${stamp}`);
    const oldSlug = post.slug;
    const newSlug = `${oldSlug}-final`;
    await http()
      .patch(`/admin/platform/blog/${post.id}`)
      .set(adminAuth)
      .send({ slug: newSlug })
      .expect(200);
    slugs.push(newSlug);
    await http().get(`/platform-blog/${oldSlug}/redirect`).expect(200);
    await http().delete(`/admin/platform/blog/${post.id}`).set(adminAuth).expect(204);
    await http().get(`/platform-blog/${oldSlug}/redirect`).expect(404);
  });

  it('el listado público trae autor y fecha de actualización', async () => {
    const post = await createPublished(`Listado ${stamp}`, 'Ana Gestora');
    const list = (await http().get('/platform-blog').expect(200)).body as {
      slug: string;
      authorName: string | null;
      updatedAt: string;
      publishedAt: string;
    }[];
    const item = list.find((p) => p.slug === post.slug);
    expect(item).toBeDefined();
    expect(item).toMatchObject({ authorName: 'Ana Gestora' });
    expect(typeof item?.updatedAt).toBe('string');
    expect(item?.publishedAt).toBeTruthy();
  });
});
