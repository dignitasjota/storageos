import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

describe('Blog público de la landing (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('sin la feature web_premium, el blog público da 404', async () => {
    const owner = await registerVerifiedUser(app, 'blog-pub-off');

    const list = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}/blog`);
    expect(list.status).toBe(404);
    const detail = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/blog/cualquier-slug`,
    );
    expect(detail.status).toBe(404);
  });

  it('B15: `/Blog` (mayúscula) da 404 limpio, no 500 ni el listado del blog', async () => {
    const owner = await registerVerifiedUser(app, 'blog-pub-case');
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    // Express enruta sin distinguir mayúsculas: sin la comprobación literal
    // `/Blog` caía en la ruta del listado (y el web lo trataba como un local).
    const upper = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}/Blog`);
    expect(upper.status).toBe(404);
    expect(upper.body.posts).toBeUndefined();

    const mixed = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/Blog/una-entrada`,
    );
    expect(mixed.status).toBe(404);

    // La ruta exacta sigue respondiendo.
    const exact = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}/blog`);
    expect(exact.status).toBe(200);
    expect(Array.isArray(exact.body.posts)).toBe(true);
  });

  it('con la feature: solo se listan/sirven las entradas publicadas', async () => {
    const owner = await registerVerifiedUser(app, 'blog-pub-on');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    // Sin posts todavía -> lista vacía, 200 (no 404: la feature sí está disponible).
    const empty = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}/blog`);
    expect(empty.status).toBe(200);
    expect(empty.body.posts).toEqual([]);
    expect(empty.body.tenantName).toBeTruthy();
    expect(empty.body.webTemplate).toBe('default');
    // Sin locales todavía -> enlazado interno vacío.
    expect(empty.body.facilities).toEqual([]);

    // Enlazado interno del blog: local con trasteros disponibles -> aparece
    // con su precio más bajo (IVA incl.) en `facilities`.
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local del blog',
      unitsCount: 1,
      pricePerUnit: 50,
    });
    await request(app.getHttpServer())
      .patch(`/facilities/${facilityId}`)
      .set(auth)
      .send({ city: 'Sevilla' })
      .expect(200);
    const facilityRes = await request(app.getHttpServer())
      .get(`/facilities/${facilityId}`)
      .set(auth);
    const facilitySlug = facilityRes.body.publicSlug as string;
    expect(facilitySlug).toBeTruthy();

    // Borrador -> no aparece en el listado ni es servible por detalle.
    const draft = await request(app.getHttpServer()).post('/blog-posts').set(auth).send({
      title: 'Trucos de organización',
      excerpt: 'Aprovecha cada rincón.',
      contentMarkdown: '## Trucos\n\nOrganiza por categorías.',
      seoTitle: 'Trucos de organización — SEO',
      seoDescription: 'Consejos para organizar tu trastero.',
    });
    expect(draft.status).toBe(201);
    const draftSlug = draft.body.slug as string;

    const listWithDraft = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/blog`,
    );
    expect(listWithDraft.body.posts).toEqual([]);
    const draftDetail = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/blog/${draftSlug}`,
    );
    expect(draftDetail.status).toBe(404);

    // Un borrador no cuenta -> `hasBlog` sigue false en la landing (nav sin enlace).
    const landingWithDraft = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}`,
    );
    expect(landingWithDraft.body.hasBlog).toBe(false);

    // Publicar -> aparece en el listado y es servible por detalle.
    await request(app.getHttpServer())
      .patch(`/blog-posts/${draft.body.id}`)
      .set(auth)
      .send({ isPublished: true })
      .expect(200);

    // Con al menos una publicada -> `hasBlog:true` en la landing.
    const landingPublished = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}`,
    );
    expect(landingPublished.body.hasBlog).toBe(true);

    const listPublished = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/blog`,
    );
    expect(listPublished.status).toBe(200);
    expect(listPublished.body.posts).toHaveLength(1);
    const summary = listPublished.body.posts[0];
    expect(summary.slug).toBe(draftSlug);
    expect(summary.title).toBe('Trucos de organización');
    expect(summary.excerpt).toBe('Aprovecha cada rincón.');
    expect(summary.publishedAt).toBeTruthy();
    expect(summary.coverImageUrl).toBeNull();
    expect(listPublished.body.facilities).toHaveLength(1);
    expect(listPublished.body.facilities[0]).toMatchObject({
      publicSlug: facilitySlug,
      name: 'Local del blog',
      city: 'Sevilla',
      fromPriceMonthly: 60.5, // 50 * 1.21 IVA incl.
      // Un solo local en el negocio: su página pública es la portada (la ficha
      // lleva la canónica a la portada), así el blog no enlaza a otra dirección.
      pagePath: '',
    });

    const detail = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/blog/${draftSlug}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.tenantSlug).toBe(owner.slug);
    expect(detail.body.post.title).toBe('Trucos de organización');
    expect(detail.body.post.contentMarkdown).toContain('Organiza por categorías');
    expect(detail.body.post.seoTitle).toBe('Trucos de organización — SEO');
    expect(detail.body.post.seoDescription).toBe('Consejos para organizar tu trastero.');
    expect(detail.body.facilities).toHaveLength(1);
    expect(detail.body.facilities[0].publicSlug).toBe(facilitySlug);

    // Slug inexistente -> 404.
    const ghost = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/blog/no-existe`,
    );
    expect(ghost.status).toBe(404);
  });

  it('índice, bloques nuevos y minutos de lectura', async () => {
    const owner = await registerVerifiedUser(app, 'blog-pub-toc');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    const content = [
      '## Uno',
      'palabra '.repeat(450).trim(),
      '## Dos',
      '[[video: https://youtu.be/abc123]]',
      '[[destacado: aviso]]',
      'Ojo con la humedad.',
      '[[/destacado]]',
      '## Tres',
      '[[preguntas]]',
      '? ¿Hay fianza?',
      'Sí, un mes.',
      '[[/preguntas]]',
    ].join('\n');
    const created = await request(app.getHttpServer())
      .post('/blog-posts')
      .set(auth)
      .send({ title: 'Con índice', contentMarkdown: content, isPublished: true, showToc: false });
    expect(created.status).toBe(201);
    expect(created.body.showToc).toBe(false);
    // El texto se guarda tal cual, con los bloques.
    expect(created.body.contentMarkdown).toBe(content);

    const post = await request(app.getHttpServer()).get(
      `/public/landing/${owner.slug}/blog/${created.body.slug}`,
    );
    expect(post.status).toBe(200);
    expect(post.body.post.showToc).toBe(false);

    const list = await request(app.getHttpServer()).get(`/public/landing/${owner.slug}/blog`);
    // 450 palabras de texto + subtítulos, recuadro y pregunta: unos 2 minutos.
    expect(list.body.posts[0].readingMinutes).toBe(2);

    // Sin enviarlo no cambia; se vuelve a activar a mano.
    const same = await request(app.getHttpServer())
      .patch(`/blog-posts/${created.body.id}`)
      .set(auth)
      .send({ title: 'Con índice (2)' });
    expect(same.body.showToc).toBe(false);
    const on = await request(app.getHttpServer())
      .patch(`/blog-posts/${created.body.id}`)
      .set(auth)
      .send({ showToc: true });
    expect(on.body.showToc).toBe(true);

    // Por defecto, con índice.
    const plain = await request(app.getHttpServer())
      .post('/blog-posts')
      .set(auth)
      .send({ title: 'Sin decir nada', contentMarkdown: 'Texto.' });
    expect(plain.body.showToc).toBe(true);
  });

  it('llamadas a la acción: ajustes, cupones válidos, formulario y estadísticas', async () => {
    const owner = await registerVerifiedUser(app, 'blog-pub-cta');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);
    const http = () => request(app.getHttpServer());

    // Ajustes por defecto; se cambian y la entrada pública los trae.
    const defaults = await http().get('/blog-posts/settings').set(auth);
    expect(defaults.status).toBe(200);
    expect(defaults.body.endCta).toMatchObject({ enabled: true, href: 'web:reservar' });
    expect(defaults.body.mobileBar).toBe(true);
    const bad = await http()
      .put('/blog-posts/settings')
      .set(auth)
      .send({ ...defaults.body, endCta: { ...defaults.body.endCta, href: 'javascript:x' } });
    expect(bad.status).toBe(400);
    const saved = await http()
      .put('/blog-posts/settings')
      .set(auth)
      .send({
        endCta: {
          enabled: true,
          title: 'Tu trastero',
          text: 'Sin permanencia.',
          buttonLabel: 'Ver precios',
          href: 'web:precios',
        },
        mobileBar: false,
      });
    expect(saved.status).toBe(200);
    expect(saved.body.mobileBar).toBe(false);

    await http()
      .post('/coupons')
      .set(auth)
      .send({ code: 'BLOG10', name: 'Blog', discountType: 'percentage', discountValue: 10 })
      .expect(201);
    await http()
      .post('/coupons')
      .set(auth)
      .send({
        code: 'VIEJO',
        name: 'Caducado',
        discountType: 'percentage',
        discountValue: 10,
        isActive: false,
      })
      .expect(201);
    const created = await http()
      .post('/blog-posts')
      .set(auth)
      .send({
        title: 'Con llamadas',
        contentMarkdown:
          'Texto.\n[[cupon: blog10]]\n[[cupon: VIEJO]]\n[[cupon: NOEXISTE]]\n[[formulario]]',
        isPublished: true,
      })
      .expect(201);
    const postSlug = created.body.slug as string;

    const post = await http().get(`/public/landing/${owner.slug}/blog/${postSlug}`);
    expect(post.status).toBe(200);
    // Solo el cupón que se puede usar, con su resumen.
    expect(post.body.coupons).toEqual([{ code: 'BLOG10', summary: '10 %' }]);
    expect(post.body.blogSettings).toMatchObject({
      mobileBar: false,
      endCta: { title: 'Tu trastero', href: 'web:precios' },
    });

    // Formulario de la entrada: teléfono o email obligatorio, trampa y privacidad.
    const lead = (body: Record<string, unknown>) =>
      http().post(`/public/landing/${owner.slug}/blog/${postSlug}/lead`).send(body);
    expect((await lead({ name: 'Ana', acceptPrivacy: true })).status).toBe(400);
    expect((await lead({ name: 'Ana', email: 'a@b.es' })).status).toBe(400);
    expect(
      (await lead({ name: 'Ana', email: 'a@b.es', acceptPrivacy: true, hp: 'x' })).status,
    ).toBe(400);
    expect(
      (
        await http()
          .post(`/public/landing/${owner.slug}/blog/no-existe/lead`)
          .send({ name: 'Ana', email: 'a@b.es', acceptPrivacy: true })
      ).status,
    ).toBe(404);
    const ok = await lead({
      name: 'Ana López',
      email: 'ana.blog@example.com',
      acceptPrivacy: true,
      acceptsMarketing: true,
    });
    expect(ok.status).toBe(200);
    const leads = await http().get('/leads').set(auth);
    const mine = (leads.body.items ?? leads.body).find(
      (l: { email: string | null }) => l.email === 'ana.blog@example.com',
    );
    expect(mine).toMatchObject({
      source: 'blog',
      utmSource: 'blog',
      utmMedium: 'cta',
      utmCampaign: `blog-${postSlug}`,
    });

    // Una visita y un clic en una llamada a la acción de la entrada.
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130';
    for (const kind of ['page_view', 'cta_click']) {
      await http()
        .post(`/public/landing/${owner.slug}/events`)
        .set('User-Agent', ua)
        .send({ visitorId: 'visitante-blog-1', kind, path: `/s/${owner.slug}/blog/${postSlug}` })
        .expect(204);
    }
    const stats = await http().get('/blog-posts/stats?days=30').set(auth);
    expect(stats.status).toBe(200);
    expect(stats.body.days).toBe(30);
    expect(stats.body.posts.find((p: { slug: string }) => p.slug === postSlug)).toMatchObject({
      views: 1,
      visitors: 1,
      ctaClicks: 1,
      contacts: 1,
      bookings: 0,
    });
  });

  it('sitemap: incluye los slugs de las entradas publicadas', async () => {
    const owner = await registerVerifiedUser(app, 'blog-pub-sitemap');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);
    // Sin ningún local la web no se publica ni va al sitemap.
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });

    const post = await request(app.getHttpServer())
      .post('/blog-posts')
      .set(auth)
      .send({ title: 'Entrada del sitemap', contentMarkdown: 'Contenido.', isPublished: true });
    expect(post.status).toBe(201);

    const res = await request(app.getHttpServer()).get('/public/landing/sitemap');
    expect(res.status).toBe(200);
    const entry = (res.body.entries as { tenantSlug: string; blogPostSlugs: string[] }[]).find(
      (e) => e.tenantSlug === owner.slug,
    );
    expect(entry).toBeTruthy();
    expect(entry!.blogPostSlugs).toContain(post.body.slug);
    // Con su fecha de modificación (lastmod de cada entrada).
    const full = (res.body.entries as { tenantSlug: string; blogPosts: { slug: string }[] }[]).find(
      (e) => e.tenantSlug === owner.slug,
    )!;
    expect(full.blogPosts.map((p) => p.slug)).toContain(post.body.slug);
    // Sin Web Premium el blog no se sirve: tampoco va al sitemap.
    await setTenantFeatureOverride(owner.slug, 'web_premium', false);
    const without = await request(app.getHttpServer()).get('/public/landing/sitemap');
    const after = (without.body.entries as { tenantSlug: string; blogPostSlugs: string[] }[]).find(
      (e) => e.tenantSlug === owner.slug,
    )!;
    expect(after.blogPostSlugs).toEqual([]);
  });
});
