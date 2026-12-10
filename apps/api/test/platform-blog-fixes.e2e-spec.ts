import { PrismaClient } from '@prisma/client';
import request from 'supertest';

import { BlogImagesCleanupService } from '../src/modules/blog/blog-images.cleanup';
import { FilesService } from '../src/modules/files/files.service';

import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  process.env.DATABASE_URL ??
  'postgresql://storageos:storageos@localhost:5432/storageos?schema=public';

/** Blog de TrasterOS: fallos de la revisión del editor y de la web. */
describe('Blog de TrasterOS: arreglos de la revisión (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let adminAuth: { Authorization: string };
  const stamp = Date.now().toString(36);
  const ids: string[] = [];
  const email = `novedades-${stamp}@e2e.local`;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupSuperAdmins();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const admin = await seedSuperAdmin('blogfixes');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await db.platformBlogPost.deleteMany({ where: { id: { in: ids } } });
    await db.platformContactMessage.deleteMany({ where: { email } });
    await db.platformLead.deleteMany({ where: { email } });
    await db.$disconnect();
    await app.close();
    await cleanupSuperAdmins();
  });

  async function create(body: Record<string, unknown>) {
    const res = await http()
      .post('/admin/platform/blog')
      .set(adminAuth)
      .send({ contentMarkdown: 'Texto de prueba.', ...body })
      .expect(201);
    ids.push(res.body.id);
    return res.body as {
      id: string;
      slug: string;
      updatedAt: string;
      publishedAt: string | null;
    };
  }

  const patch = (id: string, body: Record<string, unknown>) =>
    http().patch(`/admin/platform/blog/${id}`).set(adminAuth).send(body);

  const read = async (slug: string) =>
    (await http().get(`/platform-blog/${slug}`).expect(200)).body as {
      publishedAt: string;
      updatedAt: string;
    };

  it('la lista del panel no trae el texto; la ficha sí', async () => {
    const post = await create({ title: `Lista ${stamp}` });
    const list = await http().get('/admin/platform/blog').set(adminAuth).expect(200);
    const row = list.body.find((p: { id: string }) => p.id === post.id);
    expect(row.title).toBe(`Lista ${stamp}`);
    expect(row).not.toHaveProperty('contentMarkdown');
    const one = await http().get(`/admin/platform/blog/${post.id}`).set(adminAuth).expect(200);
    expect(one.body.contentMarkdown).toBe('Texto de prueba.');
  });

  it('no pisa una versión más nueva', async () => {
    const post = await create({ title: `Versiones ${stamp}` });
    const saved = await patch(post.id, {
      title: 'Primera',
      expectedUpdatedAt: post.updatedAt,
    }).expect(200);
    const stale = await patch(post.id, {
      title: 'Pisando',
      expectedUpdatedAt: post.updatedAt,
    }).expect(409);
    expect(stale.body.code).toBe('blog_post_changed');
    await patch(post.id, { title: 'Segunda', expectedUpdatedAt: saved.body.updatedAt }).expect(200);
    await patch(post.id, { expectedUpdatedAt: saved.body.updatedAt }).expect(400);
  });

  it('un borrador no rompe la redirección de otra entrada hasta que se publica', async () => {
    const post = await create({ title: `Origen ${stamp}`, isPublished: true });
    await patch(post.id, { slug: `${post.slug}-nueva` }).expect(200);
    const draft = await create({ title: 'Borrador', slug: post.slug });
    expect(draft.slug).toBe(post.slug);
    await http().get(`/platform-blog/${post.slug}/redirect`).expect(200);
    // Renombrar el borrador tampoco se la queda.
    await patch(draft.id, { slug: `${post.slug}-borrador` }).expect(200);
    expect((await http().get(`/platform-blog/${post.slug}/redirect`).expect(200)).body).toEqual({
      slug: `${post.slug}-nueva`,
    });
    await patch(draft.id, { slug: post.slug }).expect(200);
    await patch(draft.id, { isPublished: true }).expect(200);
    await http().get(`/platform-blog/${post.slug}/redirect`).expect(404);
    await http().get(`/platform-blog/${post.slug}`).expect(200);
  });

  it('la fecha de publicación se corrige y «actualizada» solo cambia con el texto', async () => {
    const post = await create({ title: `Fechas ${stamp}`, isPublished: true });
    const past = new Date(Date.now() - 40 * 86_400_000).toISOString();
    await patch(post.id, { publishedAt: past }).expect(200);
    expect(await read(post.slug)).toMatchObject({ publishedAt: past, updatedAt: past });
    await patch(post.id, { seoTitle: 'Solo Google', title: `Fechas ${stamp}` }).expect(200);
    expect((await read(post.slug)).updatedAt).toBe(past);
    await patch(post.id, { contentMarkdown: 'Texto corregido.' }).expect(200);
    expect(Date.parse((await read(post.slug)).updatedAt)).toBeGreaterThan(Date.parse(past));
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const res = await patch(post.id, { publishedAt: future }).expect(400);
    expect(res.body.code).toBe('published_at_in_future');
  });

  it('reprogramar quita la fecha de la publicación anterior', async () => {
    const post = await create({ title: `Reprogramar ${stamp}`, isPublished: true });
    await patch(post.id, { isPublished: false }).expect(200);
    const at = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const res = await patch(post.id, { publishAt: at }).expect(200);
    expect(res.body).toMatchObject({ publishAt: at, publishedAt: null });
  });

  it('no acepta una portada que no se ha llegado a subir', async () => {
    const post = await create({ title: `Portada ${stamp}` });
    await http()
      .put(`/admin/platform/blog/${post.id}/cover`)
      .set(adminAuth)
      .send({ coverImageKey: `platform/blog/${post.id}/no-existe.png` })
      .expect(400);
  });

  it('los clics de una misma conexión tienen tope y los robots no cuentan', async () => {
    const post = await create({ title: `Clics ${stamp}`, isPublished: true });
    await http()
      .post(`/platform-blog/${post.slug}/cta-click`)
      .set('User-Agent', 'Googlebot/2.1 (+http://www.google.com/bot.html)')
      .expect(204);
    for (let i = 0; i < 8; i++) {
      await http().post(`/platform-blog/${post.slug}/cta-click`).expect(204);
    }
    const clicks = await db.platformBlogCtaClick.aggregate({
      where: { postId: post.id },
      _sum: { clicks: true },
    });
    expect(clicks._sum.clicks).toBe(5);
  });

  it('«quiero novedades» queda guardado con su fecha', async () => {
    const post = await create({ title: `Novedades ${stamp}`, isPublished: true });
    await http()
      .post('/platform-contact')
      .send({
        kind: 'blog',
        postSlug: post.slug,
        name: 'Lectora',
        email,
        acceptPrivacy: true,
        acceptsMarketing: true,
      })
      .expect(204);
    const message = await db.platformContactMessage.findFirstOrThrow({ where: { email } });
    expect(message.marketingConsentAt).toBeInstanceOf(Date);
  });

  it('la limpieza solo borra las imágenes que no se usan en ningún sitio', async () => {
    const used = `platform/blog/images/${stamp}/usada.png`;
    const orphan = `platform/blog/images/${stamp}/huerfana.png`;
    await create({ title: `Imagen ${stamp}`, contentMarkdown: `![a](https://cdn.test/${used})` });
    const files = app.get(FilesService);
    // Solo estas dos: la limpieza real recorrería el almacén local entero.
    const list = jest.spyOn(files, 'listOlderThan').mockResolvedValue([used, orphan]);
    const remove = jest.spyOn(files, 'deleteObjects').mockResolvedValue();
    try {
      expect(await app.get(BlogImagesCleanupService).cleanupOrphans()).toBe(1);
      expect(remove).toHaveBeenCalledWith('public', [orphan]);
    } finally {
      list.mockRestore();
      remove.mockRestore();
    }
  });
});
