import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/** Qué consta aceptado, quién puede aceptar y qué se enseña antes de hacerlo. */
describe('Aceptación de los textos legales (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let admin: { Authorization: string };
  let owner: VerifiedUser;
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const pendingOf = async (user: VerifiedUser) =>
    (await http().get('/platform-legal-pending').set(bearer(user.accessToken)).expect(200)).body;
  const save = (content: string, extra: Record<string, unknown> = {}) =>
    http()
      .put('/admin/platform/legal/terms')
      .set(admin)
      .send({ title: 'Términos', content, ...extra });
  const versionsOfTerms = async () =>
    (await http().get('/admin/platform/legal/terms/versions').set(admin).expect(200)).body;

  async function reset() {
    await db.platformLegalAcceptance.deleteMany();
    await db.platformLegalVersion.deleteMany();
    await db.platformLegalDocument.deleteMany();
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await reset();
    app = await createTestApp();
    const superAdmin = await seedSuperAdmin('legalaccept2');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: superAdmin.email, password: superAdmin.password });
    admin = bearer(login.body.accessToken as string);
    owner = await registerVerifiedUser(app, 'legalowner');
  });

  afterAll(async () => {
    await reset();
    await app.close();
    await db.$disconnect();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('el registro guarda el texto exacto de lo aceptado, también el de serie', async () => {
    const rows = await db.platformLegalAcceptance.findMany({
      where: { tenantId: owner.tenantId },
      include: { version: true },
    });
    expect(rows.map((r) => r.version.slug).sort()).toEqual(['privacy', 'terms']);
    const terms = rows.find((r) => r.version.slug === 'terms')!;
    expect(terms.userId).toBe(owner.userId);
    expect(terms.version.content).toContain('Información del prestador');
    expect(await pendingOf(owner)).toEqual([]);
  });

  it('se lee y se acepta la versión anunciada aunque después se guarde otra', async () => {
    await save('# Términos\n\nVersión anunciada, la que hay que aceptar.', {
      notifyTenants: true,
    }).expect(200);
    const [pending] = await pendingOf(owner);
    expect(pending).toMatchObject({ slug: 'terms', initial: false });

    // El correo lleva al texto de esa versión, y se puede leer sin sesión.
    const mail = await waitForEmail(owner.email, { subjectIncludes: 'Hemos actualizado' });
    expect(mail.Text).toContain(`/legal/version/${pending.id}`);
    const shared = await http().get(`/platform-legal/versions/${pending.id}`).expect(200);
    expect(shared.body.content).toContain('Versión anunciada');

    // Un retoque posterior sin aviso no cambia lo que se acepta.
    await save('# Términos\n\nRetoque posterior que nadie ha pedido aceptar.').expect(200);
    expect((await pendingOf(owner))[0].id).toBe(pending.id);
    const text = await http()
      .get(`/platform-legal-pending/${pending.id}`)
      .set(bearer(owner.accessToken))
      .expect(200);
    expect(text.body.content).toContain('Versión anunciada');

    // Una sesión de soporte, aunque sea «con cambios», no acepta por el negocio.
    const imp = await http()
      .post(`/admin/tenants/${owner.tenantId}/impersonate`)
      .set(admin)
      .send({ reason: 'revisar el aviso legal', readOnly: false })
      .expect(200);
    const denied = await http()
      .post(`/platform-legal-pending/${pending.id}/accept`)
      .set(bearer(imp.body.accessToken as string))
      .expect(403);
    expect(denied.body.code).toBe('not_allowed_while_impersonating');
    expect(await pendingOf(owner)).toHaveLength(1);

    await http()
      .post(`/platform-legal-pending/${pending.id}/accept`)
      .set(bearer(owner.accessToken))
      .expect(204);
    expect(await pendingOf(owner)).toEqual([]);
    const accepted = (await versionsOfTerms()).find((v: { id: string }) => v.id === pending.id);
    expect(accepted.acceptedCount).toBe(1);
    expect(accepted.noticeSentAt).not.toBeNull();
  });

  it('una petición se puede retirar y el aviso no se repite recién enviado', async () => {
    await save('# Términos\n\nCambio que luego se retira del todo.', {
      notifyTenants: true,
    }).expect(200);
    const [pending] = await pendingOf(owner);
    await waitForNotice(pending.id);

    const again = await http()
      .post(`/admin/platform/legal/terms/versions/${pending.id}/resend-notice`)
      .set(admin)
      .expect(409);
    expect(again.body.code).toBe('notice_recently_sent');

    const withdrawn = await http()
      .post(`/admin/platform/legal/terms/versions/${pending.id}/withdraw`)
      .set(admin)
      .expect(200);
    expect(withdrawn.body.withdrawnAt).not.toBeNull();
    expect(await pendingOf(owner)).toEqual([]);
    await http()
      .post(`/platform-legal-pending/${pending.id}/accept`)
      .set(bearer(owner.accessToken))
      .expect(404);
  });

  it('una cuenta sin aceptación registrada acepta términos y privacidad al entrar', async () => {
    await db.platformLegalAcceptance.deleteMany({ where: { tenantId: owner.tenantId } });
    await db.user.updateMany({
      where: { tenantId: owner.tenantId },
      data: { termsAcceptedAt: null },
    });
    const pending = await pendingOf(owner);
    expect(pending.map((p: { slug: string }) => p.slug).sort()).toEqual(['privacy', 'terms']);
    expect(pending.every((p: { initial: boolean }) => p.initial)).toBe(true);

    // Si se guarda otro texto mientras lo lee, consta el que leyó.
    const terms = pending.find((p: { slug: string }) => p.slug === 'terms');
    await save('# Términos\n\nGuardado mientras el propietario leía el anterior.').expect(200);
    for (const p of pending) {
      await http()
        .post(`/platform-legal-pending/${p.id}/accept`)
        .set(bearer(owner.accessToken))
        .expect(204);
    }
    expect(await pendingOf(owner)).toEqual([]);
    const stored = await db.platformLegalAcceptance.findMany({
      where: { tenantId: owner.tenantId },
    });
    expect(stored.map((a) => a.versionId)).toContain(terms.id);
  });

  it('no se pisa lo que otro ha guardado y avisa si el texto de serie es más nuevo', async () => {
    const doc = await http().get('/admin/platform/legal/terms').set(admin).expect(200);
    await save('# Términos\n\nPrimer editor que llega a guardar.', {
      baseUpdatedAt: doc.body.updatedAt,
    }).expect(200);
    const stale = await save('# Términos\n\nSegundo editor con el texto viejo.', {
      baseUpdatedAt: doc.body.updatedAt,
    }).expect(409);
    expect(stale.body.code).toBe('legal_document_changed');

    await db.platformLegalDocument.update({
      where: { slug: 'terms' },
      data: { updatedAt: new Date('2026-01-01T10:00:00Z') },
    });
    const outdated = await http().get('/admin/platform/legal/terms').set(admin).expect(200);
    expect(outdated.body.defaultUpdate.content).toContain('Información del prestador');
    // La web pública no lleva ese dato.
    const pub = await http().get('/platform-legal/terms').expect(200);
    expect(pub.body.defaultUpdate).toBeUndefined();
  });

  async function waitForNotice(id: string): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      const row = await db.platformLegalVersion.findUnique({ where: { id } });
      if (row?.noticeRecipients !== null) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('El aviso no llegó a enviarse');
  }
});
