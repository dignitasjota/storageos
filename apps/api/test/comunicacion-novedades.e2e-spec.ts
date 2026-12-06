import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import { DEMO_TENANT_TAG } from '@storageos/shared';
import request from 'supertest';

import { ProductUpdatesDigestCron } from '../src/modules/product-updates/product-updates-digest.cron';
import { ProductUpdatesDigestService } from '../src/modules/product-updates/product-updates-digest.service';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { scopedUser } from './helpers/scoped-user';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-comfix-novedades@storageos.local';
const DAY = 86_400_000;

/**
 * Arreglos de «Novedades» (revisión de Comunicación del 2026-12-05): fechas al
 * programar y despublicar, capturas de hasta 5 MB, resumen mensual por tandas,
 * destacada recordada por usuario, reacciones en solo lectura y en soporte,
 * prueba de un extra en solo lectura y rastro en el registro de acciones.
 */
describe('Comunicación: arreglos de Novedades (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let adminAuth: { Authorization: string };
  let owner: VerifiedUser;
  let ownerAuth: { Authorization: string };
  const stamp = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  const planSlug = `e2e-cfn-${stamp}`;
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

  async function put(id: string, input: Record<string, unknown>) {
    return http()
      .put(`/admin/product-updates/${id}`)
      .set(adminAuth)
      .send({ targetPlans: [planSlug], ...input });
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await admin.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await admin.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin novedades',
        role: 'superadmin',
      },
    });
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
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken as string}` };
    owner = await registerVerifiedUser(app, 'cfnov');
    ownerAuth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantPlan(owner.slug, planSlug);
  }, 120_000);

  afterAll(async () => {
    await app.close();
    await admin.productUpdate.deleteMany({ where: { id: { in: createdUpdates } } });
    await cleanupTestTenants();
    await admin.subscriptionAddon.deleteMany({ where: { id: { in: createdAddons } } });
    await admin.subscriptionPlan.deleteMany({ where: { slug: planSlug } });
    await admin.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await admin.emailSuppression.deleteMany({ where: { email: { contains: 'cfn-blocked' } } });
    await admin.cronRun.deleteMany({
      where: { name: { startsWith: 'product-updates-digest.' } },
    });
    await admin.superAdminNotification.deleteMany({
      where: { type: 'product_updates_digest.failed' },
    });
    await admin.$disconnect();
  });

  it('M2: programada → borrador → publicada después sale con la fecha de ese momento y como nueva', async () => {
    const at = new Date(Date.now() + 3 * DAY).toISOString();
    const res = await create({
      title: `Programada ${stamp}`,
      body: 'Texto',
      published: true,
      publishAt: at,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ scheduled: true, wentLive: false });
    const id = res.body.id as string;

    // Se pasa a borrador antes de salir: pierde su fecha.
    const draft = await put(id, { title: `Programada ${stamp}`, body: 'Texto', published: false });
    expect(draft.status).toBe(200);
    expect(draft.body).toMatchObject({ publishedAt: null, wentLive: false });
    const row = await admin.productUpdate.findUniqueOrThrow({ where: { id } });
    expect(row.firstPublishedAt).toBeNull();

    // Simula lo de la sonda: la fecha programada ya habría pasado y el
    // usuario abrió «Novedades» entre medias.
    await http().post('/product-updates/seen').set(ownerAuth).expect(204);
    const before = Date.now();
    const pub = await put(id, { title: `Programada ${stamp}`, body: 'Texto', published: true });
    expect(pub.status).toBe(200);
    expect(new Date(pub.body.publishedAt as string).getTime()).toBeGreaterThanOrEqual(
      before - 1000,
    );
    const unread = await http().get('/product-updates/unread-count').set(ownerAuth).expect(200);
    expect(unread.body.count).toBeGreaterThanOrEqual(1);
  });

  it('M3 y decisión 6: una que ya salió no se programa y una fecha pasada se rechaza', async () => {
    const res = await create({ title: `Ya salió ${stamp}`, body: 'Texto', published: true });
    expect(res.status).toBe(201);
    const id = res.body.id as string;
    const first = res.body.publishedAt as string;
    const off = await put(id, { title: `Ya salió ${stamp}`, body: 'Texto', published: false });
    expect(off.body).toMatchObject({ publishedAt: null, wentLive: true });

    // «Programar» para la semana que viene ya no la publica en el acto.
    const scheduled = await put(id, {
      title: `Ya salió ${stamp}`,
      body: 'Texto',
      published: true,
      publishAt: new Date(Date.now() + 7 * DAY).toISOString(),
    });
    expect(scheduled.status).toBe(400);
    expect(scheduled.body.code).toBe('already_published');
    const still = await admin.productUpdate.findUniqueOrThrow({ where: { id } });
    expect(still.publishedAt).toBeNull();

    // Volver a publicarla conserva su fecha.
    const again = await put(id, { title: `Ya salió ${stamp}`, body: 'Texto', published: true });
    expect(again.body.publishedAt).toBe(first);

    // Programar en el pasado: 400; unos segundos atrás cuenta como ahora.
    const past = await create({
      title: `Pasada ${stamp}`,
      body: 'Texto',
      published: true,
      publishAt: new Date(Date.now() - 5 * 3_600_000).toISOString(),
    });
    expect(past.status).toBe(400);
    expect(past.body.code).toBe('publish_at_in_past');
    const nearlyNow = await create({
      title: `Casi ahora ${stamp}`,
      body: 'Texto',
      published: true,
      publishAt: new Date(Date.now() - 30_000).toISOString(),
    });
    expect(nearlyNow.status).toBe(201);
    expect(nearlyNow.body.scheduled).toBe(false);
    expect(new Date(nearlyNow.body.publishedAt as string).getTime()).toBeGreaterThan(
      Date.now() - 20_000,
    );
  });

  it('M4: capturas de hasta 5 MB y nada de claves que no se subieron', async () => {
    const up = await http()
      .post('/admin/product-updates/image-upload-url')
      .set(adminAuth)
      .send({ mimeType: 'image/png', sizeBytes: 1_500_000 });
    expect(up.status).toBe(201);
    expect(up.body.key).toMatch(/^platform\/updates\/.+\.png$/);
    await http()
      .post('/admin/product-updates/image-upload-url')
      .set(adminAuth)
      .send({ mimeType: 'image/png', sizeBytes: 6 * 1024 * 1024 })
      .expect(400);

    // La clave no tiene fichero: guardar la novedad con ella da 400.
    const res = await create({
      title: `Sin fichero ${stamp}`,
      body: 'Texto',
      imageKey: up.body.key as string,
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('file_not_uploaded');
  });

  it('M1 y menor 3: el resumen llega a todos por tandas, sin la demo y sin direcciones bloqueadas', async () => {
    // Cuatro usuarios más en el negocio (personal), uno con la dirección bloqueada.
    for (let i = 0; i < 4; i += 1) {
      await scopedUser(app, owner, { role: 'staff', facilityIds: [], tag: `cfnstaff${i}` });
    }
    const tenant = await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
    const staff = await admin.user.findMany({
      where: { tenantId: tenant.id, role: 'staff' },
      orderBy: { id: 'asc' },
    });
    expect(staff).toHaveLength(4);
    const blocked = staff[2]!;
    const blockedEmail = `cfn-blocked-${stamp}@e2e.local`;
    await admin.user.update({ where: { id: blocked.id }, data: { email: blockedEmail } });
    await admin.emailSuppression.create({
      data: { email: blockedEmail, tenantId: null, scope: 'all', reason: 'hard_bounce' },
    });

    // La cuenta de demostración con el mismo plan no lo recibe.
    const demo = await registerVerifiedUser(app, 'cfndemo');
    await setTenantPlan(demo.slug, planSlug);
    await admin.tenant.update({
      where: { slug: demo.slug },
      data: { tags: { set: [DEMO_TENANT_TAG] } },
    });

    // Una novedad de un mes antiguo, solo para este plan.
    const res = await create({
      title: `Resumen ${stamp}`,
      body: '![x](https://x.test/a.png) Hola',
      published: true,
    });
    await admin.productUpdate.update({
      where: { id: res.body.id as string },
      data: {
        publishedAt: new Date('2019-03-10T10:00:00.000Z'),
        firstPublishedAt: new Date('2019-03-10T10:00:00.000Z'),
      },
    });

    const digest = app.get(ProductUpdatesDigestService);
    // Tandas de 2: con el recorrido antiguo se saltaba uno por tanda.
    const result = await digest.sendMonthly(new Date('2019-04-02T09:00:00.000Z'), {
      batchSize: 2,
    });
    expect(result).toMatchObject({ month: '2019-03', monthLabel: 'marzo de 2019', updates: 1 });
    expect(result.sent).toBe(4); // propietario + 3 del personal
    expect(result.skipped).toBe(1); // la dirección bloqueada

    const users = await admin.user.findMany({
      where: { tenantId: tenant.id },
      select: { id: true, productUpdatesDigestMonth: true },
    });
    expect(users.every((u) => u.productUpdatesDigestMonth === '2019-03')).toBe(true);
    const demoOwner = await admin.user.findFirstOrThrow({ where: { tenant: { slug: demo.slug } } });
    expect(demoOwner.productUpdatesDigestMonth).toBeNull();

    // Segunda pasada: nadie más.
    const again = await digest.sendMonthly(new Date('2019-04-02T09:00:00.000Z'), { batchSize: 2 });
    expect(again).toMatchObject({ sent: 0, skipped: 0 });
  }, 120_000);

  it('menor 9: la tarea mensual avisa al super admin si falla y no se repite si ya terminó', async () => {
    const cron = app.get(ProductUpdatesDigestCron);
    const digest = app.get(ProductUpdatesDigestService);
    await admin.cronRun.deleteMany({ where: { name: { startsWith: 'product-updates-digest.' } } });
    const now = new Date('2018-05-03T07:00:00.000Z');
    const spy = jest.spyOn(digest, 'sendMonthly').mockRejectedValueOnce(new Error('worker caído'));
    expect(await cron.run(now)).toBe('failed');
    const notice = await admin.superAdminNotification.findFirst({
      where: { type: 'product_updates_digest.failed' },
      orderBy: { createdAt: 'desc' },
    });
    expect(notice?.title).toContain('2018-04');

    // Al día siguiente (otra ejecución del día) sale y deja la marca.
    await admin.cronRun.deleteMany({ where: { name: 'product-updates-digest.monthly' } });
    expect(await cron.run(now)).toBe('sent');
    await admin.cronRun.deleteMany({ where: { name: 'product-updates-digest.monthly' } });
    expect(await cron.run(now)).toBe('skipped');
    spy.mockRestore();
  });

  it('menor 8 y 5-en-vivo 20: la destacada se recuerda por usuario y al cerrarla sale la siguiente', async () => {
    const older = await create({
      title: `Destacada A ${stamp}`,
      body: 'Texto A',
      published: true,
      highlighted: true,
    });
    const newer = await create({
      title: `Destacada B ${stamp}`,
      body: 'Texto B',
      published: true,
      highlighted: true,
    });
    // Que no queden detrás de la marca de leído de otras pruebas.
    expect(older.status).toBe(201);
    expect(newer.status).toBe(201);
    await admin.productUpdate.update({
      where: { id: older.body.id as string },
      data: { publishedAt: new Date(Date.now() + 1000) },
    });
    await admin.productUpdate.update({
      where: { id: newer.body.id as string },
      data: { publishedAt: new Date(Date.now() + 1100) },
    });
    await admin.user.updateMany({
      where: { tenant: { slug: owner.slug } },
      data: { productUpdatesSeenAt: new Date(Date.now() - DAY) },
    });
    await new Promise((r) => setTimeout(r, 1200));

    const first = await http().get('/product-updates/highlighted').set(ownerAuth).expect(200);
    expect(first.body.update?.id).toBe(newer.body.id);
    await http()
      .post(`/product-updates/${newer.body.id as string}/highlight-seen`)
      .set(ownerAuth)
      .expect(204);
    const second = await http().get('/product-updates/highlighted').set(ownerAuth).expect(200);
    expect(second.body.update?.id).toBe(older.body.id);
    await http()
      .post(`/product-updates/${older.body.id as string}/highlight-seen`)
      .set(ownerAuth)
      .expect(204);
    const none = await http().get('/product-updates/highlighted').set(ownerAuth).expect(200);
    expect(none.body.update).toBeNull();
  });

  it('menores 6, 10 y 12: reacción en solo lectura sí, en soporte no; prueba de un extra en solo lectura no', async () => {
    const res = await create({ title: `Reacción ${stamp}`, body: 'Texto', published: true });
    const id = res.body.id as string;

    // Soporte con cambios: la reacción no se guarda a nombre del usuario.
    const imp = await http()
      .post(`/admin/tenants/${owner.tenantId}/impersonate`)
      .set(adminAuth)
      .send({ reason: 'revisar novedades', readOnly: false });
    expect(imp.status).toBe(200);
    const impAuth = { Authorization: `Bearer ${imp.body.accessToken as string}` };
    const impReaction = await http()
      .put(`/product-updates/${id}/reaction`)
      .set(impAuth)
      .send({ value: 'down' });
    expect(impReaction.status).toBe(403);
    expect(await admin.productUpdateReaction.count({ where: { productUpdateId: id } })).toBe(0);

    // Prueba terminada sin pagar (solo lectura): se puede responder…
    const tenant = await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
    await admin.tenantSubscription.update({
      where: { tenantId: tenant.id },
      data: { status: 'expired' },
    });
    await http()
      .put(`/product-updates/${id}/reaction`)
      .set(ownerAuth)
      .send({ value: 'up' })
      .expect(200);

    // …pero no abrir la prueba gratis de un extra (gastaría la única).
    const addon = await admin.subscriptionAddon.create({
      data: {
        slug: `addon-cfn-${stamp}`,
        name: `Extra ${stamp}`,
        priceMonthly: 9,
        feature: 'cameras',
        isActive: true,
      },
    });
    createdAddons.push(addon.id);
    const trial = await http()
      .post(`/settings/saas-billing/addons/${addon.id}/trial`)
      .set(ownerAuth);
    expect(trial.status).toBe(403);
    expect(await admin.tenantAddonTrial.count({ where: { tenantId: tenant.id } })).toBe(0);
    await admin.tenantSubscription.update({
      where: { tenantId: tenant.id },
      data: { status: 'active' },
    });
  });

  it('menor 1: crear una novedad queda en el registro de acciones', async () => {
    const res = await create({ title: `Auditada ${stamp}`, body: 'Texto' });
    expect(res.status).toBe(201);
    // El interceptor escribe sin esperar.
    await new Promise((r) => setTimeout(r, 300));
    const logs = await admin.superAdminAuditLog.count({
      where: {
        action: 'admin.product_update.created',
        occurredAt: { gte: new Date(Date.now() - 60_000) },
      },
    });
    expect(logs).toBeGreaterThanOrEqual(1);
  });
});
