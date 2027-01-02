import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AccessCredentialsService } from '../src/modules/access/access-credentials.service';

import { anonymizeNow } from './helpers/anonymize';
import { registerVerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { FakeGateway } from './helpers/fake-gateway';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { AdminGatewayDto, GatewayOrderDto } from '@storageos/shared';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ?? 'postgresql://storageos:storageos@localhost:5432/storageos';

type Put = Extract<GatewayOrderDto, { kind: 'put' }>;

/**
 * Arreglos de la revisión del gateway: equipo de repuesto, órdenes que se pierden,
 * reintentos con freno, números de teclado, borrar el local, accesos con retraso, reloj
 * atrasado, tarjetas que parecen números, errores con la IP interna y desconectar a mitad.
 */
describe('Gateway de accesos: revisión (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let superadmin: { Authorization: string };

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const sa = await seedSuperAdmin('gwrevision');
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

  /** Negocio con un inquilino con contrato, un gateway de alta y una controladora. */
  async function setup(name: string) {
    const owner = await registerVerifiedUser(app, name);
    await setTenantPlan(owner.slug, 'starter');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const me = await http().get('/auth/me').set(auth);
    const tenantId = me.body.tenant.id as string;
    const customer = await http()
      .post('/customers')
      .set(auth)
      .send({ customerType: 'individual', firstName: 'Noa', lastName: 'Ruiz', country: 'ES' });
    const customerId = customer.body.id as string;
    const contract = await signedContractFor(app, owner.accessToken, { id: customerId });
    const until = Date.now() + 15_000;
    while ((await db.accessCredential.count({ where: { tenantId } })) === 0 && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await db.accessCredential.deleteMany({ where: { tenantId } });
    const base = `/admin/tenants/${tenantId}/gateways`;
    const created = await http()
      .post(base)
      .set(superadmin)
      .send({ facilityId: contract.facilityId, name: 'Centro' })
      .expect(201);
    const gateway = new FakeGateway(app);
    await gateway.enrol(created.body.code as string);
    const withController = await http()
      .post(`${base}/${gateway.id}/controllers`)
      .set(superadmin)
      .send({
        name: 'Dahua',
        address: 'https://192.168.1.50/',
        username: 'admin',
        password: 'Secreta123',
      })
      .expect(201);
    const controllerId = (withController.body as AdminGatewayDto).controllers[0]!.id;
    await http()
      .post(`${base}/${gateway.id}/controllers/${controllerId}/doors`)
      .set(superadmin)
      .send({ door: 1, name: 'Puerta 1' })
      .expect(201);
    const online = (on = true) =>
      gateway
        .post('status', {
          version: '1',
          health: {},
          controllers: [{ id: controllerId, online: on }],
        })
        .expect(200);
    await online();
    return {
      auth,
      tenantId,
      customerId,
      ...contract,
      base,
      gateway,
      controllerId,
      online,
      newPin: async (extra: object = {}) => {
        const res = await http()
          .post('/access/credentials')
          .set(auth)
          .send({ customerId, method: 'pin', allFacilities: true, ...extra })
          .expect(201);
        return { id: res.body.id as string, pin: res.body.revealedSecret as string };
      },
      orderRows: () =>
        db.accessOrder.findMany({
          where: { controllerId, kind: { not: 'open' } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
    };
  }

  const suspend = (tenantId: string, id: string) =>
    app.get(AccessCredentialsService).suspend({
      tenantId,
      userId: null,
      id,
      input: { reason: 'dunning:x' },
      meta: {},
    });
  const resume = (tenantId: string, id: string) =>
    app.get(AccessCredentialsService).resume({ tenantId, userId: null, id, meta: {} });

  it('equipo de repuesto: lo que se cortó con el viejo averiado se quita de la puerta', async () => {
    const s = await setup('gwr-repuesto');
    const { gateway } = s;
    const pin = await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'applied');
    // Impago y pago: poner, quitar y volver a poner, todo confirmado.
    await suspend(s.tenantId, pin.id);
    const [removed] = await gateway.orders();
    expect(removed).toMatchObject({ kind: 'remove', ref: put!.code.ref });
    await gateway.report([removed!], 'applied');
    await resume(s.tenantId, pin.id);
    const [back] = await gateway.orders();
    expect(back).toMatchObject({ kind: 'put', code: { ref: put!.code.ref } });
    await gateway.report([back!], 'applied');

    // La Raspberry se muere (deja de preguntar) y el moroso vuelve a dejar de pagar.
    await suspend(s.tenantId, pin.id);

    // Equipo nuevo: lo primero, quitar ese código de la controladora.
    const renewed = await http().post(`${s.base}/${gateway.id}/enrol-code`).set(superadmin);
    const spare = new FakeGateway(app);
    await spare.enrol(renewed.body.code as string);
    const orders = await spare.orders();
    expect(orders).toEqual([
      expect.objectContaining({ kind: 'remove', ref: put!.code.ref, controllerId: s.controllerId }),
    ]);
    await spare.report(orders, 'applied');
    expect(await spare.orders()).toEqual([]);
  });

  it('almacén local perdido: se le vuelven a mandar los códigos', async () => {
    const s = await setup('gwr-almacen');
    const { gateway } = s;
    await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'applied');
    expect(await gateway.orders()).toEqual([]);

    await gateway
      .post('status', { version: '0.1.0', health: {}, controllers: [], storeReset: true })
      .expect(200);
    expect(await gateway.orders()).toEqual([
      expect.objectContaining({
        kind: 'put',
        code: expect.objectContaining({ ref: put!.code.ref }),
      }),
    ]);
  });

  it('lo recogido y sin noticias se vuelve a mandar, y «Reintentar» también lo coge', async () => {
    const s = await setup('gwr-perdida');
    const { gateway } = s;
    await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'delivered');
    expect(await gateway.orders()).toEqual([]);
    // Pasada media hora sin resultado, se pide otra vez (otra orden).
    await db.accessOrder.update({
      where: { id: put!.id },
      data: { deliveredAt: new Date(Date.now() - 31 * 60_000) },
    });
    const [again] = (await gateway.orders()) as Put[];
    expect(again).toMatchObject({ kind: 'put', code: { ref: put!.code.ref } });
    expect(again!.id).not.toBe(put!.id);
    const rows = await s.orderRows();
    expect(rows.find((o) => o.id === put!.id)?.status).toBe('superseded');
    expect(rows.find((o) => o.id === again!.id)?.attempt).toBe(2);
    // El resultado tardío de la vieja ya no cuenta.
    expect(await gateway.report([put!], 'applied')).toBe(0);

    // «Reintentar» con una recogida vieja: también se vuelve a mandar ya.
    await gateway.report([again!], 'delivered');
    await db.accessOrder.update({
      where: { id: again!.id },
      data: { deliveredAt: new Date(Date.now() - 40 * 60_000) },
    });
    const gateways = (await http().get('/access/gateways').set(s.auth).expect(200)).body;
    expect(gateways[0].controllers[0].codesFailed).toBe(1);
    const retry = await http().post(`/access/gateways/${gateway.id}/retry`).set(s.auth);
    expect(retry.body).toEqual({ retried: 1 });
    expect(await gateway.orders()).toHaveLength(1);
  });

  it('un rechazo avisa al equipo, se reintenta cada vez más espaciado y nada sin controladora', async () => {
    const s = await setup('gwr-freno');
    const { gateway } = s;
    await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'failed', 'dial tcp 192.168.1.50:80: connection refused');
    const notices = () =>
      db.notification.findMany({ where: { tenantId: s.tenantId, type: 'access.code_rejected' } });
    const [notice] = await notices();
    expect(notice?.title).toContain('Noa Ruiz');
    // Sin la dirección interna de la controladora.
    expect(notice?.body).not.toContain('192.168');
    const gateways = (await http().get('/access/gateways').set(s.auth).expect(200)).body;
    expect(JSON.stringify(gateways)).not.toContain('192.168');
    expect(gateways[0].controllers[0].issues[0].error).toContain('connection refused');
    // El estado de la controladora: el negocio lo ve sin la dirección, el super admin entero.
    await gateway
      .post('status', {
        version: '1',
        health: {},
        controllers: [
          { id: s.controllerId, online: false, error: 'No responde en 192.168.1.50:80' },
        ],
      })
      .expect(200);
    const seen = (await http().get('/access/gateways').set(s.auth).expect(200)).body;
    expect(seen[0].controllers[0].lastError).toBe('No responde en la controladora');
    const admin = (await http().get(s.base).set(superadmin).expect(200)).body as AdminGatewayDto[];
    expect(admin[0]!.controllers[0]!.lastError).toBe('No responde en 192.168.1.50:80');
    await s.online(true);

    const ago = (min: number) => new Date(Date.now() - min * 60_000);
    const last = async () => (await s.orderRows()).at(-1)!;
    // Primer reintento: a la hora.
    await db.accessOrder.update({ where: { id: put!.id }, data: { finishedAt: ago(61) } });
    const [second] = await gateway.orders();
    expect((await last()).attempt).toBe(2);
    await gateway.report([second!], 'failed', 'memoria llena');
    expect(await notices()).toHaveLength(1); // un solo aviso por racha
    // El segundo espera dos horas.
    await db.accessOrder.update({ where: { id: second!.id }, data: { finishedAt: ago(61) } });
    expect(await gateway.orders()).toEqual([]);
    await db.accessOrder.update({ where: { id: second!.id }, data: { finishedAt: ago(121) } });
    // Con la controladora sin conexión no se reintenta.
    await s.online(false);
    expect(await gateway.orders()).toEqual([]);
    await s.online(true);
    expect(await gateway.orders()).toHaveLength(1);
    expect((await last()).attempt).toBe(3);
  });

  it('los números de un local no se gastan en códigos de otro, y mirar no escribe', async () => {
    const s = await setup('gwr-numeros');
    const other = await http()
      .post('/facilities')
      .set(s.auth)
      .send({ name: 'Segundo', city: 'Madrid', postalCode: '28001' })
      .expect(201);
    // Un acceso solo del otro local, y uno de este creado sin pasar por el alta.
    const foreign = await s.newPin({ allFacilities: false, allowedFacilityIds: [other.body.id] });
    const local = await db.accessCredential.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        method: 'pin',
        status: 'active',
        secretHash: 'x',
        secretEncrypted: 'no-se-usa',
        allowedFacilityIds: [],
      },
    });
    const numbers = (credentialId: string) =>
      db.accessKeypadNumber.count({ where: { credentialId, facilityId: s.facilityId } });
    expect(await numbers(foreign.id)).toBe(0);

    // Las pantallas cuentan el que falta pero no le dan número.
    const gateways = (await http().get('/access/gateways').set(s.auth).expect(200)).body;
    expect(gateways[0].controllers[0].codesPending).toBe(1);
    await http().get(`/access/credentials/${local.id}/doors`).set(s.auth).expect(200);
    await http().get(`/admin/tenants/${s.tenantId}/gateways`).set(superadmin).expect(200);
    expect(await numbers(local.id)).toBe(0);
    expect(await numbers(foreign.id)).toBe(0);
    const doors = (await http().get(`/access/credentials/${local.id}/doors`).set(s.auth)).body;
    expect(doors).toMatchObject([{ state: 'waiting' }]);
  });

  it('un acceso que llega tarde no se apunta a quien tiene hoy ese número', async () => {
    const s = await setup('gwr-tarde');
    const { gateway } = s;
    // Lleva días dada de alta: lo de hace una hora no es historial anterior.
    await db.accessController.update({
      where: { id: s.controllerId },
      data: { createdAt: new Date(Date.now() - 3 * 86_400_000) },
    });
    const pass = await s.newPin({ maxUses: 1, metadata: { source: 'night_pass' } });
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'applied');
    const event = (id: string, msAgo: number) => ({
      id,
      at: new Date(Date.now() - msAgo).toISOString(),
      ref: put!.code.ref,
      door: 1,
      allowed: true,
      method: 'pin',
    });
    await gateway
      .post('events', {
        controllerId: s.controllerId,
        cursor: '1',
        events: [event('1', 3_600_000)],
      })
      .expect(200);
    const log = await db.accessLog.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    expect(log.credentialId).toBeNull();
    expect(
      (await db.accessCredential.findUniqueOrThrow({ where: { id: pass.id } })).usesCount,
    ).toBe(0);
    // Uno de ahora sí es suyo.
    await gateway
      .post('events', { controllerId: s.controllerId, cursor: '2', events: [event('2', 0)] })
      .expect(200);
    expect(
      (await db.accessCredential.findUniqueOrThrow({ where: { id: pass.id } })).usesCount,
    ).toBe(1);
  });

  it('con la hora de la controladora atrasada, los accesos se guardan marcados y se avisa una vez', async () => {
    const s = await setup('gwr-reloj');
    const { gateway } = s;
    const controller = await db.accessController.findUniqueOrThrow({
      where: { id: s.controllerId },
    });
    const old = new Date(controller.createdAt.getTime() - 86_400_000).toISOString();
    const event = (id: string, at: string) => ({
      id,
      at,
      ref: null,
      door: 1,
      allowed: true,
      method: 'card',
    });
    const send = (cursor: string, events: object[]) =>
      gateway.post('events', { controllerId: s.controllerId, cursor, events }).expect(200);
    // Primera tanda: lo antiguo es historial anterior al alta y no entra.
    expect(
      (await send('10', [event('5', old), event('10', new Date().toISOString())])).body,
    ).toEqual({ imported: 1 });
    // Después llega un registro nuevo con fecha de antes del alta: reloj atrasado.
    expect((await send('11', [event('11', old)])).body).toEqual({ imported: 1 });
    expect((await send('12', [event('12', old)])).body).toEqual({ imported: 1 });
    const marked = await db.accessLog.findMany({
      where: { tenantId: s.tenantId, metadata: { path: ['clockBehind'], equals: true } },
    });
    expect(marked).toHaveLength(2);
    expect(
      await db.notification.count({
        where: { tenantId: s.tenantId, type: 'access.controller_clock_behind' },
      }),
    ).toBe(1);
  });

  it('borrar el local o anonimizar: no con códigos en las puertas ni el gateway conectado', async () => {
    const s = await setup('gwr-borrar');
    const { gateway } = s;
    await s.newPin();
    await gateway.report(await gateway.orders(), 'applied');
    const preview = await http()
      .get(`/facilities/${s.facilityId}/delete-preview`)
      .set(s.auth)
      .expect(200);
    expect(preview.body.blockers).toContainEqual(
      expect.objectContaining({ kind: 'gateway_codes', count: 1 }),
    );
    const anon = await http()
      .get(`/admin/tenants/${s.tenantId}/anonymize-preview`)
      .set(superadmin)
      .expect(200);
    expect(anon.body.warnings).toContainEqual(
      expect.objectContaining({ code: 'gateway_connected' }),
    );
    const refused = await http()
      .post(`/admin/tenants/${s.tenantId}/anonymize`)
      .set(superadmin)
      .send({ reason: 'RGPD de prueba', ...(await anonymizeNow(db, s.tenantId)) });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('gateway_connected');
    expect((await db.tenant.findUniqueOrThrow({ where: { id: s.tenantId } })).deletedAt).toBeNull();
  });

  it('una tarjeta con número de teclado no se guarda', async () => {
    const s = await setup('gwr-tarjeta');
    const card = (rfidUid: string) =>
      http()
        .post('/access/credentials')
        .set(s.auth)
        .send({ customerId: s.customerId, method: 'rfid', rfidUid, allFacilities: true });
    for (const uid of ['4001', '9012', '40000']) {
      const res = await card(uid);
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('número de usuario del teclado');
    }
    expect((await card('04001')).status).toBe(201);
    expect((await card('A1B2C3D4')).status).toBe(201);
  });

  it('una cerradura que lee el PIN solo avisa de que los PIN de 4 cifras no le valen', async () => {
    const s = await setup('gwr-cerradura');
    await s.newPin();
    const lock = (extra: object = {}) =>
      http()
        .post('/access/devices')
        .set(s.auth)
        .send({
          facilityId: s.facilityId,
          type: 'door',
          name: 'Portón',
          hardwareId: `porton-${Date.now()}`,
          ...extra,
        });
    const refused = await lock();
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('keypad_pins_exist');
    expect((await lock({ acceptKeypadPins: true })).status).toBe(201);
  });

  it('desconectar corta la espera larga: no sale ninguna orden después', async () => {
    const s = await setup('gwr-desconectar');
    const { gateway } = s;
    const waiting = gateway.get('orders?wait=25').then((r) => r);
    await new Promise((r) => setTimeout(r, 400));
    const started = Date.now();
    await http().post(`${s.base}/${gateway.id}/disconnect`).set(superadmin).expect(200);
    await s.newPin(); // algo que mandar, por si acaso
    const res = await waiting;
    expect(res.status).toBe(401);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
