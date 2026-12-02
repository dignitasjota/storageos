import { PrismaClient } from '@prisma/client';
import request from 'supertest';

import { BlogScheduleService } from '../src/modules/blog/blog-schedule.service';

import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  process.env.DATABASE_URL ??
  'postgresql://storageos:storageos@localhost:5432/storageos?schema=public';

/**
 * Blog de TrasterOS (F4 del plan de SEO): categorías, publicación programada y
 * vista previa del borrador con enlace firmado.
 */
describe('Blog de TrasterOS: categorías, programación y vista previa (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let adminAuth: { Authorization: string };
  const stamp = Date.now().toString(36);
  const ids: string[] = [];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupSuperAdmins();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const admin = await seedSuperAdmin('blogfeat');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await db.platformBlogPost.deleteMany({ where: { id: { in: ids } } });
    await db.$disconnect();
    await app.close();
    await cleanupSuperAdmins();
  });

  async function create(body: Record<string, unknown>, status = 201) {
    const res = await http()
      .post('/admin/platform/blog')
      .set(adminAuth)
      .send({ contentMarkdown: 'Texto de prueba.', ...body })
      .expect(status);
    if (res.body?.id) ids.push(res.body.id);
    return res.body as {
      id: string;
      slug: string;
      categories: string[];
      isPublished: boolean;
      publishAt: string | null;
      publishedAt: string | null;
    };
  }

  it('guarda las categorías limpias y las devuelve en la web pública', async () => {
    const post = await create({
      title: `Categorías ${stamp}`,
      categories: [' Impagos ', 'impagos', 'Gestión'],
      isPublished: true,
    });
    expect(post.categories).toEqual(['Impagos', 'Gestión']);
    const pub = await http().get(`/platform-blog/${post.slug}`).expect(200);
    expect(pub.body.categories).toEqual(['Impagos', 'Gestión']);
    const list = await http().get('/platform-blog').expect(200);
    expect(
      (list.body as { slug: string; categories: string[] }[]).find((p) => p.slug === post.slug)
        ?.categories,
    ).toEqual(['Impagos', 'Gestión']);
    await create({ title: `Demasiadas ${stamp}`, categories: ['a', 'b', 'c', 'd'] }, 400);
  });

  it('una entrada programada sigue en borrador y se publica al llegar la hora', async () => {
    // Fecha pasada: 400.
    await create(
      { title: `Pasada ${stamp}`, publishAt: new Date(Date.now() - 60_000).toISOString() },
      400,
    );
    const at = new Date(Date.now() + 10 * 60_000).toISOString();
    const post = await create({ title: `Programada ${stamp}`, publishAt: at, isPublished: true });
    expect(post.isPublished).toBe(false);
    expect(post.publishAt).toBe(at);
    await http().get(`/platform-blog/${post.slug}`).expect(404);

    const schedule = app.get(BlogScheduleService);
    // Antes de la hora no se publica.
    expect((await schedule.publishDuePlatform(new Date())).published).toBe(0);
    const after = new Date(Date.now() + 11 * 60_000);
    expect((await schedule.publishDuePlatform(after)).published).toBeGreaterThanOrEqual(1);

    const pub = await http().get(`/platform-blog/${post.slug}`).expect(200);
    expect(pub.body.publishedAt).toBe(at);
    const row = await db.platformBlogPost.findUniqueOrThrow({ where: { id: post.id } });
    expect(row.publishAt).toBeNull();
    // Programar una ya publicada: 400.
    await http()
      .patch(`/admin/platform/blog/${post.id}`)
      .set(adminAuth)
      .send({ publishAt: new Date(Date.now() + 3_600_000).toISOString() })
      .expect(400);
  });

  it('cancelar la programación la deja en borrador', async () => {
    const post = await create({
      title: `Cancelada ${stamp}`,
      publishAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const res = await http()
      .patch(`/admin/platform/blog/${post.id}`)
      .set(adminAuth)
      .send({ publishAt: null })
      .expect(200);
    expect(res.body.publishAt).toBeNull();
    expect(res.body.isPublished).toBe(false);
  });

  it('la vista previa abre un borrador con el enlace firmado y no sin él', async () => {
    const post = await create({ title: `Borrador ${stamp}`, categories: ['Guías'] });
    await http().get(`/platform-blog/${post.slug}`).expect(404);

    const link = await http()
      .post(`/admin/platform/blog/${post.id}/preview`)
      .set(adminAuth)
      .expect(200);
    const url = new URL(link.body.url as string);
    expect(url.pathname).toBe(`/blog/${post.slug}`);
    const token = url.searchParams.get('preview')!;
    expect(new Date(link.body.expiresAt).getTime()).toBeGreaterThan(Date.now());

    const preview = await http()
      .get(`/platform-blog/preview/${encodeURIComponent(token)}`)
      .expect(200);
    expect(preview.body).toMatchObject({
      slug: post.slug,
      preview: true,
      previewState: 'draft',
      categories: ['Guías'],
    });

    // Un token manipulado no vale.
    await http()
      .get(`/platform-blog/preview/${encodeURIComponent(`${token}x`)}`)
      .expect(404);
    // Sin sesión de super admin no se pide el enlace.
    await http().post(`/admin/platform/blog/${post.id}/preview`).expect(401);
  });

  it('la vista previa de una entrada despublicada y reprogramada da la fecha nueva', async () => {
    const post = await create({ title: `Reprogramada ${stamp}`, isPublished: true });
    expect(post.publishedAt).not.toBeNull();
    await http()
      .patch(`/admin/platform/blog/${post.id}`)
      .set(adminAuth)
      .send({ isPublished: false })
      .expect(200);
    const at = new Date(Date.now() + 3 * 3_600_000).toISOString();
    await http()
      .patch(`/admin/platform/blog/${post.id}`)
      .set(adminAuth)
      .send({ publishAt: at })
      .expect(200);
    const link = await http()
      .post(`/admin/platform/blog/${post.id}/preview`)
      .set(adminAuth)
      .expect(200);
    const token = new URL(link.body.url as string).searchParams.get('preview')!;
    const preview = await http()
      .get(`/platform-blog/preview/${encodeURIComponent(token)}`)
      .expect(200);
    expect(preview.body.previewState).toBe('scheduled');
    expect(preview.body.publishedAt).toBe(at);
  });

  it('la web pública da la empresa de Facturación SaaS y la fecha de los ajustes', async () => {
    const before = await db.platformBillingSettings.findFirst();
    const row =
      before ?? (await db.platformBillingSettings.create({ data: { legalName: '', taxId: '' } }));
    try {
      await db.platformBillingSettings.update({
        where: { id: row.id },
        data: { legalName: '', address: null },
      });
      expect((await http().get('/platform-website').expect(200)).body.organization).toBeNull();

      await db.platformBillingSettings.update({
        where: { id: row.id },
        data: {
          legalName: 'Empresa de Prueba SL',
          address: 'Calle Mayor, 1',
          city: 'Valencia',
          postalCode: '46001',
          country: 'ES',
        },
      });
      const res = await http().get('/platform-website').expect(200);
      expect(res.body).toHaveProperty('updatedAt');
      expect(res.body.organization).toEqual({
        legalName: 'Empresa de Prueba SL',
        streetAddress: 'Calle Mayor, 1',
        postalCode: '46001',
        locality: 'Valencia',
        country: 'ES',
      });
    } finally {
      if (before) {
        await db.platformBillingSettings.update({
          where: { id: row.id },
          data: {
            legalName: before.legalName,
            address: before.address,
            city: before.city,
            postalCode: before.postalCode,
            country: before.country,
          },
        });
      } else {
        await db.platformBillingSettings.delete({ where: { id: row.id } });
      }
    }
    const plans = await http().get('/subscription-plans').expect(200);
    for (const p of plans.body as { updatedAt?: string }[]) {
      expect(typeof p.updatedAt).toBe('string');
    }
  });
});
