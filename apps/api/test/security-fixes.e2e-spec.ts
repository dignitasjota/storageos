import { randomUUID } from 'node:crypto';

import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { eraseSecurityTracesOfTenant } from '../src/common/security-anonymize';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { SecurityEventsService } from '../src/modules/security-events/security-events.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';
import { generateTotpCode } from './helpers/totp';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const adminCookie = (headers: Record<string, unknown>): string => {
  const raw = headers['set-cookie'] as unknown as string[] | undefined;
  return ((raw ?? []).find((c) => c.startsWith('super_admin_refresh=')) ?? '').split(
    ';',
  )[0] as string;
};
const userCookie = (headers: Record<string, unknown>): string => {
  const raw = headers['set-cookie'] as unknown as string[] | undefined;
  return ((raw ?? []).find((c) => c.startsWith('refresh_token=')) ?? '').split(';')[0] as string;
};

/** Una IP distinta por prueba: así no se mezclan con lo que dejen otras. */
let ipCounter = 0;
// Sin desplazar bits: `Date.now() >> 8` sale negativo 25 días de cada 50.
const nextIp = () =>
  `10.${Math.floor(Date.now() / 256) % 250}.${Math.floor(Math.random() * 250)}.${++ipCounter}`;

/** Los access tokens se comparan por segundos: hay que pasar de segundo. */
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100));

