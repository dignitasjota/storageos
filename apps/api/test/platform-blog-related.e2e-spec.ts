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
 * Blog de TrasterOS: entradas relacionadas elegidas a mano (hasta 3, en su
 * orden, solo las publicadas); sin elegir, las 3 últimas publicadas.
 */
describe('Blog de TrasterOS: entradas relacionadas (e2e)', () => {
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
    const admin = await seedSuperAdmin('blogrel');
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

  async function create(title: string, isPublished = true) {
    const res = await http()
      .post('/admin/platform/blog')
      .set(adminAuth)
      .send({ title, contentMarkdown: 'Texto de prueba de relacionadas.', isPublished })
      .expect(201);
    ids.push(res.body.id);
    return res.body as { id: string; slug: string; relatedPostIds: string[] };
  }

  it('enseña las elegidas en su orden; sin elegir, las 3 últimas publicadas', async () => {
    const a = await create(`Relacionadas A ${stamp}`);
    const b = await create(`Relacionadas B ${stamp}`);
    const c = await create(`Relacionadas C ${stamp}`);
    const draft = await create(`Relacionadas borrador ${stamp}`, false);
    expect(a.relatedPostIds).toEqual([]);

    // Sin elegir: las 3 últimas publicadas (sin ella misma ni los borradores).
    const auto = await http().get(`/platform-blog/${a.slug}`).expect(200);
    const autoSlugs = (auto.body.related as { slug: string }[]).map((r) => r.slug);
    expect(autoSlugs.length).toBeLessThanOrEqual(3);
    expect(autoSlugs).not.toContain(a.slug);
    expect(autoSlugs).not.toContain(draft.slug);
    expect(autoSlugs.slice(0, 2)).toEqual([c.slug, b.slug]);

    // Elegidas: en su orden; el borrador se guarda pero no sale.
    const saved = await http()
      .patch(`/admin/platform/blog/${a.id}`)
      .set(adminAuth)
      .send({ relatedPostIds: [draft.id, b.id] })
      .expect(200);
    expect(saved.body.relatedPostIds).toEqual([draft.id, b.id]);
    const chosen = await http().get(`/platform-blog/${a.slug}`).expect(200);
    expect((chosen.body.related as { slug: string }[]).map((r) => r.slug)).toEqual([b.slug]);

    // Ninguna publicada de las elegidas → vuelven las últimas.
    await http()
      .patch(`/admin/platform/blog/${a.id}`)
      .set(adminAuth)
      .send({ relatedPostIds: [draft.id] })
      .expect(200);
    const fallback = await http().get(`/platform-blog/${a.slug}`).expect(200);
    expect((fallback.body.related as unknown[]).length).toBeGreaterThan(0);

    // Ella misma, no; más de 3, no.
    const self = await http()
      .patch(`/admin/platform/blog/${a.id}`)
      .set(adminAuth)
      .send({ relatedPostIds: [a.id] });
    expect(self.status).toBe(400);
    expect(self.body.code).toBe('related_post_self');
    await http()
      .patch(`/admin/platform/blog/${a.id}`)
      .set(adminAuth)
      .send({ relatedPostIds: [b.id, c.id, draft.id, b.id] })
      .expect(400);

    // Borrar una entrada la quita de las que la tenían como relacionada.
    await http()
      .patch(`/admin/platform/blog/${a.id}`)
      .set(adminAuth)
      .send({ relatedPostIds: [c.id, b.id] })
      .expect(200);
    await http().delete(`/admin/platform/blog/${c.id}`).set(adminAuth).expect(204);
    const after = await db.platformBlogPost.findUnique({ where: { id: a.id } });
    expect(after!.relatedPostIds).toEqual([b.id]);
  });
});
