import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { FakeGateway } from './helpers/fake-gateway';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { AdminGatewayDto, CommissioningDto, GatewayOrderDto } from '@storageos/shared';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL!;

type Put = Extract<GatewayOrderDto, { kind: 'put' }>;

/** Asistente de puesta en marcha: gateway, controladora, puerta, código de prueba y retirada. */
describe('Gateway: puesta en marcha (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let superadmin: { Authorization: string };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const sa = await seedSuperAdmin('gwcommission');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    superadmin = { Authorization: `Bearer ${login.body.accessToken as string}` };
  });

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  async function setup(name: string, withController = true) {
    const owner = await registerVerifiedUser(app, name);
    await setTenantPlan(owner.slug, 'pro');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const me = await http().get('/auth/me').set(auth);
    const tenantId = me.body.tenant.id as string;
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const base = `/admin/tenants/${tenantId}/gateways`;
    const created = await http()
      .post(base)
      .set(superadmin)
      .send({ facilityId, name: 'Centro' })
      .expect(201);
    const gateway = new FakeGateway(app);
    await gateway.enrol(created.body.code as string);
    let controllerId = '';
    if (withController) {
      const withC = await http()
        .post(`${base}/${gateway.id}/controllers`)
        .set(superadmin)
        .send({
          name: 'Dahua',
          address: 'https://192.168.1.50/',
          username: 'admin',
          password: 'Secreta123',
        })
        .expect(201);
      controllerId = (withC.body as AdminGatewayDto).controllers[0]!.id;
      await http()
        .post(`${base}/${gateway.id}/controllers/${controllerId}/doors`)
        .set(superadmin)
        .send({ door: 1, name: 'Puerta principal' })
        .expect(201);
      await gateway
        .post('status', {
          version: '1.0.0',
          arch: 'arm64',
          controllers: [{ id: controllerId, online: true, model: 'ASC4202C-D' }],
        })
        .expect(200);
    }
    const url = `/access/gateways/${gateway.id}/commissioning`;
    const get = async () => (await http().get(url).set(auth).expect(200)).body as CommissioningDto;
    const post = (path: string, body: object = {}) =>
      http().post(`${url}${path}`).set(auth).send(body);
    return { auth, tenantId, gateway, controllerId, url, get, post };
  }

  const stepOf = (c: CommissioningDto, key: string) => c.steps.find((s) => s.key === key)!;

  it('recorre los cinco pasos con las órdenes existentes y deja el resumen', async () => {
    const s = await setup('gwc-flujo');
    const { gateway, controllerId } = s;

    const idle = await s.get();
    expect(idle.state).toBe('idle');
    expect(idle.doors).toHaveLength(1);

    // No se puede lanzar nada sin empezar.
    await s.post('/steps/open_door/run').expect(409);
    const started = (await s.post('/start').expect(200)).body as CommissioningDto;
    expect(started.state).toBe('running');
    expect(stepOf(started, 'connection').status).toBe('ok');
    expect(stepOf(started, 'controller').status).toBe('ok');
    expect(stepOf(started, 'open_door')).toMatchObject({ status: 'pending', canRun: true });
    expect(stepOf(started, 'test_code').status).toBe('blocked');
    // Hasta que no estén los anteriores, no se puede completar.
    await s.post('/complete').expect(409);

    // 3) Abrir la puerta: orden `open`, sin hacer todavía → esperando.
    const opening = (await s.post('/steps/open_door/run').expect(200)).body as CommissioningDto;
    expect(stepOf(opening, 'open_door').status).toBe('running');
    const [open] = await gateway.orders();
    expect(open).toMatchObject({ kind: 'open', controllerId, door: 1 });
    // La controladora la rechaza: causa legible y «Reintentar».
    await gateway.report([open!], 'failed', 'https://192.168.1.50/ no abre');
    const failed = await s.get();
    expect(stepOf(failed, 'open_door')).toMatchObject({ status: 'failed', canRun: true });
    expect(stepOf(failed, 'open_door').message).toContain('no lo ha aceptado');
    expect(stepOf(failed, 'open_door').message).not.toContain('192.168');
    await s.post('/steps/open_door/run').expect(200);
    const [open2] = await gateway.orders();
    await gateway.report([open2!], 'applied');
    expect(stepOf(await s.get(), 'open_door').status).toBe('ok');

    // 4) Código de prueba: se crea, la orden `put` llega y se espera la entrada.
    const made = (await s.post('/steps/test_code/run').expect(200)).body as CommissioningDto;
    expect(stepOf(made, 'test_code').status).toBe('running');
    const [put] = (await gateway.orders()) as Put[];
    expect(put).toMatchObject({ kind: 'put', controllerId });
    await gateway.report([put!], 'applied');
    const waiting = await s.get();
    expect(stepOf(waiting, 'test_code')).toMatchObject({ status: 'running', canConfirm: true });
    expect(waiting.testCode?.pin).toMatch(/^\d{4,8}$/);
    // Todavía no se puede retirar.
    expect(stepOf(waiting, 'remove_code').status).toBe('blocked');

    // El gateway cuenta que el código ha entrado: paso hecho sin confirmar a mano.
    await gateway
      .post('events', {
        controllerId,
        cursor: '1',
        events: [
          {
            id: '1',
            at: new Date(Date.now() + 1000).toISOString(),
            ref: put!.code.ref,
            door: 1,
            allowed: true,
            method: 'pin',
          },
        ],
      })
      .expect(200);
    const entered = await s.get();
    expect(stepOf(entered, 'test_code').status).toBe('ok');
    expect(stepOf(entered, 'test_code').message).toContain('ha dejado entrar');

    // 5) Retirar: se revoca y sale la orden `remove`.
    expect(stepOf(entered, 'remove_code')).toMatchObject({ status: 'pending', canRun: true });
    await s.post('/steps/remove_code/run').expect(200);
    expect(stepOf(await s.get(), 'remove_code').status).toBe('running');
    const [remove] = await gateway.orders();
    expect(remove).toMatchObject({ kind: 'remove', ref: put!.code.ref });
    await gateway.report([remove!], 'applied');
    const done = await s.get();
    expect(stepOf(done, 'remove_code').status).toBe('ok');
    expect(done.testCode).toBeNull();

    // Terminar: queda la fecha en el gateway y el resumen.
    const finished = (await s.post('/complete').expect(200)).body as CommissioningDto;
    expect(finished.state).toBe('done');
    expect(finished.commissionedAt).not.toBeNull();
    expect(finished.summary).toContain('Puesta en marcha de');
    expect(finished.summary).toContain('Puerta principal');
    const g = (await http().get('/access/gateways').set(s.auth).expect(200)).body as {
      commissionedAt: string | null;
    }[];
    expect(g[0]!.commissionedAt).not.toBeNull();
    const row = await db.gateway.findUniqueOrThrow({ where: { id: gateway.id } });
    expect(row.commissionedAt).not.toBeNull();
    // Sin PIN en el resumen guardado.
    expect(JSON.stringify(row.commissioning)).not.toMatch(/"pin"/);
  });

  it('confirmar a mano que el código entró, y un fallo de la controladora se explica', async () => {
    const s = await setup('gwc-manual');
    const { gateway } = s;
    await s.post('/start').expect(200);
    await s.post('/steps/open_door/run').expect(200);
    const [open] = await gateway.orders();
    await gateway.report([open!], 'applied');
    await s.post('/steps/test_code/run').expect(200);
    // Sin la orden aplicada no se puede confirmar.
    await s.post('/confirm-entry').expect(409);
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'failed', 'ficha rechazada');
    const failed = await s.get();
    expect(stepOf(failed, 'test_code')).toMatchObject({ status: 'failed', canRun: true });
    expect(stepOf(failed, 'test_code').message).toContain('ficha rechazada');
    // Reintentar crea otro código y la orden vuelve a salir.
    await s.post('/steps/test_code/run').expect(200);
    const again = (await gateway.orders()) as Put[];
    expect(again.length).toBeGreaterThan(0);
    await gateway.report(again, 'applied');
    await s.post('/confirm-entry').expect(200);
    const confirmed = await s.get();
    expect(stepOf(confirmed, 'test_code').status).toBe('ok');
    expect(stepOf(confirmed, 'test_code').message).toContain('a mano');
  });

  it('sin gateway conectado o sin controladora que responda, dice por qué', async () => {
    const s = await setup('gwc-caido');
    // Sin ninguna puerta no se puede empezar.
    const none = await setup('gwc-sinpuerta', false);
    const res = await none.post('/start').expect(400);
    expect(res.body.code).toBe('no_doors');

    await s.post('/start').expect(200);
    // La controladora deja de contestar.
    await s.gateway
      .post('status', {
        version: '1.0.0',
        arch: 'arm64',
        controllers: [{ id: s.controllerId, online: false, error: 'https://192.168.1.50 timeout' }],
      })
      .expect(200);
    const c = await s.get();
    expect(stepOf(c, 'controller')).toMatchObject({ status: 'failed', canRun: true });
    expect(stepOf(c, 'controller').message).not.toContain('192.168');
    expect(stepOf(c, 'open_door').status).toBe('blocked');
    await s.post('/steps/open_door/run').expect(409);

    // El gateway deja de hablar.
    await db.gateway.update({
      where: { id: s.gateway.id },
      data: { lastSeenAt: new Date(Date.now() - 10 * 60_000) },
    });
    const off = await s.get();
    expect(stepOf(off, 'connection')).toMatchObject({ status: 'failed' });
    expect(stepOf(off, 'controller').status).toBe('blocked');
  });

  it('aísla negocios y exige permiso', async () => {
    const a = await setup('gwc-aislaa');
    const b = await setup('gwc-aislab');
    await http().get(a.url).set(b.auth).expect(404);
    await http().post(`${a.url}/start`).set(b.auth).send({}).expect(404);
    await http().get(a.url).expect(401);
  });
});