describe('Arreglos de Seguridad y Eventos de seguridad (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  const blocked: string[] = [];

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const adminLogin = (email: string, password: string) =>
    http().post('/admin/auth/login').send({ email, password });

  async function adminAuth(prefix: string) {
    const admin = await seedSuperAdmin(prefix);
    const session = await adminLogin(admin.email, admin.password);
    return {
      admin,
      session,
      cookie: adminCookie(session.headers),
      auth: bearer(session.body.accessToken),
    };
  }

  async function block(auth: Record<string, string>, body: Record<string, unknown>) {
    blocked.push(String(body.value).toLowerCase());
    return http().post('/admin/security-blocks').set(auth).send(body);
  }

  async function enableAdminTwoFactor(session: { auth: Record<string, string>; cookie: string }) {
    const setup = await http().post('/admin/auth/2fa/setup').set(session.auth).expect(200);
    const secret = setup.body.secretBase32 as string;
    await http()
      .post('/admin/auth/2fa/verify')
      .set(session.auth)
      .set('Cookie', session.cookie)
      .send({ code: generateTotpCode(secret) })
      .expect(200);
    return secret;
  }

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await db.platformSecuritySettings.deleteMany({});
    app = await createTestApp();
  });

  afterAll(async () => {
    await db.securityBlock.deleteMany({ where: { value: { in: blocked } } });
    await db.platformSecuritySettings.deleteMany({});
    await app.close();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await db.$disconnect();
  });

  it('la sesión sustituida por «respuesta perdida» avisa y, si reaparece, cierra todo', async () => {
    const { admin, cookie, auth } = await adminAuth('fix-lost');
    const rotated = await http().post('/admin/auth/refresh').set('Cookie', cookie).expect(200);
    await db.superAdminSession.updateMany({
      where: { superAdminId: admin.id, rotatedAt: { not: null } },
      data: { rotatedAt: new Date(Date.now() - 5 * 60_000) },
    });
    await nextSecond();
    // Alguien con la cookie vieja obtiene una sesión nueva…
    const recovered = await http().post('/admin/auth/refresh').set('Cookie', cookie).expect(200);
    // …y eso deja evento y corta los access tokens anteriores.
    expect(
      await db.securityEvent.count({
        where: { eventType: 'session_recovered', emailAttempted: admin.email },
      }),
    ).toBe(1);
    await http().get('/admin/auth/me').set(auth).expect(401);

    // La persona de verdad presenta la sesión desplazada: se cierra todo.
    await http()
      .post('/admin/auth/refresh')
      .set('Cookie', adminCookie(rotated.headers))
      .expect(401);
    await http()
      .post('/admin/auth/refresh')
      .set('Cookie', adminCookie(recovered.headers))
      .expect(401);
    const reuse = () =>
      db.securityEvent.count({
        where: { eventType: 'refresh_token_reuse', emailAttempted: admin.email },
      });
    expect(await reuse()).toBe(1);
    // Repetir el mismo token ya castigado no genera otro evento.
    await http()
      .post('/admin/auth/refresh')
      .set('Cookie', adminCookie(rotated.headers))
      .expect(401);
    expect(await reuse()).toBe(1);
  });

  it('muchas renovaciones a la vez no dejan sesiones de más', async () => {
    const { admin, cookie } = await adminAuth('fix-race');
    const results = await Promise.all(
      Array.from({ length: 8 }, () => http().post('/admin/auth/refresh').set('Cookie', cookie)),
    );
    expect(results.every((r) => r.status === 200 || r.status === 401)).toBe(true);
    const heirs = await db.superAdminSession.count({
      where: { superAdminId: admin.id, rotatedFromId: { not: null }, revokedAt: null },
    });
    // Una rotación más, como mucho, tres «hermanas» del margen de gracia.
    expect(heirs).toBeLessThanOrEqual(4);
  });

  it('la sesión reutilizada de un usuario de un negocio dice de quién es y avisa', async () => {
    const owner = await registerVerifiedUser(app, 'fixreuse');
    const first = await http().post('/auth/refresh').set('Cookie', owner.refreshCookie).expect(200);
    // Con la heredera ya usada, volver a presentar el original es un reuso real.
    await http().post('/auth/refresh').set('Cookie', userCookie(first.headers)).expect(200);
    await db.session.updateMany({
      where: { userId: owner.userId, revokedReason: 'rotated' },
      data: { revokedAt: new Date(Date.now() - 5 * 60_000) },
    });
    await http().post('/auth/refresh').set('Cookie', owner.refreshCookie).expect(401);
    await http().post('/auth/refresh').set('Cookie', owner.refreshCookie).expect(401);

    const events = await db.securityEvent.findMany({
      where: { eventType: 'refresh_token_reuse', tenantSlugAttempted: owner.slug },
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.emailAttempted).toBe(owner.email);
    const signals = await app.get(SecurityEventsService).activeSignals(5, 15);
    expect(signals).toContainEqual(
      expect.objectContaining({ kind: 'reuse', identifier: owner.email }),
    );
  });

  it('las entradas fallidas al área de clientes dejan evento, cuentan y respetan el bloqueo', async () => {
    const owner = await registerVerifiedUser(app, 'fixportal');
    const email = `fix-portal-${Date.now()}@e2e.local`;
    const customerId = await createCustomer(app, owner.accessToken, { email });
    await db.customer.update({
      where: { id: customerId },
      data: { portalAccessEnabled: true, portalPasswordHash: await argonHash('Secreto123') },
    });
    const ip = nextIp();
    const login = (password: string) =>
      http()
        .post('/portal/login/password')
        .set('X-Forwarded-For', ip)
        .send({ tenantSlug: owner.slug, email, password });

    for (let i = 0; i < 5; i++) await login('mala-12345').expect(401);
    expect(
      await db.securityEvent.count({
        where: { eventType: 'portal_login_failed', emailAttempted: email, ipAddress: ip },
      }),
    ).toBe(5);
    const signals = await app.get(SecurityEventsService).activeSignals(5, 15);
    expect(signals).toContainEqual(expect.objectContaining({ kind: 'ip', identifier: ip }));
    expect(signals).toContainEqual(expect.objectContaining({ kind: 'email', identifier: email }));

    const session = await login('Secreto123').expect(200);
    const { auth } = await adminAuth('fix-portal-admin');
    expect((await block(auth, { kind: 'ip', value: ip, expiresInHours: 1 })).status).toBe(204);
    const denied = await login('Secreto123').expect(401);
    expect(denied.body.code).toBe('portal_login_failed');
    // La IP ya bloqueada deja de salir como alerta pendiente.
    expect(await app.get(SecurityEventsService).activeSignals(5, 15)).toContainEqual(
      expect.objectContaining({ kind: 'ip', identifier: ip, blocked: true }),
    );

    // Bloquear el email cierra además la sesión que ya tenía abierta.
    expect((await block(auth, { kind: 'email', value: email })).status).toBe(204);
    await http().get('/portal/me/profile').set(bearer(session.body.accessToken)).expect(401);
  });

  it('bloquear un email cierra sus sesiones; una IP bloqueada no renueva', async () => {
    const owner = await registerVerifiedUser(app, 'fixblock');
    const other = await registerVerifiedUser(app, 'fixblockip');
    const { auth } = await adminAuth('fix-block-admin');
    const ip = nextIp();

    await block(auth, { kind: 'ip', value: ip, expiresInHours: 1 });
    await http()
      .post('/auth/refresh')
      .set('X-Forwarded-For', ip)
      .set('Cookie', other.refreshCookie)
      .expect(401);
    // Desde otra IP, la misma sesión sigue sirviendo.
    await http().post('/auth/refresh').set('Cookie', other.refreshCookie).expect(200);

    await nextSecond();
    await block(auth, { kind: 'email', value: owner.email, expiresInHours: 1 });
    await http().get('/auth/me').set(bearer(owner.accessToken)).expect(401);
    await http().post('/auth/refresh').set('Cookie', owner.refreshCookie).expect(401);
  });

  it('un código de dos pasos malo del equipo es un evento', async () => {
    const owner = await registerVerifiedUser(app, 'fix2fa');
    const setup = await http()
      .post('/auth/2fa/setup')
      .set(bearer(owner.accessToken))
      .send({ currentPassword: owner.password })
      .expect(201);
    await http()
      .post('/auth/2fa/verify')
      .set(bearer(owner.accessToken))
      .send({ code: generateTotpCode(setup.body.secretBase32) })
      .expect(200);
    const login = await http()
      .post('/auth/login')
      .send({ tenantSlug: owner.slug, email: owner.email, password: owner.password })
      .expect(200);
    const wrong = generateTotpCode(setup.body.secretBase32) === '000000' ? '111111' : '000000';
    await http()
      .post('/auth/2fa/challenge')
      .send({ pendingToken: login.body.pendingToken, code: wrong })
      .expect(403);
    const event = await db.securityEvent.findFirst({
      where: { eventType: 'two_factor_failed', emailAttempted: owner.email },
    });
    expect(event).toMatchObject({ tenantSlugAttempted: owner.slug, reason: 'totp' });
  });

  it('bloqueado en el panel admin: el mismo error que con la contraseña mala', async () => {
    const { auth } = await adminAuth('fix-same-boss');
    const { admin } = await adminAuth('fix-same');
    const ip = nextIp();
    const attempt = () =>
      http()
        .post('/admin/auth/login')
        .set('X-Forwarded-For', ip)
        .send({ email: admin.email, password: 'contraseña-mala-123' });
    const before = await attempt().expect(401);
    // Esa IP tiene sesión de nadie: se bloquea sin más preguntas.
    await block(auth, { kind: 'ip', value: ip, expiresInHours: 1 });
    const after = await attempt().expect(401);
    expect(after.body.code).toBe('invalid_credentials');
    expect(after.body.message).toBe(before.body.message);
  });

  it('con 2FA la entrada al panel queda registrada y sale en la gráfica', async () => {
    const session = await adminAuth('fix-graph');
    const secret = await enableAdminTwoFactor(session);
    const count = async () => {
      const stats = await http()
        .get('/admin/security-events/stats?window=24h')
        .set(session.auth)
        .expect(200);
      return (stats.body.adminLogins as Array<{ success: number; failed: number }>).reduce(
        (sum, b) => ({ success: sum.success + b.success, failed: sum.failed + b.failed }),
        { success: 0, failed: 0 },
      );
    };
    const before = await count();
    const login = await adminLogin(session.admin.email, session.admin.password).expect(200);
    await http()
      .post('/admin/auth/2fa/challenge')
      .send({ pendingToken: login.body.pendingToken, code: 'AAAA-AAAA' })
      .expect(403);
    // El código de la activación ya se gastó: vale el del siguiente tramo.
    await http()
      .post('/admin/auth/2fa/challenge')
      .send({
        pendingToken: login.body.pendingToken,
        code: generateTotpCode(secret, Math.floor(Date.now() / 1000) + 30),
      })
      .expect(200);
    const log = await db.superAdminAuditLog.findFirst({
      where: { superAdminId: session.admin.id, action: 'admin.login.success' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(log?.changes).toMatchObject({ method: 'totp' });
    const after = await count();
    // Una entrada, contada una sola vez, y un fallo.
    expect(after.success - before.success).toBe(1);
    expect(after.failed - before.failed).toBe(1);
  });

  it('el registro dice qué se bloqueó y qué se quitó, y no acorta sin confirmar', async () => {
    const { admin, auth } = await adminAuth('fix-audit');
    const email = `fix-audit-${Date.now()}@e2e.local`;
    expect((await block(auth, { kind: 'email', value: email, reason: 'prueba' })).status).toBe(204);

    const shorter = await block(auth, { kind: 'email', value: email, expiresInHours: 1 });
    expect(shorter.status).toBe(409);
    expect(shorter.body.code).toBe('block_would_shorten');

    const list = await http().get('/admin/security-blocks').set(auth).expect(200);
    const row = list.body.find((b: { value: string }) => b.value === email);
    expect(row).toMatchObject({ expiresAt: null, reason: 'prueba' });
    await http().delete(`/admin/security-blocks/${row.id}`).set(auth).expect(204);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const created = await db.superAdminAuditLog.findFirst({
      where: { superAdminId: admin.id, action: 'admin.security_block.created' },
    });
    expect(created?.changes).toMatchObject({ values: { value: email, reason: 'prueba' } });
    const removed = await db.superAdminAuditLog.findFirst({
      where: { superAdminId: admin.id, action: 'admin.security_block.removed' },
    });
    expect(removed?.changes).toMatchObject({ result: { value: email } });
  });

  it('una IPv6 se bloquea en su forma canónica y la de un super admin pide confirmación', async () => {
    const { auth } = await adminAuth('fix-ipv6');
    const group = Math.floor(Math.random() * 0xfff0 + 1).toString(16);
    const long = `2001:0DB8:0000:0000:0000:0000:0000:${group.padStart(4, '0')}`;
    const short = `2001:db8::${group}`;
    blocked.push(short);
    expect((await block(auth, { kind: 'ip', value: long, expiresInHours: 1 })).status).toBe(204);
    const owner = await registerVerifiedUser(app, 'fixipv6');
    await http()
      .post('/auth/login')
      .set('X-Forwarded-For', short)
      .send({ tenantSlug: owner.slug, email: owner.email, password: owner.password })
      .expect(401);

    const officeIp = nextIp();
    const office = await seedSuperAdmin('fix-office');
    await adminLogin(office.email, office.password).set('X-Forwarded-For', officeIp).expect(200);
    const warned = await block(auth, { kind: 'ip', value: officeIp, expiresInHours: 1 });
    expect(warned.status).toBe(409);
    expect(warned.body.code).toBe('ip_used_by_super_admin');
    const forced = await block(auth, {
      kind: 'ip',
      value: officeIp,
      expiresInHours: 1,
      confirmAdminIp: true,
    });
    expect(forced.status).toBe(204);
  });

  it('activar la 2FA cierra las demás sesiones y regenerar los códigos pide la contraseña', async () => {
    const session = await adminAuth('fix-enable');
    const other = await adminLogin(session.admin.email, session.admin.password).expect(200);
    await nextSecond();
    await enableAdminTwoFactor(session);
    await http().post('/admin/auth/refresh').set('Cookie', adminCookie(other.headers)).expect(401);
    await http().get('/admin/auth/me').set(bearer(other.body.accessToken)).expect(401);
    const mine = await http().post('/admin/auth/refresh').set('Cookie', session.cookie).expect(200);
    const auth = bearer(mine.body.accessToken);

    await http().post('/admin/auth/2fa/recovery-codes/regenerate').set(auth).expect(400);
    const wrong = await http()
      .post('/admin/auth/2fa/recovery-codes/regenerate')
      .set(auth)
      .send({ password: 'no-es-la-buena' })
      .expect(403);
    expect(wrong.body.code).toBe('wrong_password');
  });

  it('desactivar y reactivar no revive tokens, y nadie cierra la sesión de otro', async () => {
    const boss = await adminAuth('fix-boss');
    const victim = await adminAuth('fix-victim');
    await nextSecond();

    // Con la cookie de otro en la petición, cerrar sesión no la toca.
    await http().post('/admin/auth/logout').set(boss.auth).set('Cookie', victim.cookie).expect(204);
    await http().post('/admin/auth/refresh').set('Cookie', victim.cookie).expect(200);

    const fresh = await adminLogin(boss.admin.email, boss.admin.password).expect(200);
    const auth = bearer(fresh.body.accessToken);
    const target = await adminAuth('fix-toggle');
    await nextSecond();
    for (const isActive of [false, true]) {
      await http()
        .patch(`/admin/super-admins/${target.admin.id}/active`)
        .set(auth)
        .send({ isActive, actorPassword: boss.admin.password })
        .expect(200);
    }
    await http().get('/admin/auth/me').set(target.auth).expect(401);
  });

  it('renovar o cerrar la sesión del panel desde la web de un negocio se rechaza', async () => {
    const { cookie } = await adminAuth('fix-origin');
    const res = await http()
      .post('/admin/auth/refresh')
      .set('Origin', 'https://un-negocio.trasteros.pro')
      .set('Cookie', cookie)
      .expect(403);
    expect(res.body.code).toBe('origin_not_allowed');
    await http()
      .post('/admin/auth/refresh')
      .set('Origin', process.env.WEB_BASE_URL ?? 'http://localhost:3000')
      .set('Cookie', cookie)
      .expect(200);
  });

  it('guardar los minutos de las alertas no quita la obligación de 2FA', async () => {
    await db.platformSecuritySettings.deleteMany({});
    await db.platformSecuritySettings.create({
      data: {
        requireAdminTwoFactor: true,
        adminTwoFactorGraceDays: 30,
        adminTwoFactorRequiredSince: new Date(),
      },
    });
    try {
      // En plazo y sin 2FA: puede cambiar las alertas, pero no quitar la obligación.
      const { auth } = await adminAuth('fix-policy');
      await db.superAdmin.updateMany({
        where: { email: { startsWith: 'test-2fa-fix-policy' } },
        data: { createdAt: new Date() },
      });
      const saved = await http()
        .put('/admin/security-settings')
        .set(auth)
        .send({ alertCooldownMinutes: 120 })
        .expect(200);
      expect(saved.body).toMatchObject({
        requireAdminTwoFactor: true,
        adminTwoFactorGraceDays: 30,
        alertCooldownMinutes: 120,
      });
      expect(saved.body.adminTwoFactorDeadline).toBeTruthy();
      const removed = await http()
        .put('/admin/security-settings')
        .set(auth)
        .send({ requireAdminTwoFactor: false });
      expect(removed.status).toBe(400);
      expect(removed.body.code).toBe('own_two_factor_required');
    } finally {
      await db.platformSecuritySettings.deleteMany({});
    }
  });

  it('una contraseña larga sirve para entrar y un email enorme no llega a la tabla', async () => {
    const admin = await seedSuperAdmin('fix-long', `Aa1!${'x'.repeat(150)}`);
    await adminLogin(admin.email, admin.password).expect(200);

    const huge = `${'a'.repeat(5000)}@e2e.local`;
    await http()
      .post('/auth/login')
      .send({ tenantSlug: 'cualquiera', email: huge, password: 'x' })
      .expect(400);
    const reason = `fix-huge-${randomUUID()}`;
    await app.get(SecurityEventsService).record({
      eventType: 'login_failed_email_not_found',
      emailAttempted: huge,
      userAgent: 'u'.repeat(5000),
      reason,
    });
    const row = await db.securityEvent.findFirst({ where: { reason } });
    expect(row?.emailAttempted).toHaveLength(320);
    expect(row?.userAgent).toHaveLength(512);
  });

  it('una invitación vieja de verdad no cuenta como ataque; una inventada, sí', async () => {
    const owner = await registerVerifiedUser(app, 'fixinvite');
    const secret = 'secreto-de-la-invitacion-caducada';
    const invitation = await db.invitation.create({
      data: {
        tenantId: owner.tenantId,
        email: `fix-invite-${Date.now()}@e2e.local`,
        role: 'staff',
        tokenHash: await argonHash(secret),
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    const ip = nextIp();
    const open = (token: string) =>
      http().get(`/invitations/token/${token}`).set('X-Forwarded-For', ip).expect(404);
    await open(`${invitation.id}.${secret}`);
    await open(`${invitation.id}.${secret}`);
    await open(`${randomUUID()}.inventado`);
    await open('esto.no-es-ni-un-id');

    const events = await db.securityEvent.findMany({
      where: { eventType: 'invitation_token_invalid', ipAddress: ip },
    });
    expect(events.map((e) => e.reason).sort()).toEqual([
      'invitation_expired',
      'lookup_failed',
      'lookup_failed',
    ]);
    // Solo cuentan las dos inventadas.
    const signals = await app.get(SecurityEventsService).activeSignals(2, 15);
    expect(signals).toContainEqual(
      expect.objectContaining({ kind: 'ip', identifier: ip, count: 2 }),
    );
  });

  it('una clave de API inventada deja rastro', async () => {
    const ip = nextIp();
    await http()
      .get('/integrations/whoami')
      .set('X-Forwarded-For', ip)
      .set('Authorization', `Bearer sk_live_${randomUUID()}.inventada`)
      .expect(401);
    expect(
      await db.securityEvent.count({ where: { eventType: 'api_key_invalid', ipAddress: ip } }),
    ).toBe(1);
  });

  it('la lista dice de qué negocio es cada evento y filtra por IP', async () => {
    const owner = await registerVerifiedUser(app, 'fixlist');
    const ip = nextIp();
    await http()
      .post('/auth/login')
      .set('X-Forwarded-For', ip)
      .send({ tenantSlug: owner.slug, email: owner.email, password: 'MalaClave123' })
      .expect(401);
    const { auth } = await adminAuth('fix-list-admin');
    const list = await http().get(`/admin/security-events?ipAddress=${ip}`).set(auth).expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({
      emailAttempted: owner.email,
      tenantId: owner.tenantId,
    });
    const stats = await http().get('/admin/security-events/stats?window=7d').set(auth).expect(200);
    expect(stats.body.timeseries).toHaveLength(7);
  });

  it('al anonimizar un negocio sus emails salen de los eventos y los bloqueos', async () => {
    const owner = await registerVerifiedUser(app, 'fixanon');
    const elsewhere = `fix-anon-otro-${Date.now()}@e2e.local`;
    await db.securityEvent.create({
      data: { eventType: 'login_failed_wrong_password', emailAttempted: owner.email },
    });
    await db.securityEvent.create({
      data: { eventType: 'login_failed_wrong_password', emailAttempted: elsewhere },
    });
    await db.securityBlock.create({ data: { kind: 'email', value: owner.email } });

    await eraseSecurityTracesOfTenant(app.get(PrismaAdminService), {
      id: owner.tenantId,
      slug: owner.slug,
    });

    expect(await db.securityEvent.count({ where: { emailAttempted: owner.email } })).toBe(0);
    expect(await db.securityBlock.count({ where: { value: owner.email } })).toBe(0);
    expect(await db.securityEvent.count({ where: { emailAttempted: elsewhere } })).toBe(1);
    await db.securityEvent.deleteMany({ where: { emailAttempted: elsewhere } });
  });
});
