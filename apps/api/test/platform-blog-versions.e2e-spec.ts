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

const DAY = 86_400_000;

/** Blog de TrasterOS: comprobación antes de publicar, historial y cifras de Google. */
describe('Blog de TrasterOS: publicar, versiones y Google (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let adminAuth: { Authorization: string };
  const stamp = Date.now().toString(36);
  const ids: string[] = [];
  let projectId: string | null = null;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupSuperAdmins();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const admin = await seedSuperAdmin('blogversions');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    if (projectId) await db.seoProject.delete({ where: { id: projectId } });
    await db.platformBlogPost.deleteMany({ where: { id: { in: ids } } });
    await db.$disconnect();
    await app.close();
    await cleanupSuperAdmins();
  });

  const post = (body: Record<string, unknown>) =>
    http()
      .post('/admin/platform/blog')
      .set(adminAuth)
      .send({ contentMarkdown: 'Texto de prueba.', ...body });

  async function create(body: Record<string, unknown>) {
    const res = await post(body).expect(201);
    ids.push(res.body.id);
    return res.body as { id: string; slug: string; updatedAt: string };
  }

  const patch = (id: string, body: Record<string, unknown>) =>
    http().patch(`/admin/platform/blog/${id}`).set(adminAuth).send(body);

  const versions = async (id: string) =>
    (await http().get(`/admin/platform/blog/${id}/versions`).set(adminAuth).expect(200)).body as {
      id: string;
      title: string;
      wasPublished: boolean;
    }[];

  it('no publica ni programa algo que dejaría la página rota; el borrador sí se guarda', async () => {
    const hole = 'Ahorras [cifra] horas.';
    const res = await post({
      title: `Hueco ${stamp}`,
      contentMarkdown: hole,
      isPublished: true,
    }).expect(400);
    expect(res.body.code).toBe('blog_post_not_ready');
    expect(res.body.message).toContain('hueco');

    const draft = await create({ title: `Hueco ${stamp}`, contentMarkdown: hole });
    await patch(draft.id, { isPublished: true }).expect(400);
    await patch(draft.id, { publishAt: new Date(Date.now() + DAY).toISOString() }).expect(400);
    await patch(draft.id, { contentMarkdown: 'Ahorras muchas horas.', isPublished: true }).expect(
      200,
    );
    // Publicada: tampoco se puede estropear después.
    await patch(draft.id, { contentMarkdown: '[[boton: Sin destino]]' }).expect(400);
  });

  it('una entrada antigua con un hueco se puede seguir retocando en lo demás', async () => {
    const old = await create({ title: `Antigua ${stamp}` });
    await db.platformBlogPost.update({
      where: { id: old.id },
      data: { contentMarkdown: 'Queda [cifra].', isPublished: true, publishedAt: new Date() },
    });
    await patch(old.id, { seoTitle: 'Otro título', isPublished: true }).expect(200);
  });

  it('guarda cómo estaba antes de cada cambio y permite volver', async () => {
    const p = await create({ title: `Primera ${stamp}`, contentMarkdown: 'Uno.' });
    expect(await versions(p.id)).toEqual([]);
    await patch(p.id, { title: `Segunda ${stamp}`, contentMarkdown: 'Dos.' }).expect(200);
    // Publicar sin cambiar nada de lo escrito no crea versión.
    const published = await patch(p.id, { isPublished: true }).expect(200);
    const list = await versions(p.id);
    expect(list.map((v) => v.title)).toEqual([`Primera ${stamp}`]);

    const one = await http()
      .get(`/admin/platform/blog/${p.id}/versions/${list[0]!.id}`)
      .set(adminAuth)
      .expect(200);
    expect(one.body.contentMarkdown).toBe('Uno.');

    const restore = (expectedUpdatedAt: string) =>
      http()
        .post(`/admin/platform/blog/${p.id}/versions/${list[0]!.id}/restore`)
        .set(adminAuth)
        .send({ expectedUpdatedAt });
    expect((await restore(p.updatedAt).expect(409)).body.code).toBe('blog_post_changed');
    const restored = await restore(published.body.updatedAt).expect(200);
    expect(restored.body).toMatchObject({
      title: `Primera ${stamp}`,
      contentMarkdown: 'Uno.',
      slug: p.slug,
      isPublished: true,
    });
    const after = await versions(p.id);
    expect(after.map((v) => v.title)).toEqual([`Segunda ${stamp}`, `Primera ${stamp}`]);
    expect(after[0]!.wasPublished).toBe(true);

    // La versión de otra entrada no se abre desde esta.
    const other = await create({ title: `Otra ${stamp}` });
    await http()
      .get(`/admin/platform/blog/${other.id}/versions/${list[0]!.id}`)
      .set(adminAuth)
      .expect(404);
  });

  it('solo conserva las 30 últimas', async () => {
    const p = await create({ title: `Muchas ${stamp}`, contentMarkdown: 'v0' });
    for (let i = 1; i <= 32; i++) await patch(p.id, { contentMarkdown: `v${i}` }).expect(200);
    const list = await versions(p.id);
    expect(list).toHaveLength(30);
    expect(await db.platformBlogPostVersion.count({ where: { postId: p.id } })).toBe(30);
  });

  it('la limpieza no borra una imagen que solo está en una versión anterior', async () => {
    const files = app.get(FilesService);
    const key = `platform/blog/images/e2e-version-${stamp}.png`;
    await files.putObject({
      bucket: 'public',
      key,
      body: Buffer.from('89504e470d0a1a0a', 'hex'),
      contentType: 'image/png',
    });
    const p = await create({
      title: `Imagen ${stamp}`,
      contentMarkdown: `![foto](https://files.example/${key})`,
    });
    await patch(p.id, { contentMarkdown: 'Sin imagen.' }).expect(200);
    const cleanup = app.get(BlogImagesCleanupService);
    const later = new Date(Date.now() + 40 * DAY);
    await cleanup.cleanupOrphans(later);
    expect(await files.listOlderThan('public', key, later)).toContain(key);
    await db.platformBlogPostVersion.deleteMany({ where: { postId: p.id } });
    await cleanup.cleanupOrphans(later);
    expect(await files.listOlderThan('public', key, later)).not.toContain(key);
  });

  it('da las direcciones conocidas para comprobar enlaces', async () => {
    const draft = await create({ title: `Enlace borrador ${stamp}` });
    const live = await create({ title: `Enlace publicado ${stamp}`, isPublished: true });
    const res = await http().get('/admin/platform/blog/link-targets').set(adminAuth).expect(200);
    expect(res.body.published).toContain(`/blog/${live.slug}`);
    expect(res.body.unpublished).toContain(`/blog/${draft.slug}`);
  });

  it('enseña lo que dice Google de cada entrada, también con su dirección antigua', async () => {
    const p = await create({ title: `Google ${stamp}`, isPublished: true });
    const oldSlug = p.slug;
    const renamed = await patch(p.id, { slug: `google-nueva-${stamp}` }).expect(200);

    const get = async () =>
      (await http().get('/admin/platform/blog/search-stats?days=30').set(adminAuth).expect(200))
        .body;
    // Sin ningún proyecto marcado como la web de TrasterOS.
    expect((await get()).status).toBe('no_project');

    const until = new Date(
      `${new Date(Date.now() - 3 * DAY).toISOString().slice(0, 10)}T00:00:00Z`,
    );
    const project = await db.seoProject.create({
      data: {
        name: `Blog e2e ${stamp}`,
        platformConversions: true,
        domains: {
          create: {
            domain: `blog-${stamp}.example`,
            role: 'primary',
            gscProperty: `sc-domain:blog-${stamp}.example`,
          },
        },
      },
      include: { domains: true },
    });
    projectId = project.id;
    expect((await get()).status).toBe('no_data');

    const domainId = project.domains[0]!.id;
    await db.seoProjectDomain.update({ where: { id: domainId }, data: { dataUntil: until } });
    const page = (slug: string) => `https://trasteros.pro/blog/${slug}`;
    const row = (grain: string, slug: string, query: string, clicks: number, position: number) => ({
      domainId,
      grain,
      date: until,
      page: page(slug),
      query,
      clicks,
      impressions: 100,
      ctr: clicks / 100,
      position,
    });
    await db.seoGscMetric.createMany({
      data: [
        row('page', renamed.body.slug, '', 6, 4),
        row('page', oldSlug, '', 2, 8),
        row('query_page', renamed.body.slug, 'montar trasteros', 5, 3),
        row('query_page', oldSlug, 'montar trasteros', 1, 7),
        // Fuera del periodo: no cuenta.
        {
          ...row('page', renamed.body.slug, '', 99, 1),
          date: new Date(until.getTime() - 60 * DAY),
        },
      ],
    });
    const stats = await get();
    expect(stats.status).toBe('ok');
    expect(stats.posts.find((s: { postId: string }) => s.postId === p.id)).toEqual({
      postId: p.id,
      clicks: 8,
      impressions: 200,
      position: 6,
      queries: [{ query: 'montar trasteros', clicks: 6, impressions: 200, position: 5 }],
    });
  });

  it('exige sesión de super admin', async () => {
    await http().get('/admin/platform/blog/search-stats').expect(401);
    await http().get('/admin/platform/blog/link-targets').expect(401);
  });
});
