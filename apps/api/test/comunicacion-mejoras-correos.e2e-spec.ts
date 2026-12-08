import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { stubBrevoUnblocked } from '../src/modules/email/brevo-blocked-contacts.client';
import { EmailService } from '../src/modules/email/email.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { deleteAllMessages, waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type {
  AdminTodayDto,
  PlatformEmailAddressDto,
  PlatformEmailHealthDto,
  PlatformEmailLogPageDto,
} from '@storageos/shared';

/**
 * Mejoras de «Correos enviados» (diciembre de 2026): salud de la entrega con
 * aviso en «Hoy», ficha de cada dirección, desbloquear también en Brevo
 * (simulado: nunca sale a Brevo) y reenviar a otra dirección.
 */

/**
 * El registro de acciones del panel admin se escribe después de responder (sin
 * esperar): en una máquina lenta la fila llega un instante más tarde.
 */
async function auditOf(db: PrismaAdminService, action: string, contains?: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const row = await db.superAdminAuditLog.findFirst({
      where: { action },
      orderBy: { occurredAt: 'desc' },
    });
    if (row && (!contains || JSON.stringify(row.changes).includes(contains))) return row;
    if (Date.now() > deadline) return row;
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe('Comunicación: mejoras de Correos enviados (e2e)', () => {
  let app: INestApplication;
  let db: PrismaAdminService;
  let superAuth: Record<string, string>;
  let supportAuth: Record<string, string>;
  const stamp = Date.now();
  const badProvider = `brevo-e2e-${stamp}`;
  const goodProvider = `resend-e2e-${stamp}`;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    app = await createTestApp();
    db = app.get(PrismaAdminService);
    const admin = await seedSuperAdmin('commejcorreos');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    superAuth = { Authorization: `Bearer ${login.body.accessToken as string}` };
    const support = await seedSuperAdmin('commejcorsup');
    await db.superAdmin.update({ where: { id: support.id }, data: { role: 'support' } });
    const supLogin = await http()
      .post('/admin/auth/login')
      .send({ email: support.email, password: support.password });
    supportAuth = { Authorization: `Bearer ${supLogin.body.accessToken as string}` };
  });

  afterAll(async () => {
    await db.platformEmailLog.deleteMany({
      where: { provider: { in: [badProvider, goodProvider] } },
    });
    await db.adminTodaySnooze.deleteMany({ where: { kind: 'email_health' } });
    await db.platformEmailSettings.updateMany({
      data: {
        healthBouncePct: 3,
        healthComplaintPct: 0.1,
        healthFailurePct: 5,
        healthMinVolume: 50,
      },
    });
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    await deleteAllMessages();
  });

  it('salud de la entrega: tasas por proveedor y tipo, aviso en «Hoy», apartar y umbrales', async () => {
    // 100 correos por un proveedor con 10 rebotes y 1 queja; 60 sanos por otro.
    const base = { kind: 'saas_invoice', category: 'billing', subject: 'Salud' };
    await db.platformEmailLog.createMany({
      data: [
        ...Array.from({ length: 100 }, (_, i) => ({
          ...base,
          recipient: `salud-${stamp}-${i}@e2e.local`,
          provider: badProvider,
          status: i < 10 ? 'bounced' : 'delivered',
          complainedAt: i === 50 ? new Date() : null,
        })),
        ...Array.from({ length: 60 }, (_, i) => ({
          ...base,
          recipient: `sana-${stamp}-${i}@e2e.local`,
          provider: goodProvider,
          status: 'delivered',
        })),
        // Un fallo que la cola va a repetir no cuenta todavía.
        {
          ...base,
          recipient: `reintento-${stamp}@e2e.local`,
          provider: goodProvider,
          status: 'failed',
          errorMessage: 'Intento 1 fallido, se reintentará: caída',
        },
      ],
    });

    const health = (await http().get('/admin/email-log/health').set(supportAuth).expect(200))
      .body as PlatformEmailHealthDto;
    const bad = health.byProvider.find((p) => p.key === `provider:${badProvider}`);
    expect(bad).toMatchObject({ sent: 100, bounced: 10, complained: 1, bounceRate: 10 });
    expect(bad!.over).toEqual(expect.arrayContaining(['bounce', 'complaint']));
    const good = health.byProvider.find((p) => p.key === `provider:${goodProvider}`);
    expect(good).toMatchObject({ total: 61, sent: 60, failed: 0, over: [] });
    // El total de la plataforma depende de los correos que hayan dejado otras suites en la
    // misma base (en la CI son cientos): la prueba se fija en su propio proveedor.
    expect(health.platform.over.includes('bounce')).toBe(health.platform.bounceRate >= 3);
    expect(health.byKind.find((k) => k.key === 'kind:saas_invoice')!.sent).toBeGreaterThanOrEqual(
      160,
    );
    expect(health.tenants.scope).toBe('tenants');
    const keys = health.alerts.map((a) => a.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        `provider:${badProvider}:bounce`,
        `provider:${badProvider}:complaint`,
      ]),
    );
    // Los tipos de correo no avisan.
    expect(keys.some((k) => k.startsWith('kind:'))).toBe(false);

    const today = (await http().get('/admin/today?fresh=1').set(superAuth).expect(200))
      .body as AdminTodayDto;
    expect(today.emailHealth.map((h) => h.key)).toEqual(expect.arrayContaining(keys));
    expect(today.urgentCount).toBeGreaterThanOrEqual(keys.length);

    // Apartarlo lo quita de «Hoy»; si empeora mucho, vuelve.
    const badKey = `provider:${badProvider}:bounce`;
    await http()
      .post('/admin/today/snoozes')
      .set(superAuth)
      .send({ kind: 'email_health', ref: badKey, label: 'Proveedor', days: 7 })
      .expect(204);
    const snoozed = (await http().get('/admin/today?fresh=1').set(superAuth).expect(200))
      .body as AdminTodayDto;
    expect(snoozed.emailHealth.some((h) => h.key === badKey)).toBe(false);
    await db.platformEmailLog.updateMany({
      where: { provider: badProvider, status: 'delivered' },
      data: { status: 'bounced' },
    });
    const worse = (await http().get('/admin/today?fresh=1').set(superAuth).expect(200))
      .body as AdminTodayDto;
    const back = worse.emailHealth.find((h) => h.key === badKey);
    expect(back).toMatchObject({ reappeared: true, reappearedReason: 'La tasa ha empeorado' });

    // Umbrales: solo el superadmin; con uno alto, el aviso de rebotes se va.
    const thresholds = { bouncePct: 100, complaintPct: 50, failurePct: 5, minVolume: 50 };
    await http()
      .put('/admin/email-log/health/settings')
      .set(supportAuth)
      .send(thresholds)
      .expect(403);
    await http()
      .put('/admin/email-log/health/settings')
      .set(superAuth)
      .send({ ...thresholds, bouncePct: 0 })
      .expect(400);
    const saved = await http()
      .put('/admin/email-log/health/settings')
      .set(superAuth)
      .send(thresholds)
      .expect(200);
    expect(saved.body).toEqual(thresholds);
    const after = (await http().get('/admin/email-log/health').set(superAuth).expect(200))
      .body as PlatformEmailHealthDto;
    expect(after.alerts.filter((a) => a.metric === 'bounce')).toEqual([]);
    const audit = await auditOf(db, 'admin.email_health.settings_updated');
    expect(audit).not.toBeNull();
  });

  it('ficha de una dirección: bloqueo, baja de novedades, usuario y errata; desbloquear también en Brevo', async () => {
    const owner = await registerVerifiedUser(app, `commejf${stamp}`);
    const email = owner.email.toLowerCase();
    await db.emailSuppression.create({
      data: {
        email,
        tenantId: null,
        scope: 'all',
        reason: 'hard_bounce',
        provider: 'brevo',
        detail: 'mailbox does not exist',
      },
    });
    await db.emailSuppression.create({
      data: { email, tenantId: owner.tenantId, scope: 'marketing', reason: 'complaint' },
    });
    await db.platformNewsOptOut.create({ data: { email, source: 'unsubscribe_link' } });
    await db.platformEmailLog.create({
      data: {
        recipient: email,
        subject: 'Factura rebotada',
        kind: 'saas_invoice',
        status: 'bounced',
        provider: goodProvider,
        tenantId: owner.tenantId,
      },
    });

    // Con mayúsculas también la encuentra; el rol soporte puede verla.
    const card = (
      await http()
        .get(`/admin/email-log/address?email=${encodeURIComponent(email.toUpperCase())}`)
        .set(supportAuth)
        .expect(200)
    ).body as PlatformEmailAddressDto;
    expect(card.email).toBe(email);
    expect(card.blocked).toMatchObject({ reason: 'hard_bounce', scope: 'all' });
    expect(card.tenantSuppressions).toHaveLength(1);
    expect(card.newsOptOut).toMatchObject({ source: 'unsubscribe_link' });
    expect(card.users).toEqual([
      expect.objectContaining({ id: owner.userId, tenantId: owner.tenantId, role: 'owner' }),
    ]);
    expect(card.counts.bounced).toBeGreaterThanOrEqual(1);
    expect(card.suggestion).toBeNull();

    // Sus correos, con la dirección exacta.
    const list = (
      await http()
        .get(`/admin/email-log?recipient=${encodeURIComponent(email)}`)
        .set(superAuth)
        .expect(200)
    ).body as PlatformEmailLogPageDto;
    expect(list.items.length).toBeGreaterThanOrEqual(1);
    expect(list.items.every((r) => r.recipient === email)).toBe(true);
    await http().get('/admin/email-log?recipient=nope').set(superAuth).expect(400);
    await http().get('/admin/email-log/address?email=nope').set(superAuth).expect(400);

    // Errata en el dominio.
    const typo = (
      await http()
        .get(`/admin/email-log/address?email=ana-${stamp}@gmial.com`)
        .set(superAuth)
        .expect(200)
    ).body as PlatformEmailAddressDto;
    expect(typo.suggestion).toBe(`ana-${stamp}@gmail.com`);

    // Desbloquear: solo el superadmin; quita el bloqueo total (no el comercial
    // del tenant, que es la voluntad del destinatario) y también en Brevo.
    await http()
      .post('/admin/email-log/address/unblock')
      .set(supportAuth)
      .send({ email })
      .expect(403);
    const res = await http()
      .post('/admin/email-log/address/unblock')
      .set(superAuth)
      .send({ email })
      .expect(200);
    expect(res.body).toEqual({ email, removed: 1, brevo: 'removed' });
    expect(stubBrevoUnblocked).toContain(email);
    expect(await db.emailSuppression.count({ where: { email, tenantId: null } })).toBe(0);
    expect(await db.emailSuppression.count({ where: { email, tenantId: owner.tenantId } })).toBe(1);
    const audit = await auditOf(db, 'admin.email_address.unblocked', email);
    expect(JSON.stringify(audit?.changes)).toContain(email);

    // Si Brevo falla, el bloqueo nuestro se quita igual y se dice.
    const failing = `brevofail-${stamp}@e2e.local`;
    await db.emailSuppression.create({
      data: { email: failing, tenantId: null, scope: 'all', reason: 'hard_bounce' },
    });
    const failed = await http()
      .post('/admin/email-log/address/unblock')
      .set(superAuth)
      .send({ email: failing })
      .expect(200);
    expect(failed.body).toMatchObject({ removed: 1, brevo: 'failed' });

    // «Direcciones bloqueadas» de Correo saliente también lo quita en Brevo.
    const other = `otra-${stamp}@e2e.local`;
    const row = await db.emailSuppression.create({
      data: { email: other, tenantId: null, scope: 'all', reason: 'invalid_email' },
    });
    const removed = await http()
      .delete(`/admin/email-settings/suppressions/${row.id}`)
      .set(superAuth)
      .expect(200);
    expect(removed.body).toEqual({ email: other, removed: 1, brevo: 'removed' });
    expect(stubBrevoUnblocked).toContain(other);
  });

  it('reenviar a otra dirección (la corregida); un comercial no se reenvía a otra', async () => {
    const original = `cliente-${stamp}@gmial.com`;
    const fixed = `cliente-${stamp}@gmail.com`;
    const email = app.get(EmailService);
    await email.sendRendered({
      to: original,
      kind: 'saas_invoice',
      aboutTenantId: null,
      subject: `Tu factura ${stamp}`,
      html: '<p>Factura de la suscripción</p>',
      text: 'Factura de la suscripción',
    });
    const sent = await db.platformEmailLog.findFirstOrThrow({ where: { recipient: original } });

    await http()
      .post(`/admin/email-log/${sent.id}/resend`)
      .set(superAuth)
      .send({ to: 'nope' })
      .expect(400);
    const res = await http()
      .post(`/admin/email-log/${sent.id}/resend`)
      .set(superAuth)
      .send({ to: fixed.toUpperCase() })
      .expect(200);
    expect(res.body).toMatchObject({ recipient: fixed, suppressed: null });
    const copy = await db.platformEmailLog.findFirstOrThrow({ where: { recipient: fixed } });
    expect(copy).toMatchObject({ resendOfId: sent.id, kind: 'saas_invoice' });
    await waitForEmail(fixed, { subjectIncludes: `Tu factura ${stamp}` });

    // El resumen de novedades es comercial: lleva la baja de su destinatario.
    await email.sendRendered({
      to: original,
      kind: 'product_updates_digest',
      aboutTenantId: null,
      subject: `Novedades ${stamp}`,
      html: '<p>Novedades</p>',
      text: 'Novedades',
    });
    const digest = await db.platformEmailLog.findFirstOrThrow({
      where: { recipient: original, kind: 'product_updates_digest' },
    });
    const refused = await http()
      .post(`/admin/email-log/${digest.id}/resend`)
      .set(superAuth)
      .send({ to: fixed })
      .expect(400);
    expect(refused.body.code).toBe('commercial_not_redirectable');
    // A la misma dirección, sin cuerpo, sigue funcionando.
    await new Promise((r) => setTimeout(r, 10));
    await http().post(`/admin/email-log/${digest.id}/resend`).set(superAuth).expect(200);
  });
});
