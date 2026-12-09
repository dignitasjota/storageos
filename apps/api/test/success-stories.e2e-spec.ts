import { PrismaClient } from '@prisma/client';
import request from 'supertest';

import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  process.env.DATABASE_URL ??
  'postgresql://storageos:storageos@localhost:5432/storageos?schema=public';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

/** Bloque completo de ejemplo (sin huecos ni imágenes). */
function fullBlock(key: string, extra: Record<string, unknown> = {}) {
  return {
    key,
    enabled: true,
    title: `Título ${key}`,
    challenge: 'El reto del centro.',
    solution: 'Cómo lo resuelve TrasterOS.',
    result: 'El resultado.',
    images: [],
    metric: null,
    featureSlug: null,
    timeRows: [],
    ...extra,
  };
}

/**
 * Casos de éxito de trasteros.pro: panel admin (permisos, dirección, avisos de
 * publicación, imágenes y vista previa), páginas públicas, formulario propio
 * que entra en Leads y el borrador de GUÁRDALO que trae la migración.
 */
describe('Casos de éxito de la web de TrasterOS (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let adminAuth: { Authorization: string };
  let supportAuth: { Authorization: string };
  let salesAuth: { Authorization: string };
  const stamp = Date.now().toString(36);
  const ids: string[] = [];
  const emails: string[] = [];
  const http = () => request(app.getHttpServer());

  async function login(email: string, password: string) {
    const res = await http().post('/admin/auth/login').send({ email, password }).expect(200);
    return { Authorization: `Bearer ${res.body.accessToken as string}` };
  }

  async function createStory(name: string, extra: Record<string, unknown> = {}) {
    const res = await http()
      .post('/admin/platform/success-stories')
      .set(adminAuth)
      .send({ name, ...extra })
      .expect(201);
    ids.push(res.body.id as string);
    return res.body as { id: string; slug: string; blocks: { key: string; enabled: boolean }[] };
  }

  async function uploadImage(id: string): Promise<string> {
    const presign = await http()
      .post(`/admin/platform/success-stories/${id}/images/upload-url`)
      .set(adminAuth)
      .send({ mimeType: 'image/jpeg', sizeBytes: JPEG.length, fileName: 'fachada del centro' })
      .expect(200);
    expect(presign.body.key).toMatch(
      new RegExp(`^platform/success-stories/${id}/[0-9a-f]{8}/fachada-del-centro\\.jpg$`),
    );
    const put = await fetch(presign.body.uploadUrl as string, {
      method: 'PUT',
      headers: presign.body.requiredHeaders as Record<string, string>,
      body: JPEG,
    });
    expect(put.status).toBe(200);
    return presign.body.key as string;
  }

  beforeAll(async () => {
    await cleanupSuperAdmins();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.platformWebsite.deleteMany();
    app = await createTestApp();
    const admin = await seedSuperAdmin('casos');
    adminAuth = await login(admin.email, admin.password);
    const support = await seedSuperAdmin('casos-soporte');
    await db.superAdmin.update({ where: { id: support.id }, data: { role: 'support' } });
    supportAuth = await login(support.email, support.password);
    const sales = await seedSuperAdmin('casos-comercial');
    await db.superAdmin.update({
      where: { id: sales.id },
      data: { role: 'sales', salesTwoFactorExempt: true },
    });
    salesAuth = await login(sales.email, sales.password);
  });

  afterAll(async () => {
    await db.platformLead.deleteMany({ where: { email: { in: emails } } });
    await db.platformContactMessage.deleteMany({ where: { email: { in: emails } } });
    await db.platformSuccessStory.deleteMany({ where: { id: { in: ids } } });
    await db.platformWebsite.deleteMany();
    await db.$disconnect();
    await app.close();
    await cleanupSuperAdmins();
  });

  it('el borrador de GUÁRDALO viene con la migración y no se publica con los huecos de cifras', async () => {
    const list = await http().get('/admin/platform/success-stories').set(adminAuth).expect(200);
    const guardalo = (list.body as { slug: string; id: string; isPublished: boolean }[]).find(
      (s) => s.slug === 'guardalobox',
    );
    expect(guardalo).toMatchObject({ isPublished: false });
    const detail = await http()
      .get(`/admin/platform/success-stories/${guardalo!.id}`)
      .set(adminAuth)
      .expect(200);
    expect(detail.body).toMatchObject({
      name: 'GUÁRDALO',
      websiteUrl: 'https://guardalobox.es',
      location: null,
      unitsCount: null,
    });
    expect(detail.body.blocks).toHaveLength(7);
    // Sin publicar: no está en la web.
    await http().get('/platform-success-stories/guardalobox').expect(404);
    const publish = await http()
      .patch(`/admin/platform/success-stories/${guardalo!.id}`)
      .set(adminAuth)
      .send({ isPublished: true })
      .expect(400);
    expect(publish.body.code).toBe('story_not_ready');
    const codes = (publish.body.details.issues as { code: string }[]).map((i) => i.code);
    expect(codes).toContain('placeholder');
  });

  it('permisos: soporte lee y no escribe; el comercial no entra', async () => {
    const story = await createStory(`Permisos ${stamp}`);
    expect(story.blocks.map((b) => b.key)).toEqual([
      'centro',
      'reservas',
      'accesos',
      'facturas',
      'impagos',
      'ocupacion',
      'tiempo',
    ]);
    expect(story.blocks.every((b) => !b.enabled)).toBe(true);

    await http().get('/admin/platform/success-stories').set(supportAuth).expect(200);
    await http().get(`/admin/platform/success-stories/${story.id}`).set(supportAuth).expect(200);
    await http()
      .post(`/admin/platform/success-stories/${story.id}/preview`)
      .set(supportAuth)
      .expect(200);
    await http()
      .post('/admin/platform/success-stories')
      .set(supportAuth)
      .send({ name: 'No' })
      .expect(403);
    await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(supportAuth)
      .send({ name: 'Otro' })
      .expect(403);
    await http().delete(`/admin/platform/success-stories/${story.id}`).set(supportAuth).expect(403);

    const sales = await http().get('/admin/platform/success-stories').set(salesAuth).expect(403);
    expect(sales.body.code).toBe('sales_not_allowed');

    await http().get('/admin/platform/success-stories').expect(401);
    await http().delete(`/admin/platform/success-stories/${story.id}`).set(adminAuth).expect(204);
    await http().get(`/admin/platform/success-stories/${story.id}`).set(adminAuth).expect(404);
  });

  it('dirección repetida 409; al cambiarla, la antigua redirige (308 en la web)', async () => {
    const a = await createStory(`Centro Norte ${stamp}`);
    expect(a.slug).toBe(`centro-norte-${stamp}`);
    const dup = await http()
      .post('/admin/platform/success-stories')
      .set(adminAuth)
      .send({ name: 'Otro', slug: a.slug })
      .expect(409);
    expect(dup.body.code).toBe('slug_taken');
    const b = await createStory(`Centro Sur ${stamp}`);
    await http()
      .patch(`/admin/platform/success-stories/${b.id}`)
      .set(adminAuth)
      .send({ slug: a.slug })
      .expect(409);

    // Publicado con un bloque completo y la dirección cambiada.
    const newSlug = `${a.slug}-nuevo`;
    await http()
      .patch(`/admin/platform/success-stories/${a.id}`)
      .set(adminAuth)
      .send({ blocks: [fullBlock('reservas')], isPublished: true })
      .expect(200);
    await http()
      .patch(`/admin/platform/success-stories/${a.id}`)
      .set(adminAuth)
      .send({ slug: newSlug })
      .expect(200);
    expect(
      (await http().get(`/platform-success-stories/${a.slug}/redirect`).expect(200)).body,
    ).toEqual({ slug: newSlug });
    await http().get(`/platform-success-stories/${a.slug}`).expect(404);
    await http().get(`/platform-success-stories/${newSlug}`).expect(200);

    // Despublicado: la dirección antigua ya no redirige.
    await http()
      .patch(`/admin/platform/success-stories/${a.id}`)
      .set(adminAuth)
      .send({ isPublished: false })
      .expect(200);
    await http().get(`/platform-success-stories/${a.slug}/redirect`).expect(404);
  });

  it('avisos al publicar: hueco de cifra, imagen sin texto alternativo, y la imagen ajena', async () => {
    const story = await createStory(`Avisos ${stamp}`);
    const hole = fullBlock('reservas', {
      metric: { value: '[cifra]', label: 'de las altas por la reserva online' },
    });
    const res = await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({ blocks: [hole], isPublished: true })
      .expect(400);
    expect(res.body.details.issues).toEqual([
      expect.objectContaining({ code: 'placeholder', blockKey: 'reservas' }),
    ]);

    // Imagen ajena al caso: no se acepta.
    await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({
        blocks: [
          fullBlock('reservas', {
            images: [{ key: 'platform/blog/images/x/y.jpg', alt: 'a', caption: '' }],
          }),
        ],
      })
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('invalid_image_key'));
    // Una que no se ha subido tampoco.
    await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({ coverImageKey: `platform/success-stories/${story.id}/nada/no.jpg` })
      .expect(400);

    // Imagen subida de verdad pero sin texto alternativo: se guarda en borrador, no se publica.
    const key = await uploadImage(story.id);
    const saved = await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({ blocks: [fullBlock('reservas', { images: [{ key, alt: '', caption: 'Pie' }] })] })
      .expect(200);
    expect(saved.body.blocks[0].images[0]).toMatchObject({ key, alt: '', caption: 'Pie' });
    expect(saved.body.blocks[0].images[0].url).toContain(key);
    const noAlt = await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({ isPublished: true })
      .expect(400);
    expect(noAlt.body.details.issues).toEqual([
      expect.objectContaining({ code: 'image_without_alt', blockKey: 'reservas' }),
    ]);

    // Con texto alternativo, la misma imagen de portada y los datos, se publica.
    const published = await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({
        blocks: [
          fullBlock('reservas', { images: [{ key, alt: 'Fachada', caption: 'Pie' }] }),
          { ...hole, key: 'impagos', enabled: false },
        ],
        isPublished: true,
      })
      .expect(200);
    expect(published.body).toMatchObject({ isPublished: true });
    expect(published.body.publishedAt).toBeTruthy();

    // Ya publicado: activar el bloque con el hueco no se puede guardar.
    await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({
        blocks: [
          fullBlock('reservas', { images: [{ key, alt: 'Fachada', caption: 'Pie' }] }),
          { ...hole, key: 'impagos' },
        ],
      })
      .expect(400);

    // La web solo ve los bloques activos.
    const pub = await http().get(`/platform-success-stories/${story.slug}`).expect(200);
    expect(pub.body.blocks.map((b: { key: string }) => b.key)).toEqual(['reservas']);
    expect(pub.body.blocks[0].images[0]).toMatchObject({ alt: 'Fachada' });
  });

  it('vista previa firmada de un borrador; las páginas públicas solo enseñan lo publicado', async () => {
    const draft = await createStory(`Borrador ${stamp}`, {
      summary: 'Un centro en borrador.',
      blocks: [fullBlock('centro')],
    });
    await http().get(`/platform-success-stories/${draft.slug}`).expect(404);
    const link = await http()
      .post(`/admin/platform/success-stories/${draft.id}/preview`)
      .set(adminAuth)
      .expect(200);
    const url = new URL(link.body.url as string);
    expect(url.pathname).toBe(`/casos-de-exito/${draft.slug}`);
    const token = url.searchParams.get('preview')!;
    const preview = await http()
      .get(`/platform-success-stories/preview/${encodeURIComponent(token)}`)
      .expect(200);
    expect(preview.body).toMatchObject({
      slug: draft.slug,
      preview: true,
      previewState: 'draft',
      summary: 'Un centro en borrador.',
    });
    await http().get('/platform-success-stories/preview/no-vale').expect(404);
    await http().get(`/platform-success-stories/preview/${token}x`).expect(404);

    // Listado (y mapa del sitio): solo los publicados, con su fecha de cambio.
    const list = await http().get('/platform-success-stories').expect(200);
    const slugs = (list.body as { slug: string }[]).map((s) => s.slug);
    expect(slugs).not.toContain(draft.slug);
    expect(slugs).not.toContain('guardalobox');
    for (const s of list.body as { updatedAt: string; publishedAt: string }[]) {
      expect(new Date(s.updatedAt).getTime()).not.toBeNaN();
    }
  });

  it('formulario del caso: entra en Leads con su origen y avisa al super admin', async () => {
    const story = await createStory(`Formulario ${stamp}`, { blocks: [fullBlock('tiempo')] });
    await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({ isPublished: true })
      .expect(200);
    const email = `caso-${stamp}@e2e.local`;
    emails.push(email);
    const base = {
      kind: 'success_story',
      name: 'Laura Centro',
      email,
      units: 'De 50 a 200',
      acceptPrivacy: true,
    };
    // Privacidad obligatoria y caso obligatorio.
    await http()
      .post('/platform-contact')
      .send({ ...base, storySlug: story.slug, acceptPrivacy: false })
      .expect(400);
    await http().post('/platform-contact').send(base).expect(400);
    // Un caso que no está publicado no recibe formularios.
    const draft = await createStory(`Sin publicar ${stamp}`);
    await http()
      .post('/platform-contact')
      .send({ ...base, storySlug: draft.slug })
      .expect(404);
    // Un bot que rellena el campo oculto: 204 sin guardar nada.
    const botEmail = `bot-${stamp}@e2e.local`;
    emails.push(botEmail);
    await http()
      .post('/platform-contact')
      .send({ ...base, email: botEmail, storySlug: story.slug, hp: 'spam' })
      .expect(204);
    expect(await db.platformContactMessage.count({ where: { email: botEmail } })).toBe(0);

    const before = new Date();
    await http()
      .post('/platform-contact')
      .send({
        ...base,
        storySlug: story.slug,
        phone: '600222333',
        message: 'Tengo un local con 80 trasteros.',
      })
      .expect(204);
    const msg = await db.platformContactMessage.findFirstOrThrow({ where: { email } });
    expect(msg).toMatchObject({
      kind: 'success_story',
      utmCampaign: `caso-${story.slug}`,
      landingPath: `/casos-de-exito/${story.slug}`,
      phone: '600222333',
      units: 'De 50 a 200',
    });
    expect(msg.message).toContain(`«Formulario ${stamp}»`);
    expect(msg.message).toContain('Tengo un local con 80 trasteros.');
    const lead = await db.platformLead.findFirstOrThrow({ where: { email } });
    expect(lead).toMatchObject({
      source: 'success_story',
      status: 'new',
      contactName: 'Laura Centro',
      utmCampaign: `caso-${story.slug}`,
    });
    const notice = await db.superAdminNotification.findFirst({
      where: { type: 'platform_contact.received', createdAt: { gte: before } },
      orderBy: { createdAt: 'desc' },
    });
    expect(notice?.title).toBe('Contacto desde un caso de éxito: Laura Centro');
  });
});
