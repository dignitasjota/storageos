import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { FilesService } from '../src/modules/files/files.service';
import { ProductUpdateImagesCleanupService } from '../src/modules/product-updates/product-update-images.cleanup';
import { ProductUpdatesDigestService } from '../src/modules/product-updates/product-updates-digest.service';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { waitForEmail } from './helpers/mailpit';
import { scopedUser } from './helpers/scoped-user';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
// Únicos por ejecución: Mailpit guarda los correos de las anteriores.
const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const ADMIN_EMAIL = `admin-cmn-${RUN}@storageos.local`;
const SUPPORT_EMAIL = `support-cmn-${RUN}@storageos.local`;

/**
 * Mejoras de «Novedades» (Comunicación, 2026-12-07): resumen mensual con
 * control (vista previa, prueba, a quién llega, registro de cada envío y su
 * estado), cifras de cada novedad, enlace directo y limpieza de las capturas
 * que se suben y nunca se guardan.
 */
describe('Comunicación: mejoras de Novedades (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let adminAuth: { Authorization: string };
  let supportAuth: { Authorization: string };
  let owner: VerifiedUser;
  let ownerAuth: { Authorization: string };
  let tenantId: string;
  const stamp = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  const planSlug = `e2e-cmn-${stamp}`;
  const createdUpdates: string[] = [];
  const createdAddons: string[] = [];
  const http = () => request(app.getHttpServer());

  async function create(input: Record<string, unknown>) {
    const res = await http()
      .post('/admin/product-updates')
      .set(adminAuth)
      .send({ targetPlans: [planSlug], ...input });
    if (res.status === 201) createdUpdates.push(res.body.id as string);
    return res;
  }

  /** Publica una novedad y la lleva a una fecha (un mes antiguo, solo de esta prueba). */
  async function publishOn(input: Record<string, unknown>, at: string): Promise<string> {
    const res = await create({ published: true, ...input });
    expect(res.status).toBe(201);
    const id = res.body.id as string;
    await admin.productUpdate.update({
      where: { id },
      data: { publishedAt: new Date(at), firstPublishedAt: new Date(at) },
    });
    return id;
  }

  async function login(email: string): Promise<{ Authorization: string }> {
    const res = await http().post('/admin/auth/login').send({ email, password: 'AdminTest!23' });
    return { Authorization: `Bearer ${res.body.accessToken as string}` };
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await admin.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    for (const [email, role] of [
      [ADMIN_EMAIL, 'superadmin'],
      [SUPPORT_EMAIL, 'support'],
    ] as const) {
      await admin.superAdmin.create({
        data: {
          email,
          passwordHash: await argonHash('AdminTest!23'),
          fullName: role === 'superadmin' ? 'Ana Admin' : 'Sonia Soporte',
          role,
        },
      });
    }
    await admin.subscriptionPlan.create({
      data: {
        name: `Plan ${planSlug}`,
        slug: planSlug,
        priceMonthly: 10,
        priceYearly: 100,
        tenantFeatures: [],
        isPublic: false,
      },
    });
    app = await createTestApp();
    adminAuth = await login(ADMIN_EMAIL);
    supportAuth = await login(SUPPORT_EMAIL);
    owner = await registerVerifiedUser(app, 'cmnov');
    ownerAuth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantPlan(owner.slug, planSlug);
    tenantId = (await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
    await admin.productUpdate.deleteMany({ where: { id: { in: createdUpdates } } });
    await cleanupTestTenants();
    await admin.subscriptionAddon.deleteMany({ where: { id: { in: createdAddons } } });
    await admin.subscriptionPlan.deleteMany({ where: { slug: planSlug } });
    await admin.productUpdateDigestRun.deleteMany({ where: { month: { startsWith: '2017-' } } });
    await admin.cronRun.deleteMany({
      where: { name: { startsWith: 'product-updates-digest.done:2017-' } },
    });
    await admin.platformNewsOptOut.deleteMany({ where: { email: { contains: 'cmn-' } } });
    await admin.emailSuppression.deleteMany({ where: { email: { contains: 'cmn-' } } });
    await admin.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    await admin.$disconnect();
  });

  it('mejora 4: vista previa, prueba, a quién llega, registro del envío y su estado', async () => {
    // Personal del negocio: uno normal, uno de baja, uno con la dirección
    // bloqueada y uno sin activar.
    for (const tag of ['cmnok', 'cmnout', 'cmnblk', 'cmnunv']) {
      await scopedUser(app, owner, { role: 'staff', facilityIds: [], tag });
    }
    const staff = await admin.user.findMany({ where: { tenantId, role: 'staff' } });
    const byTag = (tag: string) => staff.find((u) => u.email.startsWith(tag))!;
    const outEmail = `cmn-out-${stamp}@e2e.local`;
    const blkEmail = `cmn-blk-${stamp}@e2e.local`;
    await admin.user.update({ where: { id: byTag('cmnout').id }, data: { email: outEmail } });
    await admin.user.update({ where: { id: byTag('cmnblk').id }, data: { email: blkEmail } });
    await admin.user.update({
      where: { id: byTag('cmnunv').id },
      data: { emailVerifiedAt: null },
    });
    await admin.platformNewsOptOut.create({ data: { email: outEmail, source: 'admin' } });
    await admin.emailSuppression.create({
      data: { email: blkEmail, tenantId: null, scope: 'all', reason: 'hard_bounce' },
    });

    const general = await publishOn(
      { title: `Para todos ${stamp}`, body: 'Ahora **puedes** hacer [esto](https://x.test).' },
      '2017-03-10T10:00:00.000Z',
    );
    await publishOn(
      { title: `Solo gestores ${stamp}`, body: 'Texto', targetRoles: ['manager'] },
      '2017-03-20T10:00:00.000Z',
    );

    // Vista previa: todas las novedades del mes, con cada título enlazado.
    const preview = await http()
      .get('/admin/product-updates/digest/preview?month=2017-03')
      .set(adminAuth)
      .expect(200);
    expect(preview.body).toMatchObject({ month: '2017-03', monthLabel: 'marzo de 2017' });
    expect(preview.body.updates).toHaveLength(2);
    expect(preview.body.subject).toBe('Novedades de TrasterOS en marzo de 2017');
    expect(preview.body.html).toContain(`/updates?n=${general}&amp;from=correo`);
    expect(preview.body.html).toContain('Hola, Ana:');

    // Meses no válidos o futuros.
    await http()
      .get('/admin/product-updates/digest/preview?month=2017-13')
      .set(adminAuth)
      .expect(400);
    await http()
      .get('/admin/product-updates/digest/audience?month=2999-01')
      .set(adminAuth)
      .expect(400);

    // A quién llega: el propietario y el personal normal; fuera la baja, la
    // bloqueada y la cuenta sin activar.
    const aud = await http()
      .get('/admin/product-updates/digest/audience?month=2017-03')
      .set(adminAuth)
      .expect(200);
    expect(aud.body).toMatchObject({ updates: 2, willReceive: 2, alreadySent: 0 });
    const mine = (
      aud.body.excludedRows as Array<{ tenantId: string; email: string; reason: string }>
    )
      .filter((r) => r.tenantId === tenantId)
      .map((r) => [r.email, r.reason]);
    expect(mine).toEqual(
      expect.arrayContaining([
        [outEmail, 'opted_out'],
        [blkEmail, 'blocked'],
        [byTag('cmnunv').email, 'unverified'],
      ]),
    );
    // El CSV sale completo del servidor (también para soporte), con su motivo.
    const csv = await http()
      .get('/admin/product-updates/digest/audience/csv?month=2017-03')
      .set(supportAuth)
      .expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    const csvText = csv.text.replace(/^\uFEFF/, '');
    expect(csvText.split('\r\n')[0]).toBe('Email;Nombre;Negocio;Motivo');
    expect(csvText).toContain(`${outEmail};`);
    expect(csvText).toContain('Cuenta sin activar');
    expect(csvText.trim().split('\r\n').length - 1).toBe(aud.body.excludedTotal);

    // «Enviarme una prueba»: solo superadmin; llega a quien la pide.
    await http()
      .post('/admin/product-updates/digest/test')
      .set(supportAuth)
      .send({ month: '2017-03' })
      .expect(403);
    const test = await http()
      .post('/admin/product-updates/digest/test')
      .set(adminAuth)
      .send({ month: '2017-03' })
      .expect(200);
    expect(test.body).toMatchObject({ to: ADMIN_EMAIL, updates: 2 });
    const testMail = await waitForEmail(ADMIN_EMAIL, { subjectIncludes: '[Prueba] Novedades' });
    expect(testMail.Text).toContain(`Solo gestores ${stamp}`);
    // Un mes sin novedades: nada que probar.
    const empty = await http()
      .post('/admin/product-updates/digest/test')
      .set(adminAuth)
      .send({ month: '2017-02' })
      .expect(400);
    expect(empty.body.code).toBe('no_updates');
    // La prueba no reserva a nadie.
    const after = await admin.user.count({
      where: { tenantId, productUpdatesDigestMonth: '2017-03' },
    });
    expect(after).toBe(0);

    // El envío queda registrado con sus cifras y cada correo enlazado a él.
    const digest = app.get(ProductUpdatesDigestService);
    const res = await digest.sendMonthly(new Date('2017-04-02T09:00:00.000Z'), {
      trigger: 'manual',
    });
    expect(res).toMatchObject({ month: '2017-03', sent: 2, skipped: 1, failed: 0 });
    expect(res.excluded.opted_out).toBeGreaterThanOrEqual(1);
    expect(res.runId).toBeTruthy();
    const run = await admin.productUpdateDigestRun.findUniqueOrThrow({
      where: { id: res.runId! },
    });
    expect(run).toMatchObject({ status: 'done', recipients: 3, sent: 2, skipped: 1, updates: 2 });
    // Salió entero: la tarea automática de los días 2 a 5 ya no lo repite.
    expect(
      await admin.cronRun.count({ where: { name: 'product-updates-digest.done:2017-03' } }),
    ).toBe(1);

    const ownerMail = await waitForEmail(owner.email, {
      subjectIncludes: 'Novedades de TrasterOS en marzo de 2017',
    });
    expect(ownerMail.Text).toContain(`/updates?n=${general}&from=correo`);
    expect(ownerMail.Text).not.toContain(`Solo gestores ${stamp}`);
    // Los dos correos del envío, en Correos enviados con su envío.
    const deadline = Date.now() + 20_000;
    let logged = 0;
    while (Date.now() < deadline) {
      logged = await admin.platformEmailLog.count({
        where: { jobKey: { startsWith: `email:digest-${res.runId}-` } },
      });
      if (logged >= 2) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(logged).toBe(2);

    // Después: ya lo tienen; una segunda pasada no envía nada.
    const aud2 = await http()
      .get('/admin/product-updates/digest/audience?month=2017-03')
      .set(adminAuth)
      .expect(200);
    expect(aud2.body).toMatchObject({ willReceive: 0 });
    expect(aud2.body.alreadySent).toBeGreaterThanOrEqual(3);

    // El panel lo enseña en el historial.
    const overview = await http().get('/admin/product-updates/digest').set(supportAuth).expect(200);
    expect(['done', 'pending', 'retrying', 'missed']).toContain(overview.body.state);
    expect(overview.body.nextAutoRunAt).toBeTruthy();
    const listed = (overview.body.runs as Array<{ id: string }>).find((r) => r.id === res.runId);
    expect(listed).toMatchObject({
      month: '2017-03',
      monthLabel: 'marzo de 2017',
      trigger: 'manual',
      status: 'done',
      sent: 2,
      delivery: { delivered: 0, bounced: 0, failed: 0, complained: 0 },
    });
  }, 180_000);

  it('mejora 7: lectores sobre destinatarios, clics, enlace directo y extras de los 30 días', async () => {
    const res = await create({
      title: `Con función ${stamp}`,
      body: 'Prueba la protección',
      feature: 'insurance',
      link: '/insurance-plans',
      published: true,
    });
    expect(res.status).toBe(201);
    const id = res.body.id as string;
    expect(res.body.audience).toBeGreaterThanOrEqual(1);
    // Un usuario sin la cuenta activada no cuenta como destinatario posible.
    await admin.user.create({
      data: {
        tenantId,
        email: `cmn-sin-activar-${stamp}@test.local`,
        passwordHash: 'x',
        fullName: 'Sin activar',
        role: 'staff',
        isActive: true,
        emailVerifiedAt: null,
      },
    });
    const again = await http().get(`/admin/product-updates/${id}/stats`).set(adminAuth).expect(200);
    expect(again.body.audience).toBe(res.body.audience);
    expect(res.body.clicks).toEqual({ open: 0, email: 0, view: 0, trial: 0, plans: 0 });

    // Enlace directo: la ve quien va dirigida; otro negocio, no.
    const one = await http().get(`/product-updates/${id}`).set(ownerAuth).expect(200);
    expect(one.body).toMatchObject({ id, title: `Con función ${stamp}` });
    const other = await registerVerifiedUser(app, 'cmnother');
    await http()
      .get(`/product-updates/${id}`)
      .set({ Authorization: `Bearer ${other.accessToken}` })
      .expect(404);
    await http()
      .post(`/product-updates/${id}/events`)
      .set({ Authorization: `Bearer ${other.accessToken}` })
      .send({ kind: 'view' })
      .expect(404);

    // Lo que hace: abrir el enlace, desde el correo y «Ver» dos veces (único).
    for (const kind of ['open', 'email', 'view', 'view']) {
      await http().post(`/product-updates/${id}/events`).set(ownerAuth).send({ kind }).expect(204);
    }
    await http()
      .post(`/product-updates/${id}/events`)
      .set(ownerAuth)
      .send({ kind: 'nope' })
      .expect(400);
    await http().post('/product-updates/seen').set(ownerAuth).expect(204);

    // En un negocio suspendido también se anota (como las reacciones).
    await admin.tenant.update({ where: { id: tenantId }, data: { status: 'suspended' } });
    await http()
      .post(`/product-updates/${id}/events`)
      .set(ownerAuth)
      .send({ kind: 'plans' })
      .expect(204);
    await admin.tenant.update({ where: { id: tenantId }, data: { status: 'active' } });

    // Prueba y contratación de un extra que da la función, dentro de los 30 días.
    const addon = await admin.subscriptionAddon.create({
      data: {
        slug: `cmn-addon-${stamp}`,
        name: `Seguro ${stamp}`,
        priceMonthly: 5,
        feature: 'insurance',
      },
    });
    createdAddons.push(addon.id);
    await admin.tenantAddonTrial.create({
      data: {
        tenantId,
        addonId: addon.id,
        source: 'self',
        expiresAt: new Date(Date.now() + 14 * 86_400_000),
      },
    });
    await admin.tenantSubscriptionAddon.create({
      data: { tenantId, addonId: addon.id, priceMonthly: 5 },
    });
    // Otro negocio que lo contrata sin haber tocado la novedad.
    const otherTenant = await admin.tenant.findUniqueOrThrow({ where: { slug: other.slug } });
    await admin.tenantSubscriptionAddon.create({
      data: { tenantId: otherTenant.id, addonId: addon.id, priceMonthly: 5 },
    });
    // Un tercero que contrata y DESPUÉS pulsa algo en la novedad: no cuenta
    // como «desde la novedad» (el clic tiene que ser anterior).
    const late = await registerVerifiedUser(app, 'cmnlate');
    await admin.tenantSubscriptionAddon.create({
      data: { tenantId: late.tenantId, addonId: addon.id, priceMonthly: 5 },
    });
    await admin.productUpdateEvent.create({
      data: {
        tenantId: late.tenantId,
        productUpdateId: id,
        userId: late.userId,
        kind: 'view',
        createdAt: new Date(Date.now() + 60_000),
      },
    });

    const stats = await http()
      .get(`/admin/product-updates/${id}/stats`)
      .set(supportAuth)
      .expect(200);
    expect(stats.body.readers).toBe(1);
    expect(stats.body.audience).toBeGreaterThanOrEqual(1);
    expect(stats.body.readersPct).toBeGreaterThan(0);
    expect(stats.body.clicks).toEqual({ open: 1, email: 1, view: 2, trial: 0, plans: 1 });
    expect(stats.body.results).toMatchObject({
      feature: 'insurance',
      open: true,
      trials: 1,
      trialsFromUpdate: 1,
      contracted: 3,
      contractedFromUpdate: 1,
    });

    const list = await http().get('/admin/product-updates').set(adminAuth).expect(200);
    const row = (list.body as Array<{ id: string; clicks: Record<string, number> }>).find(
      (u) => u.id === id,
    );
    expect(row?.clicks).toMatchObject({ open: 1, view: 2, plans: 1 });
  }, 120_000);

  it('capturas sin guardar: se borran pasado un día, las de una novedad no', async () => {
    const used = `platform/updates/cmn-used-${stamp}.png`;
    const orphan = `platform/updates/cmn-orphan-${stamp}.png`;
    const res = await create({ title: `Con captura ${stamp}`, body: 'Texto' });
    await admin.productUpdate.update({
      where: { id: res.body.id as string },
      data: { imageKey: used },
    });
    // Sin tocar el almacenamiento compartido: se simula el listado.
    const files = app.get(FilesService);
    const list = jest.spyOn(files, 'listOlderThan').mockResolvedValueOnce([used, orphan]);
    const del = jest.spyOn(files, 'deleteObjects').mockResolvedValue();
    const now = new Date();
    const removed = await app.get(ProductUpdateImagesCleanupService).cleanupOrphans(now);
    expect(removed).toBe(1);
    expect(list).toHaveBeenCalledWith(
      'public',
      'platform/updates/',
      new Date(now.getTime() - 24 * 3_600_000),
    );
    expect(del).toHaveBeenCalledWith('public', [orphan]);
    list.mockRestore();
    del.mockRestore();
  });
});
