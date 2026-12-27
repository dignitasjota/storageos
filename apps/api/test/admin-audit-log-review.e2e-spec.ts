import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { anonymizeNow } from './helpers/anonymize';
import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTenantsById } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL!;
const RUN = Date.now().toString(36);

interface Entry {
  id: string;
  superAdminId: string | null;
  superAdminFullName: string | null;
  targetId: string | null;
  targetName: string | null;
}

/** El detalle de una entrada, para mirar dentro sin declarar cada forma. */
interface Detail {
  [key: string]: Detail & string & number;
}

describe('Revisión del Registro de acciones (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let ownerToken: string;
  let ownerId: string;
  let supportToken: string;
  let supportId: string;
  const tenantIds: string[] = [];

  const http = () => request(app.getHttpServer());
  const asOwner = () => ({ Authorization: `Bearer ${ownerToken}` });
  const asSupport = () => ({ Authorization: `Bearer ${supportToken}` });

  async function login(email: string, password: string): Promise<string> {
    const res = await http().post('/admin/auth/login').send({ email, password }).expect(200);
    return res.body.accessToken as string;
  }

  async function newTenant(suffix: string) {
    const user = await registerVerifiedUser(app, `${suffix}${RUN}`.slice(0, 20));
    tenantIds.push(user.tenantId);
    return user;
  }

  const lastLog = (where: Record<string, unknown>) =>
    db.superAdminAuditLog.findFirst({ where, orderBy: { occurredAt: 'desc' } });

  const changesOf = (row: { changes: unknown } | null) => (row?.changes ?? {}) as unknown as Detail;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const owner = await seedSuperAdmin('audit-owner');
    ownerId = owner.id;
    ownerToken = await login(owner.email, owner.password);
    const support = await seedSuperAdmin('audit-support');
    supportId = support.id;
    await db.superAdmin.update({ where: { id: supportId }, data: { role: 'support' } });
    supportToken = await login(support.email, support.password);
  });

  afterAll(async () => {
    await app.close();
    await db.securityBlock.deleteMany({ where: { value: { startsWith: `audit-${RUN}` } } });
    await db.platformSecuritySettings.updateMany({
      data: { requireAdminTwoFactor: false, adminTwoFactorRequiredSince: null },
    });
    await db.$disconnect();
    await cleanupSuperAdmins();
    await cleanupTenantsById(tenantIds);
  });

  it('un carácter nulo en el motivo ya no borra el rastro de la acción', async () => {
    const t = await newTenant('audnul');
    await http()
      .post(`/admin/tenants/${t.tenantId}/change-plan`)
      .set(asOwner())
      .send({ planSlug: 'pro', reason: 'ajuste\u0000 de plan\ud800' })
      .expect(200);
    const row = await lastLog({
      action: 'admin.tenant.plan_changed',
      targetTenantId: t.tenantId,
    });
    expect(row?.superAdminId).toBe(ownerId);
    expect(changesOf(row).reason).toBe('ajuste de plan�');
    // Y en el historial del tenant.
    const own = await db.auditLog.findFirst({
      where: { tenantId: t.tenantId, action: 'admin.tenant.plan_changed' },
    });
    expect(own).not.toBeNull();
  });

  it('soporte solo ve y exporta lo suyo; el superadmin lo ve todo', async () => {
    const all = await http().get('/admin/audit-logs').set(asOwner()).query({ limit: 200 });
    expect(all.status).toBe(200);
    expect(all.body.items.some((i: Entry) => i.superAdminId === ownerId)).toBe(true);

    for (const query of [{}, { superAdminId: ownerId }, { superAdminId: 'none' }]) {
      const mine = await http()
        .get('/admin/audit-logs')
        .set(asSupport())
        .query({ limit: 200, ...query })
        .expect(200);
      expect(mine.body.items.length).toBeGreaterThan(0);
      expect(mine.body.items.every((i: Entry) => i.superAdminId === supportId)).toBe(true);
    }
    await http()
      .get('/admin/audit-logs')
      .set(asSupport())
      .query({ export: 'true', superAdminId: ownerId })
      .expect(200);
    expect(await lastLog({ action: 'admin.audit_log.exported', superAdminId: supportId })).not.toBe(
      null,
    );
  });

  it('«Hasta» excluye el instante pedido, el rango invertido y el cursor caducado avisan', async () => {
    const row = await db.superAdminAuditLog.create({
      data: { action: 'admin.cron.removed', occurredAt: new Date('2020-03-10T12:00:00Z') },
    });
    const inside = await http()
      .get('/admin/audit-logs')
      .set(asOwner())
      .query({ fromDate: '2020-03-09T23:00:00.000Z', toDate: '2020-03-10T23:00:00.000Z' })
      .expect(200);
    expect(inside.body.items.map((i: Entry) => i.id)).toContain(row.id);
    const edge = await http()
      .get('/admin/audit-logs')
      .set(asOwner())
      .query({ fromDate: '2020-03-10T00:00:00.000Z', toDate: '2020-03-10T12:00:00.000Z' })
      .expect(200);
    expect(edge.body.items.map((i: Entry) => i.id)).not.toContain(row.id);
    const inverted = await http()
      .get('/admin/audit-logs')
      .set(asOwner())
      .query({ fromDate: '2020-03-11T00:00:00.000Z', toDate: '2020-03-10T00:00:00.000Z' });
    expect(inverted.body.code).toBe('invalid_date_range');
    await db.superAdminAuditLog.delete({ where: { id: row.id } });
    const gone = await http().get('/admin/audit-logs').set(asOwner()).query({ cursor: row.id });
    expect(gone.body.code).toBe('cursor_expired');
  });

  it('bloqueos y política de acceso dicen qué se hizo', async () => {
    const email = `audit-${RUN}@example.com`;
    await http()
      .post('/admin/security-blocks')
      .set(asOwner())
      .send({ kind: 'email', value: email, reason: 'prueba' })
      .expect(204);
    const created = await lastLog({
      action: 'admin.security_block.created',
      superAdminId: ownerId,
    });
    expect(changesOf(created).values).toMatchObject({ kind: 'email', value: email });

    const block = await db.securityBlock.findFirstOrThrow({ where: { value: email } });
    await http().delete(`/admin/security-blocks/${block.id}`).set(asOwner()).expect(204);
    const removed = await lastLog({
      action: 'admin.security_block.removed',
      superAdminId: ownerId,
    });
    expect(changesOf(removed).block.value).toBe(email);

    const before = await http().get('/admin/security-settings').set(asOwner()).expect(200);
    const grace = before.body.adminTwoFactorGraceDays === 9 ? 8 : 9;
    await http()
      .put('/admin/security-settings')
      .set(asOwner())
      .send({ requireAdminTwoFactor: false, adminTwoFactorGraceDays: grace })
      .expect(200);
    const updated = await lastLog({
      action: 'admin.security_settings.updated',
      superAdminId: ownerId,
    });
    expect(changesOf(updated).changed.adminTwoFactorGraceDays.after).toBe(grace);

    const list = await http()
      .get('/admin/audit-logs')
      .set(asOwner())
      .query({ action: 'admin.security_block.removed', superAdminId: ownerId })
      .expect(200);
    expect(list.body.items[0].targetName).toBe(email);
  });

  it('las rutas que no cuelgan de /admin/tenants/:id quedan ligadas al tenant', async () => {
    const t = await newTenant('audweb');
    await http()
      .put(`/admin/web-indexing/tenants/${t.tenantId}`)
      .set(asOwner())
      .send({ mode: 'off' })
      .expect(200);
    const row = await lastLog({
      action: 'admin.tenant.web_indexing_changed',
      superAdminId: ownerId,
    });
    expect(row?.targetTenantId).toBe(t.tenantId);
    expect(changesOf(row).changed.webIndexing.after).toBe('off');

    const invoice = await db.platformInvoice.create({
      data: {
        series: `T${RUN}`,
        number: 1,
        fullNumber: `T${RUN}-0001`,
        tenantId: t.tenantId,
        tenantName: 'Prueba',
        baseAmount: 10,
        taxRate: 21,
        taxAmount: 2.1,
        total: 12.1,
      },
    });
    try {
      await http().post(`/admin/platform-invoices/${invoice.id}/resend`).set(asOwner());
      const trace = await db.superAdminAuditLog.findFirst({
        where: { targetId: invoice.id, targetTenantId: t.tenantId },
      });
      expect(trace).not.toBeNull();
      const list = await http()
        .get('/admin/audit-logs')
        .set(asOwner())
        .query({ targetTenantId: t.tenantId })
        .expect(200);
      const item = list.body.items.find((i: Entry) => i.targetId === invoice.id);
      expect(item).toMatchObject({ targetName: `Factura ${invoice.fullNumber}` });
    } finally {
      await db.platformInvoice.delete({ where: { id: invoice.id } });
    }
  });

  it('dice sobre quién se actuó y guarda el nombre que tenía el autor', async () => {
    await http()
      .patch(`/admin/super-admins/${supportId}/role`)
      .set(asOwner())
      .send({ role: 'support' });
    await http().get(`/admin/super-admins/${supportId}/sessions`).set(asOwner()).expect(200);
    const list = await http()
      .get('/admin/audit-logs')
      .set(asOwner())
      .query({ action: 'admin.super_admin.sessions_viewed', superAdminId: ownerId })
      .expect(200);
    expect(list.body.items[0].targetName).toBe('Test audit-support');

    await db.superAdmin.update({ where: { id: ownerId }, data: { fullName: 'Otro nombre' } });
    const after = await http()
      .get('/admin/audit-logs')
      .set(asOwner())
      .query({ action: 'admin.super_admin.sessions_viewed', superAdminId: ownerId })
      .expect(200);
    expect(after.body.items[0].superAdminFullName).toBe('Test audit-owner');
  });

  it('cerrar sesiones propias y la copia en Holded dejan rastro, sin la clave', async () => {
    const extra = await seedSuperAdmin('audit-logout');
    const token = await login(extra.email, extra.password);
    await http()
      .post('/admin/auth/logout')
      .set({ Authorization: `Bearer ${token}` });
    expect(
      await lastLog({ action: 'admin.super_admin.logout', superAdminId: extra.id }),
    ).not.toBeNull();

    const key = 'pat_secreta_de_prueba_123456';
    await http()
      .put('/admin/platform-billing/holded')
      .set(asOwner())
      .send({ enabled: false, apiKey: key })
      .expect(200);
    const row = await lastLog({
      action: 'admin.platform_holded.settings_updated',
      superAdminId: ownerId,
    });
    expect(changesOf(row).changed.holdedApiKeyEncrypted.after).toBe('(cambiado)');
    expect(JSON.stringify(row?.changes)).not.toContain(key);
    await db.platformBillingSettings.updateMany({ data: { holdedApiKeyEncrypted: null } });
  });

  it('las lecturas sensibles constan, con el tenant y cuántas filas', async () => {
    const t = await newTenant('audread');
    await http().get(`/admin/tenants/${t.tenantId}/users`).set(asSupport()).expect(200);
    const users = await lastLog({ action: 'admin.tenant.users_viewed', superAdminId: supportId });
    expect(users?.targetTenantId).toBe(t.tenantId);
    expect(changesOf(users).rows).toBe(1);
    // La pantalla se recarga: no se anota cada vez.
    await http().get(`/admin/tenants/${t.tenantId}/users`).set(asSupport()).expect(200);
    expect(
      await db.superAdminAuditLog.count({
        where: { action: 'admin.tenant.users_viewed', targetTenantId: t.tenantId },
      }),
    ).toBe(1);

    await http().get('/admin/leads/export.csv').set(asOwner()).expect(200);
    expect(
      await lastLog({ action: 'admin.platform_lead.exported', superAdminId: ownerId }),
    ).not.toBeNull();
    // No sale en el historial del tenant.
    const timeline = await http()
      .get(`/admin/tenants/${t.tenantId}/timeline`)
      .set(asOwner())
      .expect(200);
    expect(JSON.stringify(timeline.body)).not.toContain('Usuarios de un tenant vistos');
  });

  it('un intento sin permiso queda anotado', async () => {
    const t = await newTenant('auddeny');
    await http()
      .post(`/admin/tenants/${t.tenantId}/suspend`)
      .set(asSupport())
      .send({ reason: 'no me toca' })
      .expect(403);
    const row = await lastLog({ action: 'admin.access.denied', superAdminId: supportId });
    expect(changesOf(row).method).toBe('POST');
  });

  it('el enfriamiento del playbook y de las propuestas no depende del registro', async () => {
    const t = await newTenant('audcool');
    await db.tenant.update({ where: { id: t.tenantId }, data: { status: 'active' } });
    await http()
      .post(`/admin/tenants/${t.tenantId}/retention-playbook`)
      .set(asOwner())
      .send({})
      .expect(200);
    await db.superAdminAuditLog.deleteMany({ where: { targetTenantId: t.tenantId } });
    await db.tenantFollowup.deleteMany({ where: { tenantId: t.tenantId } });
    const again = await http()
      .post(`/admin/tenants/${t.tenantId}/retention-playbook`)
      .set(asOwner())
      .send({});
    expect(again.body.code).toBe('retention_playbook_running');
  });

  it('deshacer una baja recupera la forma de cobro aunque falte la entrada', async () => {
    const t = await newTenant('audundo');
    await db.tenant.update({ where: { id: t.tenantId }, data: { status: 'active' } });
    await db.tenantSubscription.update({
      where: { tenantId: t.tenantId },
      data: {
        status: 'active',
        billingMode: 'redsys',
        currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000),
      },
    });
    await db.platformRedsysCard.create({
      data: { tenantId: t.tenantId, identifierEncrypted: 'x' },
    });
    await http()
      .post(`/admin/tenants/${t.tenantId}/cancel`)
      .set(asOwner())
      .send({ reason: 'se va', churnReason: 'price', effective: 'period_end' })
      .expect(200);
    await db.superAdminAuditLog.deleteMany({ where: { targetTenantId: t.tenantId } });
    await http()
      .post(`/admin/tenants/${t.tenantId}/cancel/undo`)
      .set(asOwner())
      .send({ reason: 'se queda' })
      .expect(200);
    const sub = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: t.tenantId },
    });
    expect(sub.billingMode).toBe('redsys');
    await db.platformRedsysCard.deleteMany({ where: { tenantId: t.tenantId } });
  });

  it('un tenant anonimizado se puede filtrar y su registro ya no lleva datos personales', async () => {
    const t = await newTenant('audanon');
    const user = await db.user.findFirstOrThrow({ where: { tenantId: t.tenantId } });
    const personal = `persona-${RUN}@example.com`;
    await db.superAdminAuditLog.create({
      data: {
        superAdminId: ownerId,
        action: 'admin.user.email_changed',
        targetType: 'tenant',
        targetId: t.tenantId,
        targetTenantId: t.tenantId,
        changes: { from: user.email, to: personal, reason: 'Lo pide Marta', userId: user.id },
      },
    });
    await http()
      .post(`/admin/tenants/${t.tenantId}/anonymize`)
      .set(asOwner())
      .send({ reason: 'RGPD', churnReason: 'other', ...(await anonymizeNow(db, t.tenantId)) })
      .expect((res) => {
        if (res.status >= 300) throw new Error(JSON.stringify(res.body));
      });
    const row = await db.superAdminAuditLog.findFirstOrThrow({
      where: { targetTenantId: t.tenantId, action: 'admin.user.email_changed' },
    });
    expect(JSON.stringify(row.changes)).not.toContain('@');
    expect(JSON.stringify(row.changes)).not.toContain('Marta');
    expect(changesOf(row).userId).toBe(user.id);

    const found = await http()
      .get('/admin/audit-logs/tenants')
      .set(asOwner())
      .query({ id: t.tenantId })
      .expect(200);
    expect(found.body).toEqual([expect.objectContaining({ id: t.tenantId, gone: true })]);
    const bySlug = await http()
      .get('/admin/audit-logs/tenants')
      .set(asOwner())
      .query({ search: found.body[0].slug })
      .expect(200);
    expect(bySlug.body.map((x: { id: string }) => x.id)).toContain(t.tenantId);
  });
});
