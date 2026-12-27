import { PrismaClient } from '@storageos/database';
import { APP_LOCK_IDLE_MINUTES } from '@storageos/shared';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/** El token de acceso muere con su sesión y el bloqueo de la app lo aplica el servidor. */
describe('Sesión del token de acceso y bloqueo de la app (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  type User = Awaited<ReturnType<typeof registerVerifiedUser>>;
  interface Session {
    token: string;
    cookie: string;
  }

  const bearer = (s: Session) => ({ Authorization: `Bearer ${s.token}` });
  const cookieOf = (res: request.Response) =>
    ([] as string[])
      .concat(res.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith('refresh_token='))!
      .split(';')[0]!;

  async function login(user: User): Promise<Session> {
    const res = await http()
      .post('/auth/login')
      .send({ tenantSlug: user.slug, email: user.email, password: user.password })
      .expect(200);
    return { token: res.body.accessToken, cookie: cookieOf(res) };
  }

  async function refresh(s: Session): Promise<Session> {
    const res = await http().post('/auth/refresh').set('Cookie', s.cookie).expect(200);
    return { token: res.body.accessToken, cookie: cookieOf(res) };
  }

  const sessionIdOf = (s: Session) => s.cookie.split('=')[1]!.split('.')[1]!;
  const probe = (s: Session) => http().get('/me/sessions').set(bearer(s));

  it('cerrar otra sesión desde Perfil invalida al momento su token de acceso', async () => {
    const user = await registerVerifiedUser(app, 'sidown');
    const mine = await login(user);
    const other = await login(user);
    await probe(other).expect(200);
    await http()
      .delete(`/me/sessions/${sessionIdOf(other)}`)
      .set({ ...bearer(mine), Cookie: mine.cookie })
      .expect(204);
    const res = await probe(other).expect(401);
    expect(res.body.code).toBe('session_revoked');
    await probe(mine).expect(200);
  });

  it('también el token emitido antes de renovar, sin afectar a la renovación normal', async () => {
    const user = await registerVerifiedUser(app, 'sidrot');
    const mine = await login(user);
    const first = await login(user);
    const renewed = await refresh(first);
    // Otra pestaña sigue con el token anterior: renovar no lo invalida.
    await probe(first).expect(200);
    await probe(renewed).expect(200);
    await http()
      .post('/me/sessions/revoke-others')
      .set({ ...bearer(mine), Cookie: mine.cookie })
      .expect(201);
    await probe(first).expect(401);
    await probe(renewed).expect(401);
    await probe(mine).expect(200);
  });

  it('cerrar sesión y cambiar la contraseña', async () => {
    const user = await registerVerifiedUser(app, 'sidpwd');
    const a = await login(user);
    const b = await login(user);
    await http()
      .post('/auth/logout')
      .set({ ...bearer(a), Cookie: a.cookie })
      .expect(204);
    await probe(a).expect(401);
    await probe(b).expect(200);

    const c = await login(user);
    await http()
      .post('/me/change-password')
      .set({ ...bearer(b), Cookie: b.cookie })
      .send({ currentPassword: user.password, newPassword: 'OtraClave-2026-larga' })
      .expect(204);
    await probe(c).expect(401);
    await probe(b).expect(200);
  });

  it('sin la cookie, «cambiar la contraseña» conserva la sesión del token', async () => {
    const user = await registerVerifiedUser(app, 'sidnocookie');
    const mine = await login(user);
    await http()
      .post('/me/change-password')
      .set(bearer(mine))
      .send({ currentPassword: user.password, newPassword: 'OtraClave-2026-larga' })
      .expect(204);
    await probe(mine).expect(200);
  });

  it('con el id de una sesión ajena no se puede cerrar', async () => {
    const user = await registerVerifiedUser(app, 'sidforeign');
    // Un compañero del mismo negocio, con la misma contraseña.
    const owner = await admin.user.findUniqueOrThrow({ where: { id: user.userId } });
    const email = `companero-${user.userId}@example.com`;
    await admin.user.create({
      data: {
        tenantId: user.tenantId,
        email,
        fullName: 'Compañero',
        passwordHash: owner.passwordHash,
        role: 'staff',
        emailVerifiedAt: new Date(),
      },
    });
    const v = await login({ ...user, email });
    const mine = await login(user);
    const forged = `refresh_token=${user.tenantId}.${sessionIdOf(v)}.x`;
    await http()
      .post('/auth/logout')
      .set({ ...bearer(mine), Cookie: forged })
      .expect(204);
    await probe(v).expect(200);
  });

  // ---------------------------- bloqueo de la app ----------------------------

  const idle = async (userId: string, minutes: number) => {
    const at = new Date(Date.now() - minutes * 60_000);
    await admin.$executeRaw`UPDATE sessions SET app_active_at = ${at} WHERE user_id = ${userId}::uuid AND app_active_at IS NOT NULL`;
  };

  it('tras el periodo sin uso el servidor exige desbloquear, también renovando', async () => {
    const user = await registerVerifiedUser(app, 'lockidle');
    let s = await login(user);
    await http().put('/me/app-lock/pin').set(bearer(s)).send({ pin: '4826' }).expect(204);
    await http().post('/me/app-lock/arm').set(bearer(s)).expect(204);
    await idle(user.userId, APP_LOCK_IDLE_MINUTES + 10);

    const blocked = await probe(s).expect(403);
    expect(blocked.body.code).toBe('app_locked');
    // Renovar sigue funcionando (hace falta un token para desbloquear), pero no abre nada.
    s = await refresh(s);
    await probe(s).expect(403);
    // No se puede quitar el PIN ni volver a armar sin desbloquear antes.
    await http().delete('/me/app-lock/pin').set(bearer(s)).expect(403);
    await http().post('/me/app-lock/arm').set(bearer(s)).expect(403);
    // Lo que hace falta para salir sigue abierto.
    await http().get('/auth/me').set(bearer(s)).expect(200);
    await http().get('/me/app-lock').set(bearer(s)).expect(200);
    await http().post('/me/app-lock/unlock/pin').set(bearer(s)).send({ pin: '0000' }).expect(400);
    await probe(s).expect(403);
    await http().post('/me/app-lock/unlock/pin').set(bearer(s)).send({ pin: '4826' }).expect(200);
    await probe(s).expect(200);
  });

  it('no bloquea sin PIN ni llaves, ni las sesiones que no se han armado', async () => {
    const user = await registerVerifiedUser(app, 'locknone');
    const s = await login(user);
    await http().post('/me/app-lock/arm').set(bearer(s)).expect(204);
    await idle(user.userId, 600);
    await probe(s).expect(200);

    // La web anterior nunca arma: con PIN y todo, sigue como antes.
    const other = await registerVerifiedUser(app, 'lockold');
    const o = await login(other);
    await http().put('/me/app-lock/pin').set(bearer(o)).send({ pin: '4826' }).expect(204);
    await admin.$executeRaw`UPDATE sessions SET last_used_at = now() - interval '2 days' WHERE user_id = ${other.userId}::uuid`;
    await probe(o).expect(200);
  });

  it('una sesión bloqueada tiene salida: entrar con la contraseña', async () => {
    const user = await registerVerifiedUser(app, 'lockexit');
    const s = await login(user);
    await http().put('/me/app-lock/pin').set(bearer(s)).send({ pin: '4826' }).expect(204);
    await http().post('/me/app-lock/arm').set(bearer(s)).expect(204);
    await idle(user.userId, 60);
    await probe(s).expect(403);
    await http()
      .post('/auth/logout')
      .set({ ...bearer(s), Cookie: s.cookie })
      .expect(204);
    await probe(await login(user)).expect(200);
  });
});
