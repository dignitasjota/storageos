import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

describe('Blog del tenant (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('sin la feature web_premium, el CRUD del blog da 403', async () => {
    const owner = await registerVerifiedUser(app, 'blog-off');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    const list = await request(app.getHttpServer()).get('/blog-posts').set(auth);
    expect(list.status).toBe(403);
    const create = await request(app.getHttpServer())
      .post('/blog-posts')
      .set(auth)
      .send({ title: 'X', contentMarkdown: 'Y' });
    expect(create.status).toBe(403);
  });

  it('CRUD completo: slug autogenerado con dedupe, publishedAt, portada y borrado', async () => {
    const owner = await registerVerifiedUser(app, 'blog-crud');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    // Crear sin isPublished -> borrador (isPublished false, publishedAt null).
    const draft = await request(app.getHttpServer()).post('/blog-posts').set(auth).send({
      title: 'Cómo organizar tu trastero',
      excerpt: 'Trucos prácticos para aprovechar el espacio.',
      contentMarkdown: '## Introducción\n\nAlgunos **consejos** útiles.',
    });
    expect(draft.status).toBe(201);
    expect(draft.body.slug).toBe('como-organizar-tu-trastero');
    expect(draft.body.isPublished).toBe(false);
    expect(draft.body.publishedAt).toBeNull();
    expect(draft.body.coverImageUrl).toBeNull();
    const id = draft.body.id as string;

    // Slug duplicado (mismo título) -> dedupe con sufijo.
    const dup = await request(app.getHttpServer())
      .post('/blog-posts')
      .set(auth)
      .send({ title: 'Cómo organizar tu trastero', contentMarkdown: 'Otro contenido.' });
    expect(dup.status).toBe(201);
    expect(dup.body.slug).toBe('como-organizar-tu-trastero-2');
    const dupId = dup.body.id as string;

    // Listado: el staff ve ambos (publicado o no).
    const list = await request(app.getHttpServer()).get('/blog-posts').set(auth);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(2);

    // Publicar por primera vez -> fija publishedAt.
    const published = await request(app.getHttpServer())
      .patch(`/blog-posts/${id}`)
      .set(auth)
      .send({ isPublished: true });
    expect(published.status).toBe(200);
    expect(published.body.isPublished).toBe(true);
    expect(published.body.publishedAt).not.toBeNull();
    const firstPublishedAt = published.body.publishedAt as string;

    // Despublicar y volver a publicar -> NO pisa la fecha original.
    await request(app.getHttpServer())
      .patch(`/blog-posts/${id}`)
      .set(auth)
      .send({ isPublished: false })
      .expect(200);
    const republished = await request(app.getHttpServer())
      .patch(`/blog-posts/${id}`)
      .set(auth)
      .send({ isPublished: true });
    expect(republished.body.publishedAt).toBe(firstPublishedAt);

    // Portada: pedir URL firmada + confirmar por key.
    const uploadReq = await request(app.getHttpServer())
      .post(`/blog-posts/${id}/cover/upload-url`)
      .set(auth)
      .send({ mimeType: 'image/png', sizeBytes: 1000 });
    expect(uploadReq.status).toBe(200);
    expect(uploadReq.body.key).toMatch(new RegExp(`^${owner.tenantId}/blog/${id}/`));
    expect(uploadReq.body.requiredHeaders).toEqual({ 'Content-Type': 'image/png' });
    // La portada se confirma una vez subida (cabecera PNG real).
    const put = await fetch(uploadReq.body.uploadUrl as string, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
    });
    expect(put.ok).toBe(true);

    const setCover = await request(app.getHttpServer())
      .put(`/blog-posts/${id}/cover`)
      .set(auth)
      .send({ coverImageKey: uploadReq.body.key });
    expect(setCover.status).toBe(200);
    expect(setCover.body.coverImageUrl).toContain(uploadReq.body.key);

    // Key ajena (de otro post) -> 404 (mismo patrón que facilities.setImages).
    const foreignCover = await request(app.getHttpServer())
      .put(`/blog-posts/${id}/cover`)
      .set(auth)
      .send({ coverImageKey: `${owner.tenantId}/blog/${dupId}/x.png` });
    expect(foreignCover.status).toBe(404);

    // Detalle por id.
    const detail = await request(app.getHttpServer()).get(`/blog-posts/${id}`).set(auth);
    expect(detail.status).toBe(200);
    expect(detail.body.title).toBe('Cómo organizar tu trastero');

    // Borrar.
    await request(app.getHttpServer()).delete(`/blog-posts/${id}`).set(auth).expect(204);
    const afterDelete = await request(app.getHttpServer()).get(`/blog-posts/${id}`).set(auth);
    expect(afterDelete.status).toBe(404);

    // id inexistente -> 404.
    const ghost = await request(app.getHttpServer())
      .get('/blog-posts/00000000-0000-0000-0000-000000000000')
      .set(auth);
    expect(ghost.status).toBe(404);
  });

  it('autor y categorías: se guardan, se limpian y salen en la web pública', async () => {
    const owner = await registerVerifiedUser(app, 'blog-meta');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    // Más de 3 categorías → 400 (el panel lo avisa antes; el servidor lo garantiza).
    const tooMany = await request(app.getHttpServer())
      .post('/blog-posts')
      .set(auth)
      .send({ title: 'Con cuatro', contentMarkdown: 'Texto', categories: ['a', 'b', 'c', 'd'] });
    expect(tooMany.status).toBe(400);

    // Sin autor ni categorías: null y [] (la web no enseña nada).
    const bare = await request(app.getHttpServer())
      .post('/blog-posts')
      .set(auth)
      .send({ title: 'Sin autor', contentMarkdown: 'Texto' });
    expect(bare.status).toBe(201);
    expect(bare.body.authorName).toBeNull();
    expect(bare.body.categories).toEqual([]);

    // Con autor y categorías repetidas: se limpian y se conserva el orden.
    const created = await request(app.getHttpServer())
      .post('/blog-posts')
      .set(auth)
      .send({
        title: 'Con autor',
        contentMarkdown: '# Título\n\nTexto',
        authorName: '  Ana Ruiz ',
        categories: ['Precios', 'precios', ' Consejos '],
        isPublished: true,
      });
    expect(created.status).toBe(201);
    expect(created.body.authorName).toBe('Ana Ruiz');
    expect(created.body.categories).toEqual(['Precios', 'Consejos']);

    // Editar: vaciar el autor y cambiar categorías.
    const edited = await request(app.getHttpServer())
      .patch(`/blog-posts/${created.body.id as string}`)
      .set(auth)
      .send({ authorName: '', categories: ['Guías'] });
    expect(edited.status).toBe(200);
    expect(edited.body.authorName).toBeNull();
    expect(edited.body.categories).toEqual(['Guías']);

    // La web pública trae los mismos datos y la zona horaria del negocio.
    const list = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}/blog`);
    expect(list.status).toBe(200);
    expect(list.body.timezone).toBeTruthy();
    const summary = (list.body.posts as { slug: string; categories: string[] }[]).find(
      (p) => p.slug === 'con-autor',
    );
    expect(summary?.categories).toEqual(['Guías']);

    const detail = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/blog/con-autor`,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.post.authorName).toBeNull();
    expect(detail.body.post.categories).toEqual(['Guías']);
    expect(detail.body.timezone).toBe(list.body.timezone);
  });

  it('exige sesión', async () => {
    const res = await request(app.getHttpServer()).get('/blog-posts');
    expect(res.status).toBe(401);
  });
});
