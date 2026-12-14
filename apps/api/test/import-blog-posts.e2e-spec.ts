import { PrismaClient } from '@prisma/client';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  process.env.DATABASE_URL ??
  'postgresql://storageos:storageos@localhost:5432/storageos?schema=public';

/** Una celda de CSV entre comillas (admite saltos de línea y comas). */
const cell = (v: string) => `"${v.replace(/"/g, '""')}"`;

/**
 * Importar entradas de blog por CSV, en el blog de un negocio y en el de
 * TrasterOS: todas en borrador, las que repiten dirección se saltan y el
 * fichero puede pasar de los 100 KB.
 */
describe('Importar entradas de blog (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  const stamp = Date.now().toString(36);
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterAll(async () => {
    await db.platformBlogPost.deleteMany({ where: { slug: { contains: stamp } } });
    await db.$disconnect();
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  function csvFor(titles: { title: string; content: string; slug?: string }[]): string {
    const head = 'Título,Contenido,Resumen,Dirección,Categorías,Texto alternativo de la portada';
    const rows = titles.map((t) =>
      [
        cell(t.title),
        cell(t.content),
        cell(`Resumen de ${t.title}`),
        cell(t.slug ?? ''),
        cell('Consejos, Tamaños'),
        cell('Trastero visto por dentro'),
      ].join(','),
    );
    return [head, ...rows].join('\n');
  }

  it('blog de un negocio: sin Web Premium da 403', async () => {
    const owner = await registerVerifiedUser(app, 'blogimp-off');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await http()
      .post('/imports/blog-posts/preview')
      .set(auth)
      .send({ csv: csvFor([{ title: 'X', content: 'Y' }]) })
      .expect(403);
  });

  it('blog de un negocio: entra en borrador, salta repetidas y admite ficheros grandes', async () => {
    const owner = await registerVerifiedUser(app, 'blogimp');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantFeatureOverride(owner.slug, 'web_premium', true);

    // Una entrada que ya existe.
    await http()
      .post('/blog-posts')
      .set(auth)
      .send({ title: 'Ya existe', contentMarkdown: 'Texto.' })
      .expect(201);

    const tpl = await http().get('/imports/blog-posts/template').set(auth).expect(200);
    expect(tpl.body.csv).toContain('Título');

    const content = '## Subtítulo\n\nPrimer párrafo, con coma.\n\n- Uno\n- Dos';
    const csv = csvFor([
      { title: 'Qué tamaño necesito', content },
      { title: 'Ya existe', content: 'Otra vez' },
      { title: 'Qué tamaño necesito', content: 'Repetida en el fichero' },
      { title: 'Sin contenido', content: '' },
    ]);

    const preview = await http()
      .post('/imports/blog-posts/preview')
      .set(auth)
      .send({ csv })
      .expect(201);
    expect(preview.body.summary).toMatchObject({ total: 4, valid: 1, duplicates: 2, invalid: 1 });

    const commit = await http()
      .post('/imports/blog-posts/commit')
      .set(auth)
      .send({ csv, onDuplicate: 'create' })
      .expect(201);
    // «Crear igualmente» no se admite aquí: las repetidas se saltan siempre.
    expect(commit.body.summary).toMatchObject({ created: 1, skipped: 2, errors: 1 });

    const list = await http().get('/blog-posts').set(auth).expect(200);
    const imported = (list.body as Array<Record<string, unknown>>).find(
      (p) => p.slug === 'que-tamano-necesito',
    );
    expect(imported).toMatchObject({
      isPublished: false,
      contentMarkdown: content,
      excerpt: 'Resumen de Qué tamaño necesito',
      coverImageAlt: 'Trastero visto por dentro',
      categories: ['Consejos', 'Tamaños'],
    });

    // Volver a importar el mismo fichero no crea nada.
    const again = await http()
      .post('/imports/blog-posts/commit')
      .set(auth)
      .send({ csv })
      .expect(201);
    expect(again.body.summary.created).toBe(0);

    // Un fichero de más de 100 KB ya no da 413; el texto demasiado largo se explica.
    const long = 'Texto largo de una guía. '.repeat(1600); // ~40.000 caracteres
    const big = csvFor([
      { title: `Guía larga uno ${stamp}`, content: long },
      { title: `Guía larga dos ${stamp}`, content: long },
      { title: `Guía larga tres ${stamp}`, content: long },
      { title: `Guía demasiado larga ${stamp}`, content: long + long },
    ]);
    expect(big.length).toBeGreaterThan(100_000);
    const bigPreview = await http()
      .post('/imports/blog-posts/preview')
      .set(auth)
      .send({ csv: big })
      .expect(201);
    expect(bigPreview.body.summary).toMatchObject({ valid: 3, invalid: 1 });
    expect(bigPreview.body.rows[3].errors).toEqual(['Contenido: como mucho 50.000 caracteres']);
  });

  it('blog de TrasterOS: el mismo importador desde el panel admin', async () => {
    const admin = await seedSuperAdmin('blogimp');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    const auth = { Authorization: `Bearer ${login.body.accessToken}` };

    await http()
      .post('/admin/platform/blog')
      .set(auth)
      .send({ title: `Existente ${stamp}`, contentMarkdown: 'Texto.' })
      .expect(201);

    const tpl = await http().get('/admin/platform/blog/import/template').set(auth).expect(200);
    expect(tpl.body.csv).toContain('Contenido');

    const csv = csvFor([
      { title: `Montar un negocio ${stamp}`, content: '## Cuánto cuesta\n\nDepende.' },
      { title: `Existente ${stamp}`, content: 'Otra vez' },
    ]);
    const preview = await http()
      .post('/admin/platform/blog/import/preview')
      .set(auth)
      .send({ csv })
      .expect(200);
    expect(preview.body.summary).toMatchObject({ total: 2, valid: 1, duplicates: 1 });

    const commit = await http()
      .post('/admin/platform/blog/import/commit')
      .set(auth)
      .send({ csv })
      .expect(200);
    expect(commit.body.summary).toMatchObject({ created: 1, skipped: 1, errors: 0 });

    const post = await db.platformBlogPost.findFirst({
      where: { slug: `montar-un-negocio-${stamp}` },
    });
    expect(post).toMatchObject({
      isPublished: false,
      excerpt: `Resumen de Montar un negocio ${stamp}`,
      coverImageAlt: 'Trastero visto por dentro',
    });

    await http().post('/admin/platform/blog/import/preview').send({ csv }).expect(401);
  });
});
