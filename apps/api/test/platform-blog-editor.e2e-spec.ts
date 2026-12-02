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
 * Blog de trasteros.pro con el editor y las llamadas a la acción del blog de
 * los negocios: índice por entrada, cupones de la plataforma que valen,
 * ajustes de la tarjeta final y la barra del móvil, formulario corto de una
 * entrada (lead «Blog de TrasterOS»), clics y lo que trae cada entrada.
 */
describe('Blog de trasteros.pro: editor y llamadas a la acción (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let adminAuth: { Authorization: string };
  let supportAuth: { Authorization: string };
  const stamp = Date.now().toString(36);
  const slug = `guia-${stamp}`;
  const validCode = `BLOG${stamp}`.toUpperCase().slice(0, 30);
  const usedUpCode = `AGOTADO${stamp}`.toUpperCase().slice(0, 30);
  const emails: string[] = [];
  let postId = '';
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupSuperAdmins();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.platformWebsite.deleteMany();
    app = await createTestApp();
    const admin = await seedSuperAdmin('pbeditor');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
    const support = await seedSuperAdmin('pbsupport');
    await db.superAdmin.update({ where: { email: support.email }, data: { role: 'support' } });
    const supportLogin = await http()
      .post('/admin/auth/login')
      .send({ email: support.email, password: support.password });
    supportAuth = { Authorization: `Bearer ${supportLogin.body.accessToken}` };
    await db.platformCoupon.createMany({
      data: [
        { code: validCode, discountType: 'percentage', discountValue: 20, durationMonths: 3 },
        { code: usedUpCode, discountType: 'fixed', discountValue: 10, maxUses: 1, usedCount: 1 },
      ],
    });
  });

  afterAll(async () => {
    await db.platformLead.deleteMany({ where: { email: { in: emails } } });
    await db.platformContactMessage.deleteMany({ where: { email: { in: emails } } });
    await db.platformBlogPost.deleteMany({ where: { slug } });
    await db.platformCoupon.deleteMany({ where: { code: { in: [validCode, usedUpCode] } } });
    await db.platformWebsite.deleteMany();
    await db.$disconnect();
    await app.close();
    await cleanupSuperAdmins();
  });

  it('crea la entrada con sus bloques y el índice; solo salen los cupones que valen', async () => {
    const content = [
      '## Primero',
      'Texto.',
      '## Segundo',
      `[[cupon: ${validCode}]]`,
      `[[cupon: ${usedUpCode}]]`,
      '[[cupon: NOEXISTE]]',
      '## Tercero',
      '[[alta: Empezar con Pro | pro]]',
      '[[planes]]',
      '[[formulario]]',
    ].join('\n');
    const created = await http()
      .post('/admin/platform/blog')
      .set(adminAuth)
      .send({ title: `Guía ${stamp}`, slug, contentMarkdown: content, showToc: false })
      .expect(201);
    postId = created.body.id;
    expect(created.body.showToc).toBe(false);
    await http()
      .patch(`/admin/platform/blog/${postId}`)
      .set(adminAuth)
      .send({ showToc: true, isPublished: true })
      .expect(200);

    const pub = await http().get(`/platform-blog/${slug}`).expect(200);
    expect(pub.body.showToc).toBe(true);
    expect(pub.body.coupons).toEqual([
      { code: validCode, summary: '20 % de descuento durante 3 meses' },
    ]);
    // Sin ajustes guardados: la tarjeta final al registro y sin barra del móvil.
    expect(pub.body.blogSettings).toMatchObject({
      endCta: { enabled: true, href: '/register' },
      mobileBar: false,
    });
    // La lectura no cuenta la sintaxis de los bloques.
    expect(pub.body.readingMinutes).toBe(1);
  });

  it('ajustes del blog: los lee soporte, los cambia el superadmin y la web los recibe', async () => {
    const settings = {
      endCta: {
        enabled: true,
        title: 'Mira los precios',
        text: '',
        buttonLabel: 'Ver precios',
        href: '/precios',
      },
      mobileBar: true,
    };
    await http().put('/admin/platform/blog/settings').set(supportAuth).send(settings).expect(403);
    await http()
      .put('/admin/platform/blog/settings')
      .set(adminAuth)
      .send({ ...settings, endCta: { ...settings.endCta, href: 'web:reservar' } })
      .expect(400);
    await http().put('/admin/platform/blog/settings').set(adminAuth).send(settings).expect(200);
    const read = await http().get('/admin/platform/blog/settings').set(supportAuth).expect(200);
    expect(read.body).toEqual(settings);
    const pub = await http().get(`/platform-blog/${slug}`).expect(200);
    expect(pub.body.blogSettings).toEqual(settings);
  });

  it('el formulario de una entrada entra en Leads con origen «blog» y la entrada como campaña', async () => {
    const email = `lector-${stamp}@e2e.local`;
    emails.push(email);
    await http()
      .post('/platform-contact')
      .send({ kind: 'blog', name: 'Lector', email, acceptPrivacy: true })
      .expect(400); // falta la entrada
    await http()
      .post('/platform-contact')
      .send({ kind: 'blog', postSlug: 'no-existe', name: 'Lector', email, acceptPrivacy: true })
      .expect(404);
    await http()
      .post('/platform-contact')
      .send({
        kind: 'blog',
        postSlug: slug,
        name: 'Lector Blog',
        email,
        company: 'Trasteros Lector',
        units: 'Menos de 50',
        acceptPrivacy: true,
        acceptsMarketing: true,
      })
      .expect(204);
    const lead = await db.platformLead.findFirstOrThrow({ where: { email } });
    expect(lead).toMatchObject({
      source: 'blog',
      utmSource: 'blog',
      utmMedium: 'cta',
      utmCampaign: `blog-${slug}`,
      companyName: 'Trasteros Lector',
    });
    expect(lead.message).toContain(`Guía ${stamp}`);
    expect(lead.message).toContain('Acepta recibir novedades y ofertas');
    const msg = await db.platformContactMessage.findFirstOrThrow({ where: { email } });
    expect(msg).toMatchObject({ kind: 'blog', landingPath: `/blog/${slug}` });
  });

  it('cuenta los clics y lo que trae cada entrada; un tenant que se registra desde ella es un alta', async () => {
    await http().post(`/platform-blog/${slug}/cta-click`).expect(204);
    await http().post(`/platform-blog/${slug}/cta-click`).expect(204);
    // Una entrada que no existe no cuenta (ni falla).
    await http().post('/platform-blog/no-existe/cta-click').expect(204);
    // Un registro que tiene la entrada como campaña.
    const tenant = await db.tenant.create({
      data: {
        name: `Alta blog ${stamp}`,
        slug: `alta-blog-${stamp}`,
        signupUtmCampaign: `blog-${slug}`,
      },
    });
    try {
      const stats = await http()
        .get('/admin/platform/blog/stats?days=30')
        .set(supportAuth)
        .expect(200);
      const row = stats.body.posts.find((p: { slug: string }) => p.slug === slug);
      expect(row).toMatchObject({ ctaClicks: 2, leads: 1, signups: 1 });
    } finally {
      await db.tenant.delete({ where: { id: tenant.id } });
    }
  });

  it('imágenes del texto: solo las de la plataforma y que existan', async () => {
    const up = await http()
      .post('/admin/platform/blog/images/upload-url')
      .set(adminAuth)
      .send({ mimeType: 'image/png', sizeBytes: 1000, fileName: 'Mi Foto.png' })
      .expect(200);
    expect(up.body.key).toMatch(/^platform\/blog\/images\/[0-9a-f]{8}\/mi-foto\.png$/);
    await http()
      .post('/admin/platform/blog/images/upload-url')
      .set(supportAuth)
      .send({ mimeType: 'image/png', sizeBytes: 1000 })
      .expect(403);
    await http()
      .post('/admin/platform/blog/images/confirm')
      .set(adminAuth)
      .send({ key: 'otro-tenant/blog/images/x.png' })
      .expect(400);
    // Se firmó la subida pero no se subió nada: no se da por buena.
    const missing = await http()
      .post('/admin/platform/blog/images/confirm')
      .set(adminAuth)
      .send({ key: up.body.key });
    expect(missing.status).toBeGreaterThanOrEqual(400);
  });
});
