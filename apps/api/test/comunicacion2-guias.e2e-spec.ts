import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import { HELP_TOPICS, helpTopicHash } from '@storageos/shared';
import request from 'supertest';

import { HelpImagesCleanupService } from '../src/modules/help-topics/help-images.cleanup';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-comun2-guias-test@storageos.local';
const TOUCHED = ['alquilar', 'bajas', 'caja', 'guia-comun2', 'guia-comun2-b'];

const content = {
  group: 'Tu negocio',
  title: 'Guía de la revisión',
  summary: 'Para probar los arreglos.',
  steps: ['Primer paso con **negrita** y un enlace a [Hoy](/today)'],
  links: [{ label: 'Hoy', href: '/today' }],
};

/** PNG mínimo (cabecera válida; basta para la comprobación de bytes). */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(40, 1),
]);

interface AdminTopic {
  id: string;
  title: string;
  hidden: boolean;
  originalChanged: boolean;
  videoEmbedUrl: string | null;
  updatedAt: string | null;
}

describe('Guías de ayuda: arreglos de la revisión (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let adminAuth: { Authorization: string };
  let tenantAuth: { Authorization: string };
  const http = () => request(app.getHttpServer());

  async function upload(bytes: Buffer, mimeType = 'image/png'): Promise<string> {
    const res = await http()
      .post('/admin/help-topics/image-upload-url')
      .set(adminAuth)
      .send({ mimeType, sizeBytes: bytes.length })
      .expect(200);
    const put = await fetch(res.body.uploadUrl, {
      method: 'PUT',
      headers: res.body.requiredHeaders,
      body: bytes,
    });
    expect(put.ok).toBe(true);
    return res.body.key as string;
  }

  const imageStatus = async (key: string) => {
    const base = process.env.MINIO_PUBLIC_URL ?? 'http://localhost:9010';
    const bucket = process.env.MINIO_BUCKET_PUBLIC ?? 'storageos-public';
    return (await fetch(`${base}/${bucket}/${key}`)).status;
  };

  const adminList = async () =>
    (await http().get('/admin/help-topics').set(adminAuth).expect(200)).body as AdminTopic[];

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await admin.platformHelpTopic.deleteMany({ where: { topicId: { in: TOUCHED } } });
    await admin.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await admin.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: ADMIN_EMAIL,
        role: 'superadmin',
      },
    });
    app = await createTestApp();
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken as string}` };
    const owner = await registerVerifiedUser(app, 'comun2guias');
    tenantAuth = { Authorization: `Bearer ${owner.accessToken}` };
  });

  afterAll(async () => {
    await app.close();
    await admin.platformHelpTopic.deleteMany({ where: { topicId: { in: TOUCHED } } });
    const ids = (
      await admin.superAdmin.findMany({ where: { email: ADMIN_EMAIL }, select: { id: true } })
    ).map((a) => a.id);
    await admin.superAdminAuditLog.deleteMany({ where: { superAdminId: { in: ids } } });
    await admin.superAdminSession.deleteMany({ where: { superAdminId: { in: ids } } });
    await admin.superAdmin.deleteMany({ where: { id: { in: ids } } });
    await admin.$disconnect();
  });

  it('M1: una imagen que no existe se rechaza y la buena no se pierde', async () => {
    const good = await upload(PNG);
    await http().put('/admin/help-topics/caja').set(adminAuth).send({ imageKey: good }).expect(200);
    expect(await imageStatus(good)).toBe(200);

    const bad = await http()
      .put('/admin/help-topics/caja')
      .set(adminAuth)
      .send({ imageKey: 'platform/help/no-existe-nunca.png' })
      .expect(400);
    expect(bad.body.code).toBe('file_not_uploaded');
    // La imagen buena sigue guardada y servida.
    const list = await http().get('/help-topics').set(tenantAuth).expect(200);
    const caja = (list.body as { id: string; imageUrl: string | null }[]).find(
      (t) => t.id === 'caja',
    );
    expect(caja?.imageUrl).toContain(good);
    expect(await imageStatus(good)).toBe(200);
    await http().delete('/admin/help-topics/caja').set(adminAuth).expect(204);
    expect(await imageStatus(good)).toBe(404);
  });

  it('m2: una imagen falsa se rechaza al subirla y las huérfanas se limpian', async () => {
    const fake = await upload(Buffer.from('<html><script>alert(1)</script></html>'.padEnd(64)));
    const res = await http()
      .post('/admin/help-topics/image-confirm')
      .set(adminAuth)
      .send({ key: fake })
      .expect(400);
    expect(res.body.code).toBe('invalid_file_content');
    expect(await imageStatus(fake)).toBe(404);

    const orphan = await upload(PNG);
    const used = await upload(PNG);
    await http()
      .put('/admin/help-topics/alquilar')
      .set(adminAuth)
      .send({ imageKey: used })
      .expect(200);
    const removed = await app
      .get(HelpImagesCleanupService)
      .cleanupOrphans(new Date(Date.now() + 48 * 3_600_000));
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await imageStatus(orphan)).toBe(404);
    expect(await imageStatus(used)).toBe(200);
    await http().delete('/admin/help-topics/alquilar').set(adminAuth).expect(204);
  });

  it('M2: dos admins en la misma guía: el segundo recibe un aviso de conflicto', async () => {
    const created = await http()
      .post('/admin/help-topics')
      .set(adminAuth)
      .send({ id: 'guia-comun2', content })
      .expect(201);
    const opened = created.body.updatedAt as string;
    const a = await http()
      .put('/admin/help-topics/guia-comun2')
      .set(adminAuth)
      .send({ expectedUpdatedAt: opened, content: { ...content, title: 'Texto de A' } })
      .expect(200);
    const b = await http()
      .put('/admin/help-topics/guia-comun2')
      .set(adminAuth)
      .send({ expectedUpdatedAt: opened, content: { ...content, title: 'Texto de B' } })
      .expect(409);
    expect(b.body.code).toBe('help_topic_changed');
    expect((await adminList()).find((t) => t.id === 'guia-comun2')?.title).toBe('Texto de A');
    // Con lo último que vio, sí.
    await http()
      .put('/admin/help-topics/guia-comun2')
      .set(adminAuth)
      .send({ expectedUpdatedAt: a.body.updatedAt, content: { ...content, title: 'Texto de B' } })
      .expect(200);
    // En una guía del código sin cambios guardados, `null` = «nadie la ha tocado».
    await http()
      .put('/admin/help-topics/bajas')
      .set(adminAuth)
      .send({ expectedUpdatedAt: null, hidden: true })
      .expect(200);
    await http()
      .put('/admin/help-topics/bajas')
      .set(adminAuth)
      .send({ expectedUpdatedAt: null, hidden: false })
      .expect(409);
    await http().delete('/admin/help-topics/bajas').set(adminAuth).expect(204);
  });

  it('m3/m8: guardar sin cambios no deja huella ni registro; borrar y restaurar son acciones distintas', async () => {
    const since = new Date();
    const original = HELP_TOPICS.find((t) => t.id === 'caja')!;
    await http()
      .put('/admin/help-topics/caja')
      .set(adminAuth)
      .send({ hidden: false, position: null })
      .expect(200);
    expect(await admin.platformHelpTopic.count({ where: { topicId: 'caja' } })).toBe(0);
    const { id: _id, ...asContent } = original;
    await http()
      .put('/admin/help-topics/caja')
      .set(adminAuth)
      .send({ content: { ...asContent, keywords: original.keywords ?? null } })
      .expect(200);
    expect(await admin.platformHelpTopic.count({ where: { topicId: 'caja' } })).toBe(0);

    await http().put('/admin/help-topics/caja').set(adminAuth).send({ hidden: true }).expect(200);
    await http().delete('/admin/help-topics/caja').set(adminAuth).expect(204);
    await http().delete('/admin/help-topics/caja').set(adminAuth).expect(204); // ya limpia
    await http().delete('/admin/help-topics/guia-comun2').set(adminAuth).expect(204);

    const logs = await admin.superAdminAuditLog.findMany({
      where: {
        action: { startsWith: 'admin.help_topic.' },
        superAdmin: { email: ADMIN_EMAIL },
        occurredAt: { gte: since },
      },
      orderBy: { occurredAt: 'asc' },
    });
    const topicOf = (l: { changes: unknown }) => (l.changes as { topicId?: string }).topicId;
    const forCaja = logs.filter((l) => topicOf(l) === 'caja');
    expect(forCaja.map((l) => l.action)).toEqual([
      'admin.help_topic.updated',
      'admin.help_topic.reset',
    ]);
    expect(forCaja[0]?.changes).toMatchObject({ fields: ['hidden'], hidden: true });
    const forCustom = logs.filter((l) => topicOf(l) === 'guia-comun2');
    expect(forCustom.at(-1)?.action).toBe('admin.help_topic.deleted');
  });

  it('m10/m11: enlaces a pantallas que no existen se rechazan; los malos guardados no llegan al tenant', async () => {
    const bad = await http()
      .post('/admin/help-topics')
      .set(adminAuth)
      .send({
        id: 'guia-comun2-b',
        content: { ...content, links: [{ label: 'Nada', href: '/no-existe' }] },
      })
      .expect(400);
    expect(JSON.stringify(bad.body)).toContain('Esa pantalla no existe');
    await http()
      .post('/admin/help-topics')
      .set(adminAuth)
      .send({ id: 'guia-comun2-b', content: { ...content, steps: ['Ve a [esto](/nada)'] } })
      .expect(400);

    await admin.platformHelpTopic.create({
      data: {
        topicId: 'guia-comun2-b',
        group: 'Tu negocio',
        title: 'Guía con enlaces malos',
        summary: 'Resumen',
        steps: ['Paso'],
        links: [
          { label: 'Script', href: 'javascript:alert(1)' },
          { label: 'Fantasma', href: '/no-existe' },
          { label: 'Hoy', href: '/today' },
        ],
      },
    });
    const list = await http().get('/help-topics').set(tenantAuth).expect(200);
    const topic = (list.body as { id: string; links: { href: string }[] }[]).find(
      (t) => t.id === 'guia-comun2-b',
    );
    expect(topic?.links.map((l) => l.href)).toEqual(['/today']);
    await http().delete('/admin/help-topics/guia-comun2-b').set(adminAuth).expect(204);
  });

  it('m4: avisa si el código corrige una guía editada; m6: vídeos de Vimeo no listados', async () => {
    const original = HELP_TOPICS.find((t) => t.id === 'alquilar')!;
    const { id: _id, ...asContent } = original;
    await http()
      .put('/admin/help-topics/alquilar')
      .set(adminAuth)
      .send({
        content: {
          ...asContent,
          title: 'Alquilar a mi manera',
          keywords: original.keywords ?? null,
        },
        videoUrl: 'https://vimeo.com/123456789/abcdef1234',
      })
      .expect(200);
    const row = await admin.platformHelpTopic.findUnique({ where: { topicId: 'alquilar' } });
    expect(row?.originalHash).toBe(helpTopicHash(original));
    let alquilar = (await adminList()).find((t) => t.id === 'alquilar');
    expect(alquilar?.originalChanged).toBe(false);
    expect(alquilar?.videoEmbedUrl).toBe(
      'https://player.vimeo.com/video/123456789?h=abcdef1234&dnt=1',
    );
    // El código cambia después: el panel lo avisa.
    await admin.platformHelpTopic.update({
      where: { topicId: 'alquilar' },
      data: { originalHash: 'viejo0000' },
    });
    alquilar = (await adminList()).find((t) => t.id === 'alquilar');
    expect(alquilar?.originalChanged).toBe(true);
    await http().delete('/admin/help-topics/alquilar').set(adminAuth).expect(204);
  });

  it('m9: las validaciones salen en español', async () => {
    const res = await http()
      .post('/admin/help-topics')
      .set(adminAuth)
      .send({ id: 'guia-comun2-b', content: { ...content, title: 'ab', steps: [] } })
      .expect(400);
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/String must|Required|Invalid/);
    expect(text).toMatch(/título|paso/i);
  });
});
