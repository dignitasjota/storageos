import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AccessCredentialsService } from '../src/modules/access/access-credentials.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { FakeGateway } from './helpers/fake-gateway';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { AdminGatewayDto, GatewayConfigDto, GatewayOrderDto } from '@storageos/shared';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ?? 'postgresql://storageos:storageos@localhost:5432/storageos';

type Put = Extract<GatewayOrderDto, { kind: 'put' }>;

/**
 * La parte de la nube del gateway de accesos, con uno de mentira que firma de verdad:
 * alta, órdenes con su estado, apertura a distancia, historial y aislamiento.
 */
describe('Gateway de accesos (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let superadmin: { Authorization: string };

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const sa = await seedSuperAdmin('gateway');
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
    // La firma crea su propio código en segundo plano: aquí solo cuentan los de la prueba.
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
    const addDoor = (door: number, extra: object = {}) =>
      http()
        .post(`${base}/${gateway.id}/controllers/${controllerId}/doors`)
        .set(superadmin)
        .send({ door, name: `Puerta ${door}`, ...extra });
    const dto = (await addDoor(1).expect(201)).body as AdminGatewayDto;
    return {
      auth,
      tenantId,
      customerId,
      ...contract,
      base,
      gateway,
      controllerId,
      addDoor,
      deviceId: dto.controllers[0]!.doors[0]!.deviceId,
      detail: async () => (await http().get(base).set(superadmin)).body[0] as AdminGatewayDto,
      newPin: async (extra: object = {}) => {
        const res = await http()
          .post('/access/credentials')
          .set(auth)
          .send({ customerId, method: 'pin', allFacilities: true, ...extra })
          .expect(201);
        return { id: res.body.id as string, pin: res.body.revealedSecret as string };
      },
      syncRows: () =>
        db.accessCredentialSync.findMany({
          where: { tenantId },
          select: { hardwareRef: true, lastError: true, deviceId: true },
        }),
    };
  }

  it('alta: un código, un equipo, y solo entra quien firma', async () => {
    const s = await setup('gw-alta');
    const { gateway } = s;
    const config = (await gateway.get('config').expect(200)).body as GatewayConfigDto;
    expect(config).toMatchObject({
      name: 'Centro',
      timezone: 'Europe/Madrid',
      curfew: null,
      controllers: [
        {
          id: s.controllerId,
          address: 'https://192.168.1.50',
          password: 'Secreta123',
          doors: [{ door: 1, name: 'Puerta 1', contact: false }],
          eventCursor: '',
        },
      ],
    });
    // Lo que ve el super admin no lleva la contraseña.
    expect(JSON.stringify(await s.detail())).not.toContain('Secreta123');

    // Otra clave con su identificador, sin firma, o con la hora mal.
    const impostor = new FakeGateway(app);
    impostor.id = gateway.id;
    expect((await impostor.get('config')).status).toBe(401);
    expect((await http().get('/v1/gateway/config')).status).toBe(401);
    expect((await http().get('/v1/gateway/config').set(s.auth)).status).toBe(401);
    gateway.clockSkew = -3600;
    const late = await gateway.get('config');
    expect(late.status).toBe(401);
    expect(late.body.code).toBe('gateway_clock_skew');
    expect(late.body.details.serverTime).toBeGreaterThan(1_700_000_000);
    gateway.clockSkew = 0;

    // Equipo de repuesto: el código vale una vez (o repetido con la misma clave).
    const renewed = await http()
      .post(`${s.base}/${gateway.id}/enrol-code`)
      .set(superadmin)
      .expect(200);
    const code = renewed.body.code as string;
    expect((await gateway.get('config')).status).toBe(200); // el viejo sigue hasta el cambio
    const spare = new FakeGateway(app);
    expect((await spare.enrol(code.toLowerCase())).status).toBe(200);
    expect((await spare.enrol(code)).status).toBe(200);
    expect((await gateway.get('config')).status).toBe(401);
    const thief = new FakeGateway(app);
    expect((await thief.enrol(code)).body.code).toBe('gateway_code_invalid');

    // Robado: se desconecta en el acto.
    await http().post(`${s.base}/${spare.id}/disconnect`).set(superadmin).expect(200);
    expect((await spare.get('config')).status).toBe(401);
    expect((await spare.enrol(code)).status).toBe(401);
  });

  it('un código pasa por sus estados, y solo está en la puerta cuando ella lo confirma', async () => {
    const s = await setup('gw-codigos');
    const { gateway } = s;
    const credential = await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    expect(put).toMatchObject({
      kind: 'put',
      controllerId: s.controllerId,
      code: { pin: credential.pin, doors: [1], validUntil: null, windows: [], usesLeft: null },
    });
    // Sin trastero de número limpio, la serie 4.
    expect(put!.code.ref).toMatch(/^4\d{3}$/);
    // Hasta que no confirme que la tiene, se le vuelve a mandar la misma.
    expect((await gateway.orders()).map((o) => o.id)).toEqual([put!.id]);
    expect((await s.syncRows())[0]).toMatchObject({ lastError: expect.any(String) });
    expect(await gateway.report([put!], 'delivered')).toBe(1);
    expect(await gateway.orders()).toEqual([]);
    expect((await s.detail()).controllers[0]!.ordersPending).toBe(1);

    expect(await gateway.report([put!], 'applied')).toBe(1);
    expect(await gateway.report([put!], 'applied')).toBe(0); // repetido
    expect(await s.syncRows()).toEqual([
      { hardwareRef: put!.code.ref, lastError: null, deviceId: s.deviceId },
    ]);
    expect((await s.detail()).controllers[0]!.ordersPending).toBe(0);

    // Una puerta más: la misma ficha, con las dos.
    await s.addDoor(2).expect(201);
    const [both] = (await gateway.orders()) as Put[];
    expect(both!.code).toMatchObject({ ref: put!.code.ref, doors: [1, 2] });
    await gateway.report([both!], 'applied');
    expect(await s.syncRows()).toHaveLength(2);

    // Impago: se quita. Hasta que lo confirma, consta que sigue dentro.
    const access = app.get(AccessCredentialsService);
    await access.suspend({
      tenantId: s.tenantId,
      userId: null,
      id: credential.id,
      input: { reason: 'dunning:x' },
      meta: {},
    });
    const [remove] = await gateway.orders();
    expect(remove).toMatchObject({ kind: 'remove', ref: put!.code.ref });
    expect(await s.syncRows()).toHaveLength(2);
    await gateway.report([remove!], 'failed', 'memoria llena');
    expect((await s.detail()).controllers[0]!.ordersFailed).toBe(1);
    expect((await s.syncRows()).map((r) => r.lastError)).toEqual([
      'memoria llena',
      'memoria llena',
    ]);
    expect(await gateway.orders()).toEqual([]); // se reintenta más tarde, no en bucle
    await db.accessOrder.update({
      where: { id: remove!.id },
      data: { finishedAt: new Date(Date.now() - 6 * 60_000) },
    });
    const [again] = await gateway.orders();
    await gateway.report([again!], 'applied');
    expect(await s.syncRows()).toEqual([]);

    // Paga y vuelve.
    await access.resume({ tenantId: s.tenantId, userId: null, id: credential.id, meta: {} });
    expect(await gateway.orders()).toMatchObject([{ kind: 'put', code: { pin: credential.pin } }]);
  });

  it('cambios con el gateway desconectado: al volver, solo el último', async () => {
    const s = await setup('gw-offline');
    const { gateway } = s;
    const credential = await s.newPin();
    const [first] = (await gateway.orders()) as Put[];
    await gateway.report([first!], 'delivered');
    const rotated = await http()
      .post(`/access/credentials/${credential.id}/rotate`)
      .set(s.auth)
      .send({});
    expect(rotated.status).toBeLessThan(300);
    const orders = (await gateway.orders()) as Put[];
    expect(orders).toHaveLength(1);
    expect(orders[0]!.code.pin).toBe(rotated.body.revealedSecret);
    // Lo que diga de la sustituida ya no cuenta.
    expect(await gateway.report([first!], 'applied')).toBe(0);

    // Se revoca antes de que el gateway lo coja del todo: pudo entrar, así que se quita.
    await http().post(`/access/credentials/${credential.id}/revoke`).set(s.auth).send({});
    expect(await gateway.orders()).toMatchObject([{ kind: 'remove', ref: first!.code.ref }]);

    // Uno que nunca llegó a salir no deja rastro.
    const never = await s.newPin();
    await http().post(`/access/credentials/${never.id}/revoke`).set(s.auth).send({});
    expect(await gateway.orders()).toHaveLength(1);

    // Equipo nuevo: no sabe nada del anterior. Se le manda otra vez todo lo que debe estar
    // (también lo que ya estaba en la puerta: los horarios los cumple él) y quitar lo que
    // salió y no debe estar.
    const [pending] = await gateway.orders();
    await gateway.report([pending!], 'delivered');
    const windows = [{ days: [1, 2, 3], start: '09:00', end: '14:00' }];
    await s.newPin({ allowedHours: { windows } });
    const [done] = (await gateway.orders()) as Put[];
    await gateway.report([done!], 'applied');
    expect(await gateway.orders()).toEqual([]);
    const renewed = await http().post(`${s.base}/${gateway.id}/enrol-code`).set(superadmin);
    const spare = new FakeGateway(app);
    await spare.enrol(renewed.body.code as string);
    const resent = await spare.orders();
    expect(resent).toHaveLength(2);
    expect(resent).toContainEqual(
      expect.objectContaining({ kind: 'remove', ref: first!.code.ref }),
    );
    expect(resent).toContainEqual(
      expect.objectContaining({
        kind: 'put',
        code: expect.objectContaining({ ref: done!.code.ref, windows }),
      }),
    );
    expect(resent.map((o) => o.id)).not.toContain(pending!.id);
    expect((await s.syncRows()).map((r) => r.hardwareRef)).toContain(done!.code.ref);
  });

  it('abrir a distancia: despierta al gateway y espera su respuesta', async () => {
    const s = await setup('gw-abrir');
    const { gateway } = s;
    const open = () => http().post(`/access/devices/${s.deviceId}/open`).set(s.auth).send({});

    const waiting = gateway.orders(25);
    await new Promise((r) => setTimeout(r, 400));
    const started = Date.now();
    const opening = open().then((r) => r);
    const [order] = await waiting;
    expect(Date.now() - started).toBeLessThan(3000);
    expect(order).toMatchObject({ kind: 'open', door: 1, controllerId: s.controllerId });
    expect((order as { expiresInMs: number }).expiresInMs).toBeGreaterThan(5000);
    await gateway.report([order!], 'applied');
    expect((await opening).body.dispatched).toBe(true);

    // La controladora la rechaza.
    const rejected = open().then((r) => r);
    const [second] = await gateway.orders(25);
    await gateway.report([second!], 'failed', 'La puerta está cerrada por horario');
    expect((await rejected).body).toMatchObject({
      dispatched: false,
      message: 'La puerta está cerrada por horario',
    });

    // Sin gateway se dice enseguida y no queda nada que abra más tarde.
    await db.gateway.update({
      where: { id: gateway.id },
      data: { lastSeenAt: new Date(Date.now() - 10 * 60_000) },
    });
    const offline = await open();
    expect(offline.body).toMatchObject({
      dispatched: false,
      message: 'El gateway del local no tiene conexión',
    });
    expect(await gateway.orders()).toEqual([]);
  });

  it('una apertura que nadie recoge caduca y no abre después', async () => {
    const s = await setup('gw-caduca');
    await s.gateway.orders(); // está vivo, pero no vuelve a preguntar
    const res = await http().post(`/access/devices/${s.deviceId}/open`).set(s.auth).send({});
    expect(res.body.dispatched).toBe(false);
    expect(await s.gateway.orders()).toEqual([]);
    expect(
      await db.accessOrder.findMany({ where: { controllerId: s.controllerId } }),
    ).toMatchObject([{ kind: 'open', status: 'expired' }]);
  }, 60_000);

  it('historial: quién, sin repetir y sin lo de antes del alta', async () => {
    const s = await setup('gw-historial');
    const { gateway } = s;
    const pass = await s.newPin({ maxUses: 1 });
    const [put] = (await gateway.orders()) as Put[];
    expect(put!.code.usesLeft).toBe(1);
    await gateway.report([put!], 'applied');
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    const event = (id: string, extra: object) => ({
      id,
      at: at(1000),
      ref: null,
      door: 1,
      allowed: true,
      method: 'pin',
      ...extra,
    });
    const batch = {
      controllerId: s.controllerId,
      cursor: '57',
      events: [
        event('50', { at: at(-86_400_000), ref: put!.code.ref }),
        event('55', { ref: put!.code.ref }),
        event('56', { ref: put!.code.ref, at: at(60_000) }), // la misma visita
        event('57', { allowed: false, reason: '16' }),
      ],
    };
    expect((await gateway.post('events', batch).expect(200)).body).toEqual({ imported: 3 });
    expect((await gateway.post('events', batch).expect(200)).body).toEqual({ imported: 0 });
    const logs = await db.accessLog.findMany({
      where: { tenantId: s.tenantId },
      orderBy: { occurredAt: 'asc' },
    });
    expect(logs).toHaveLength(3);
    expect(
      logs.filter((l) => l.customerId === s.customerId && l.result === 'allowed'),
    ).toHaveLength(2);
    expect(logs.filter((l) => l.result === 'denied_invalid_credential')).toHaveLength(1);
    expect(logs.every((l) => l.deviceId === s.deviceId)).toBe(true);
    const used = await db.accessCredential.findUniqueOrThrow({ where: { id: pass.id } });
    expect(used).toMatchObject({ usesCount: 1 });
    const config = (await gateway.get('config')).body as GatewayConfigDto;
    expect(config.controllers[0]!.eventCursor).toBe('57');

    // Acabada la visita, el pase se quita sin esperar a ningún repaso.
    expect(await gateway.orders()).toEqual([]);
    await db.accessCredential.update({
      where: { id: pass.id },
      data: { firstUsedAt: new Date(now - 31 * 60_000) },
    });
    expect(await gateway.orders()).toMatchObject([{ kind: 'remove', ref: put!.code.ref }]);
  });

  it('estado del equipo, cambios de configuración y puertas que no se tocan a mano', async () => {
    const s = await setup('gw-estado');
    const { gateway } = s;
    const before = (await gateway.get('orders?wait=0')).body.configVersion as string;
    await gateway
      .post('status', {
        version: '0.2.0',
        health: { temperatureC: 48.5 },
        controllers: [
          { id: s.controllerId, online: true, model: 'ASC4202C-D', serial: 'X1', doors: 2 },
        ],
      })
      .expect(200);
    const detail = await s.detail();
    expect(detail).toMatchObject({
      isOnline: true,
      version: '0.2.0',
      health: { temperatureC: 48.5 },
      controllers: [{ isOnline: true, model: 'ASC4202C-D', doorCount: 2 }],
    });
    const device = await db.accessDevice.findUniqueOrThrow({ where: { id: s.deviceId } });
    expect(device.isOnline).toBe(true);
    expect(device.lastHeartbeatAt).not.toBeNull();
    const ping = await http().post(`/access/devices/${s.deviceId}/ping`).set(s.auth).send({});
    expect(ping.body).toMatchObject({ supported: true, online: true });

    // El estado no es un cambio de configuración; el toque de queda, sí.
    const same = (await gateway.get('orders?wait=0')).body.configVersion as string;
    expect(same).toBe(before);
    await http()
      .patch(`/facilities/${s.facilityId}`)
      .set(s.auth)
      .send({ accessCurfewEnabled: true, accessCurfewStart: '23:00', accessCurfewEnd: '06:00' })
      .expect(200);
    const started = Date.now();
    const changed = await gateway.get(`orders?wait=25&config=${before}`).expect(200);
    expect(changed.body.configVersion).not.toBe(before);
    expect(Date.now() - started).toBeLessThan(5000);
    expect((await gateway.get('config')).body.curfew).toEqual({ start: '23:00', end: '06:00' });

    // El negocio le cambia el nombre, pero no a qué está conectada.
    const patch = (body: object) =>
      http().patch(`/access/devices/${s.deviceId}`).set(s.auth).send(body);
    expect((await patch({ name: 'Portón' })).status).toBe(200);
    expect((await patch({ provider: 'http' })).body.code).toBe('device_managed_by_gateway');

    // Con códigos dentro, la controladora no se borra; primero se vacían sus puertas.
    await s.newPin();
    await gateway.report(await gateway.orders(), 'applied');
    const url = `${s.base}/${gateway.id}/controllers/${s.controllerId}`;
    expect((await http().delete(url).set(superadmin)).body.code).toBe('controller_has_codes');
    expect((await patch({ isActive: false })).status).toBe(200);
    const removes = await gateway.orders();
    expect(removes.map((o) => o.kind)).toEqual(['remove']);
    await gateway.report(removes, 'applied');
    await http().delete(url).set(superadmin).expect(200);
    expect((await s.detail()).controllers).toEqual([]);
  });

  it('estado en directo: solo de las puertas con contacto', async () => {
    const s = await setup('gw-puerta-estado');
    const { gateway } = s;
    const device = () =>
      http().get(`/access/door?facilityId=${s.facilityId}`).set(s.auth).expect(200);
    const report = (doorStates: object[]) =>
      gateway
        .post('status', {
          version: '1.1.0',
          health: {},
          controllers: [{ id: s.controllerId, online: true, doorStates }],
        })
        .expect(200);

    // Sin contacto no se guarda ni se muestra, aunque el gateway lo mande.
    await report([{ door: 1, state: 'closed' }]);
    expect((await device()).body.devices[0]).toMatchObject({
      gatewayDoor: true,
      doorContact: false,
      doorState: null,
    });

    const before = (await gateway.get('orders?wait=0')).body.configVersion as string;
    await http()
      .patch(`/access/devices/${s.deviceId}`)
      .set(s.auth)
      .send({ doorContact: true })
      .expect(200);
    const config = (await gateway.get('config')).body as GatewayConfigDto;
    expect(config.version).not.toBe(before);
    expect(config.controllers[0]!.doors).toEqual([{ door: 1, name: 'Puerta 1', contact: true }]);

    await report([{ door: 1, state: 'open' }]);
    expect((await device()).body.devices[0]).toMatchObject({ doorState: 'open' });
    // Si deja de venir, no se sabe: no se queda el último.
    await report([]);
    expect((await device()).body.devices[0]).toMatchObject({ doorState: null });
  });

  it('el negocio ve en qué puertas está cada código, y el inquilino si ya vale', async () => {
    const s = await setup('gw-estados');
    const { gateway } = s;
    const get = (path: string) => http().get(path).set(s.auth);
    const gateways = async () => (await get('/access/gateways').expect(200)).body;
    const online = (controller = true) =>
      gateway
        .post('status', {
          version: '1',
          health: {},
          controllers: [{ id: s.controllerId, online: controller }],
        })
        .expect(200);
    await online();
    const pin = await s.newPin();
    const doors = async (id = pin.id) => (await get(`/access/credentials/${id}/doors`)).body;
    expect(await doors()).toMatchObject([
      { doorName: 'Puerta 1', state: 'waiting', reason: null, since: null },
    ]);
    // Aún no hay ninguna orden (el gateway no ha preguntado) y ya consta que falta.
    expect((await gateways())[0].controllers[0].codesPending).toBe(1);
    expect((await s.detail()).controllers[0]!.ordersPending).toBe(1);
    const device = async () =>
      (await get('/access/devices')).body.find((d: { id: string }) => d.id === s.deviceId);
    expect(await device()).toMatchObject({ isOnline: true, lastSeenAt: expect.any(String) });
    await online(false);
    expect((await device()).isOnline).toBe(false);
    expect((await doors())[0]).toMatchObject({ state: 'waiting', reason: 'controller_offline' });
    await online();

    // El inquilino: su código se está activando.
    const link = await http()
      .post(`/customers/${s.customerId}/portal-link`)
      .set(s.auth)
      .expect(201);
    const session = await http()
      .post('/portal/login/consume')
      .send({ token: new URL(link.body.url as string).searchParams.get('token') });
    const portal = async () =>
      (
        await http()
          .get('/portal/me/access')
          .set({ Authorization: `Bearer ${session.body.accessToken as string}` })
      ).body[0] as { activating: boolean };
    expect((await portal()).activating).toBe(true);

    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'failed', 'memoria llena');
    expect((await doors())[0]).toMatchObject({ state: 'failed', error: 'memoria llena' });
    expect(await gateways()).toMatchObject([
      {
        state: 'online',
        controllers: [
          {
            name: 'Dahua',
            isOnline: true,
            doors: ['Puerta 1'],
            codesFailed: 1,
            issues: [{ credentialId: pin.id, holderName: 'Noa Ruiz', error: 'memoria llena' }],
          },
        ],
      },
    ]);
    // Ni direcciones ni contraseñas.
    expect(JSON.stringify(await gateways())).not.toMatch(/192\.168|Secreta123|admin/);

    // Reintentar: se vuelve a pedir ya, sin esperar una hora.
    expect(await gateway.orders()).toEqual([]);
    const retry = await http().post(`/access/gateways/${gateway.id}/retry`).set(s.auth);
    expect(retry.body).toEqual({ retried: 1 });
    const again = await gateway.orders();
    await gateway.report(again, 'applied');
    expect((await doors())[0]).toMatchObject({ state: 'active', since: expect.any(String) });
    expect((await portal()).activating).toBe(false);

    // Uno que empieza mañana: lo tiene el gateway y lo pondrá a su hora.
    const later = await s.newPin({
      expiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    });
    await db.accessCredential.update({
      where: { id: later.id },
      data: { validFrom: new Date(Date.now() + 86_400_000) },
    });
    await gateway.report(await gateway.orders(), 'delivered');
    expect((await doors(later.id))[0]).toMatchObject({ state: 'scheduled' });
    expect((await gateways())[0].controllers[0].codesPending).toBe(0);

    // Una cara no la lee esta controladora: se dice.
    const face = await db.accessCredential.create({
      data: { tenantId: s.tenantId, customerId: s.customerId, method: 'face', status: 'active' },
    });
    expect((await doors(face.id))[0]).toMatchObject({ state: 'unsupported' });

    // Revocado: sigue en la puerta hasta que ella lo confirme.
    await http().post(`/access/credentials/${pin.id}/revoke`).set(s.auth).send({});
    expect((await doors())[0]).toMatchObject({ state: 'removing' });
    await gateway.report(
      (await gateway.orders()).filter((o) => o.kind === 'remove'),
      'applied',
    );
    expect(await doors()).toEqual([]);

    // Otro negocio no ve nada de este.
    const other = await setup('gw-estados-b');
    const foreign = await http().get(`/access/credentials/${later.id}/doors`).set(other.auth);
    expect(foreign.status).toBe(404);
    const foreignRetry = await http().post(`/access/gateways/${gateway.id}/retry`).set(other.auth);
    expect(foreignRetry.status).toBe(404);
  });

  it('una puerta la quita el super admin, y solo sin códigos dentro', async () => {
    const s = await setup('gw-puertas');
    const { gateway } = s;
    const managed = async (req: request.Test) => (await req.set(s.auth)).body.code;
    expect(await managed(http().delete(`/access/devices/${s.deviceId}`))).toBe(
      'device_managed_by_gateway',
    );
    expect(
      await managed(http().post(`/access/devices/${s.deviceId}/regenerate-api-key`).send({})),
    ).toBe('device_managed_by_gateway');

    await s.newPin();
    await gateway.report(await gateway.orders(), 'applied');
    const url = `${s.base}/${gateway.id}/controllers/${s.controllerId}/doors/${s.deviceId}`;
    expect((await http().delete(url).set(superadmin)).body.code).toBe('door_has_codes');
    expect((await http().delete(url).set(s.auth)).status).toBe(401);
    const off = await http()
      .patch(url)
      .set(superadmin)
      .send({ name: 'Portón', isActive: false })
      .expect(200);
    expect((off.body as AdminGatewayDto).controllers[0]!.doors[0]).toMatchObject({
      name: 'Portón',
      isActive: false,
    });
    await gateway.report(await gateway.orders(), 'applied');
    const gone = await http().delete(url).set(superadmin).expect(200);
    expect((gone.body as AdminGatewayDto).controllers[0]!.doors).toEqual([]);
  });

  it('número + PIN: el trastero da el número, las series el resto y un bloqueo avisa', async () => {
    const s = await setup('gw-numero');
    const { gateway } = s;
    await db.unit.update({ where: { id: s.unitId }, data: { code: '12' } });
    const main = await s.newPin();
    // Con gateway y sin cerraduras de solo PIN: 4 cifras, que se teclean tras el número.
    expect(main.pin).toMatch(/^\d{4}$/);
    const extra = await s.newPin({ metadata: { source: 'portal_self_service' } });
    const night = await s.newPin({ metadata: { source: 'night_pass' } });
    const puts = (await gateway.orders()) as Put[];
    // Con número delante el PIN puede repetirse: cada orden se casa por su credencial.
    const codeOf = async (orders: Put[], { id }: { id: string }) => {
      const sent = await db.accessOrder.findMany({
        where: { credentialId: id, kind: 'put' },
        select: { id: true },
      });
      return orders.find((o) => sent.some((s) => s.id === o.id))?.code;
    };
    expect(await codeOf(puts, main)).toMatchObject({ pin: main.pin, ref: '12' });
    expect(await codeOf(puts, extra)).toMatchObject({ pin: extra.pin, ref: '5012' });
    expect(await codeOf(puts, night)).toMatchObject({ pin: night.pin, ref: '9012' });

    // El panel y el área de clientes dicen qué teclear.
    const detail = await http().get(`/access/credentials/${main.id}`).set(s.auth).expect(200);
    expect(detail.body.keypad).toEqual([
      expect.objectContaining({ facilityId: s.facilityId, number: 12 }),
    ]);

    // Otro acceso adicional va a la siguiente casilla; uno de más, a la serie 4.
    const second = await s.newPin({ metadata: { source: 'portal_self_service' } });
    const third = await s.newPin({ metadata: { source: 'portal_self_service' } });
    // A propósito con el mismo PIN que el principal: es otro número.
    const fourth = await s.newPin({ metadata: { source: 'portal_self_service' }, pin: main.pin });
    const more = (await gateway.orders()) as Put[];
    expect(await codeOf(more, second)).toMatchObject({ pin: second.pin, ref: '6012' });
    expect(await codeOf(more, third)).toMatchObject({ pin: third.pin, ref: '7012' });
    expect(await codeOf(more, fourth)).toMatchObject({ pin: main.pin, ref: '4001' });

    // Un acceso sube con su número y se casa con su inquilino.
    await gateway.report([...puts, ...more], 'applied');
    const at = new Date().toISOString();
    await gateway
      .post('events', {
        controllerId: s.controllerId,
        cursor: '2',
        events: [
          { id: '1', at, ref: '12', door: 1, allowed: true, method: 'pin' },
          { id: '2', at, ref: '12', door: 1, allowed: false, method: 'pin', reason: 'locked_out' },
        ],
      })
      .expect(200);
    const logs = await db.accessLog.findMany({ where: { tenantId: s.tenantId } });
    expect(logs.filter((l) => l.credentialId === main.id)).toHaveLength(2);
    const notice = await db.notification.findFirst({
      where: { tenantId: s.tenantId, type: 'access.code_locked' },
    });
    expect(notice?.title).toContain('Puerta 1');

    // Revocado y quitado de la puerta, su número queda libre.
    await http().post(`/access/credentials/${main.id}/revoke`).set(s.auth).send({}).expect(200);
    const [remove] = await gateway.orders();
    expect(remove).toMatchObject({ kind: 'remove', ref: '12' });
    await gateway.report([remove!], 'applied');
    const again = await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    expect(put).toMatchObject({ kind: 'put', code: { pin: again.pin, ref: '12' } });
  });

  it('aislamiento: un gateway no ve ni toca lo de otro', async () => {
    const a = await setup('gw-a');
    const b = await setup('gw-b');
    await a.newPin();
    const ofA = await a.gateway.orders();
    expect(ofA).toHaveLength(1);
    expect(await b.gateway.orders()).toEqual([]);
    expect(await b.gateway.report(ofA, 'applied')).toBe(0);
    const events = { controllerId: a.controllerId, cursor: '9', events: [] };
    expect((await b.gateway.post('events', events)).body.code).toBe('controller_not_found');
    await b.gateway
      .post('status', {
        version: '1',
        controllers: [{ id: a.controllerId, online: true, model: 'pirata' }],
      })
      .expect(200);
    expect((await a.detail()).controllers[0]!.model).toBeNull();

    // Otro centro del mismo negocio: tampoco ve los códigos que no son del suyo.
    const other = await http()
      .post('/facilities')
      .set(a.auth)
      .send({ name: 'Segundo', city: 'Madrid', postalCode: '28001' });
    const second = await http()
      .post(a.base)
      .set(superadmin)
      .send({ facilityId: other.body.id, name: 'Segundo' })
      .expect(201);
    const twin = new FakeGateway(app);
    await twin.enrol(second.body.code as string);
    expect(await twin.orders()).toEqual([]);
    expect(await twin.report(ofA, 'applied')).toBe(0);
    expect(
      (await http().post(a.base).set(superadmin).send({ facilityId: other.body.id, name: 'Otro' }))
        .body.code,
    ).toBe('facility_has_gateway');

    // Y el panel del negocio no llega a la parte del super admin.
    expect((await http().get(a.base).set(a.auth)).status).toBe(401);
  });

  it('equipo perdido: lo desconecta y cambia los PIN del local', async () => {
    const t = await setup('gwlost');
    const email = `gwlost-${Date.now()}@e2e.local`;
    await db.customer.update({ where: { id: t.customerId }, data: { email } });
    const created = await http()
      .post('/access/credentials')
      .set(t.auth)
      .send({
        customerId: t.customerId,
        method: 'pin',
        pin: '4821',
        allowedFacilityIds: [t.facilityId],
        allowedHours: {},
      })
      .expect(201);
    const id = created.body.id as string;
    const before = await db.accessCredential.findUniqueOrThrow({ where: { id } });

    const res = await http().post(`${t.base}/${t.gateway.id}/lost`).set(superadmin).expect(200);

    expect(res.body).toMatchObject({ changed: 1, emailed: 1, failed: 0 });
    const after = await db.accessCredential.findUniqueOrThrow({ where: { id } });
    expect(after.secretHash).not.toBe(before.secretHash);
    expect(
      (await db.gateway.findUniqueOrThrow({ where: { id: t.gateway.id } })).publicKey,
    ).toBeNull();
    const mail = await db.communication.findFirstOrThrow({
      where: { customerId: t.customerId, source: 'access.code_replaced' },
    });
    // El historial no guarda el PIN: solo la marca que se sustituye al enviar.
    expect(mail.bodyText).toContain('[[SECRET-');
  });
});
