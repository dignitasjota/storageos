import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AccessCredentialsService } from '../src/modules/access/access-credentials.service';
import { DunningService } from '../src/modules/dunning/dunning.service';
import { JOB_DUNNING_EXECUTE_ACTION } from '../src/modules/queues/queues.module';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { signedContractFor } from './helpers/contract-fixtures';
import { FakeGateway } from './helpers/fake-gateway';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { AccessGatewayDto, AdminGatewayDto, GatewayOrderDto } from '@storageos/shared';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ?? 'postgresql://storageos:storageos@localhost:5432/storageos';

type Put = Extract<GatewayOrderDto, { kind: 'put' }>;

/**
 * Lo que pasa en la puerta: inventario de la controladora, reloj, avisos en directo,
 * entradas indebidas y el corte por impago con su estado real.
 */
describe('Gateway de accesos: la puerta (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let superadmin: { Authorization: string };

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const sa = await seedSuperAdmin('gwpuerta');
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

  async function setup(name: string) {
    const owner = await registerVerifiedUser(app, name);
    await setTenantPlan(owner.slug, 'pro');
    await ensureDefaultSeries(app, owner.accessToken);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const me = await http().get('/auth/me').set(auth);
    const tenantId = me.body.tenant.id as string;
    const customer = await http()
      .post('/customers')
      .set(auth)
      .send({
        customerType: 'individual',
        firstName: 'Noa',
        lastName: 'Ruiz',
        country: 'ES',
        email: `puerta-${Math.random().toString(36).slice(2, 10)}@e2e.local`,
      });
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
      .send({ door: 1, name: 'Puerta principal' })
      .expect(201);
    await gateway.status([{ id: controllerId, online: true }]).expect(200);
    return {
      auth,
      tenantId,
      customerId,
      contract,
      gateway,
      controllerId,
      newPin: async () => {
        const res = await http()
          .post('/access/credentials')
          .set(auth)
          .send({ customerId, method: 'pin', allFacilities: true })
          .expect(201);
        return { id: res.body.id as string, pin: res.body.revealedSecret as string };
      },
      gateways: async () =>
        (await http().get('/access/gateways').set(auth).expect(200)).body as AccessGatewayDto[],
      notices: (type: string) =>
        db.notification.findMany({ where: { tenantId, type }, orderBy: { createdAt: 'asc' } }),
    };
  }

  it('inventario: fichas desconocidas, quitar, aviso diario y resincronizar', async () => {
    const s = await setup('gwp-inventario');
    const { gateway, controllerId } = s;
    await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'applied');

    // La controladora tiene lo nuestro y dos fichas ajenas.
    await gateway.inventory(controllerId, [put!.code.ref, '99', 'aabbcc']).expect(200);
    const [g] = await s.gateways();
    expect(g!.controllers[0]!.unknownCount).toBe(2);
    expect(g!.controllers[0]!.unknownRefs.map((u) => u.ref).sort()).toEqual(['99', 'AABBCC']);
    expect(await s.notices('access.unknown_codes')).toHaveLength(1);
    // Otra lectura el mismo día: no avisa otra vez.
    await gateway.inventory(controllerId, [put!.code.ref, '99', 'AABBCC']).expect(200);
    expect(await s.notices('access.unknown_codes')).toHaveLength(1);
    // Sin PIN en ninguna parte.
    expect(JSON.stringify(await db.accessControllerUnknownRef.findMany())).not.toContain(
      put!.code.pin ?? 'x-no-pin',
    );

    // «Quitar»: sale una orden `remove` de esa referencia, sin credencial detrás.
    await http()
      .post(`/access/controllers/${controllerId}/unknown-refs/remove`)
      .set(s.auth)
      .send({ ref: 'AABBCC' })
      .expect(200);
    const orders = await gateway.orders();
    expect(orders).toEqual([
      expect.objectContaining({ kind: 'remove', ref: 'AABBCC', controllerId }),
    ]);
    await gateway.report(orders, 'applied');
    // No se repite aunque el plan lo recalcule.
    expect(await gateway.orders()).toEqual([]);
    await gateway.inventory(controllerId, [put!.code.ref, '99']).expect(200);
    expect((await s.gateways())[0]!.controllers[0]!.unknownCount).toBe(1);
    // Una ficha que ya no está no se puede quitar.
    await http()
      .post(`/access/controllers/${controllerId}/unknown-refs/remove`)
      .set(s.auth)
      .send({ ref: 'AABBCC' })
      .expect(404);

    // «Resincronizar todo»: vuelve a poner el código y quita la desconocida.
    const res = await http()
      .post(`/access/controllers/${controllerId}/resync`)
      .set(s.auth)
      .expect(200);
    expect(res.body).toEqual({ removed: 1 });
    const again = await gateway.orders();
    // El código otra vez, la desconocida y la que ya se quitó antes (se vuelve a quitar).
    expect(again).toHaveLength(3);
    expect(again).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'put',
          code: expect.objectContaining({ ref: put!.code.ref }),
        }),
        expect.objectContaining({ kind: 'remove', ref: '99' }),
        expect.objectContaining({ kind: 'remove', ref: 'AABBCC' }),
      ]),
    );
    await gateway.report(again, 'applied');
    expect(await gateway.orders()).toEqual([]);
    expect((await s.gateways())[0]!.controllers[0]!.unknownCount).toBe(0);
  });

  it('inventario: un código retirado que reaparece se vuelve a quitar y avisa', async () => {
    const s = await setup('gwp-reaparece');
    const { gateway, controllerId } = s;
    const pin = await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    const ref = put!.code.ref;
    await gateway.report([put!], 'applied');
    await app.get(AccessCredentialsService).suspend({
      tenantId: s.tenantId,
      userId: null,
      id: pin.id,
      input: { reason: 'dunning:x' },
      meta: {},
    });
    const [remove] = await gateway.orders();
    // Una lista leída antes de quitarlo (llega tarde) no repite la orden.
    const before = new Date(Date.now() - 1000);
    await gateway.report([remove!], 'applied');
    await gateway.inventory(controllerId, [ref], before).expect(200);
    expect(await gateway.orders()).toEqual([]);
    // Una lista sin él, tampoco.
    await gateway.inventory(controllerId, []).expect(200);
    expect(await gateway.orders()).toEqual([]);
    expect(await s.notices('access.code_reappeared')).toHaveLength(0);

    await gateway.inventory(controllerId, [ref, '99']).expect(200);
    const again = await gateway.orders();
    expect(again).toEqual([expect.objectContaining({ kind: 'remove', ref, controllerId })]);
    expect(await s.notices('access.code_reappeared')).toHaveLength(1);
    // La ajena sigue como desconocida y no se toca; la nuestra no cuenta como ajena.
    expect((await s.gateways())[0]!.controllers[0]!.unknownRefs.map((u) => u.ref)).toEqual(['99']);
    // Y vuelve a constar que está en la puerta hasta que se confirme.
    expect(await db.accessCredentialSync.count({ where: { credentialId: pin.id } })).toBe(1);
    // Otra lectura con la orden en camino no la duplica.
    await gateway.inventory(controllerId, [ref, '99']).expect(200);
    expect((await gateway.orders()).map((o) => o.id)).toEqual(again.map((o) => o.id));
    await gateway.report(again, 'applied');
    expect(await db.accessCredentialSync.count({ where: { credentialId: pin.id } })).toBe(0);

    // Al volver a dar el acceso, el inventario no retira lo que tiene que estar.
    await app
      .get(AccessCredentialsService)
      .resume({ tenantId: s.tenantId, userId: null, id: pin.id, meta: {} });
    await gateway.inventory(controllerId, [ref]).expect(200);
    const back = await gateway.orders();
    expect(back).toEqual([expect.objectContaining({ kind: 'put' })]);
    await gateway.report(back, 'applied');
    await gateway.inventory(controllerId, [ref]).expect(200);
    expect(await gateway.orders()).toEqual([]);
  });

  it('inventario: una ficha ajena quitada a mano que vuelve es desconocida y no se toca', async () => {
    const s = await setup('gwp-ajena');
    const { gateway, controllerId } = s;
    await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'applied');
    await gateway.inventory(controllerId, [put!.code.ref, '99']).expect(200);
    await http()
      .post(`/access/controllers/${controllerId}/unknown-refs/remove`)
      .set(s.auth)
      .send({ ref: '99' })
      .expect(200);
    await gateway.report(await gateway.orders(), 'applied');
    await gateway.inventory(controllerId, [put!.code.ref, '99']).expect(200);
    expect(await gateway.orders()).toEqual([]);
    expect((await s.gateways())[0]!.controllers[0]!.unknownRefs.map((u) => u.ref)).toEqual(['99']);
    expect(await s.notices('access.code_reappeared')).toHaveLength(0);
  });

  it('inventario: no cuenta como desconocido lo que ya pidió TrasterOS, y valida', async () => {
    const s = await setup('gwp-inv2');
    const { gateway, controllerId } = s;
    const pin = await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    // Aún sin aplicar: ya está pedido, no es desconocido.
    await gateway.inventory(controllerId, [put!.code.ref]).expect(200);
    expect((await s.gateways())[0]!.controllers[0]!.unknownCount).toBe(0);
    // Una controladora ajena, 400.
    await gateway.inventory('00000000-0000-4000-8000-000000000001', ['1']).expect(400);
    // Más de 5.000: 400.
    await gateway
      .inventory(
        controllerId,
        Array.from({ length: 5001 }, (_, i) => String(i + 1)),
      )
      .expect(400);
    expect(pin.id).toBeTruthy();
  });

  it('reloj: desfase en la tarjeta, aviso a partir de 120 s y «Poner en hora»', async () => {
    const s = await setup('gwp-reloj');
    const { gateway, controllerId } = s;
    await gateway.status([{ id: controllerId, online: true, clockOffsetSeconds: 30 }]).expect(200);
    expect((await s.gateways())[0]!.controllers[0]!.clockOffsetSeconds).toBe(30);
    expect(await s.notices('access.controller_clock')).toHaveLength(0);

    await gateway.status([{ id: controllerId, online: true, clockOffsetSeconds: 300 }]).expect(200);
    await gateway.status([{ id: controllerId, online: true, clockOffsetSeconds: 310 }]).expect(200);
    expect((await s.gateways())[0]!.controllers[0]!.clockOffsetSeconds).toBe(310);
    expect(await s.notices('access.controller_clock')).toHaveLength(1);

    const created = await http()
      .post(`/access/controllers/${controllerId}/set-clock`)
      .set(s.auth)
      .expect(200);
    // Dos pulsaciones seguidas: la misma orden.
    const twice = await http()
      .post(`/access/controllers/${controllerId}/set-clock`)
      .set(s.auth)
      .expect(200);
    expect(twice.body.id).toBe(created.body.id);
    const orders = await gateway.orders();
    expect(orders).toEqual([
      expect.objectContaining({ kind: 'set_clock', controllerId, id: created.body.id }),
    ]);
    const order = orders[0] as Extract<GatewayOrderDto, { kind: 'set_clock' }>;
    expect(order.expiresInMs).toBeGreaterThan(0);
    expect(order.expiresInMs).toBeLessThanOrEqual(60_000);
    await gateway.report(orders, 'applied');
    const [g] = await s.gateways();
    expect(g!.controllers[0]!.clockOrder).toMatchObject({ status: 'applied' });
    expect(g!.controllers[0]!.clockOffsetSeconds).toBe(0);
    // No toca los códigos.
    expect(await gateway.orders()).toEqual([]);

    // Una que nadie recoge caduca a los 60 s.
    const late = await http()
      .post(`/access/controllers/${controllerId}/set-clock`)
      .set(s.auth)
      .expect(200);
    await db.accessOrder.update({
      where: { id: late.body.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await gateway.orders()).toEqual([]);
    expect((await s.gateways())[0]!.controllers[0]!.clockOrder).toMatchObject({
      status: 'expired',
    });
    // Se rechaza un desfase absurdo.
    await gateway
      .status([{ id: controllerId, online: true, clockOffsetSeconds: 99_999_999 }])
      .expect(400);
  });

  it('avisos en directo: puerta forzada, sin repetir y sin lo viejo', async () => {
    const s = await setup('gwp-avisos');
    const { gateway, controllerId } = s;
    await gateway.alert(controllerId, 1, 'forced').expect(200);
    await gateway.alert(controllerId, 1, 'forced').expect(200);
    const forced = await s.notices('access.door_forced');
    expect(forced).toHaveLength(1);
    expect(forced[0]!.title).toContain('Puerta principal');
    await gateway.alert(controllerId, 1, 'held_open').expect(200);
    await gateway.alert(controllerId, 1, 'tamper').expect(200);
    await gateway.alert(controllerId, 1, 'duress').expect(200);
    expect(await s.notices('access.door_held_open')).toHaveLength(1);
    expect(await s.notices('access.door_tamper')).toHaveLength(1);
    expect(await s.notices('access.door_duress')).toHaveLength(1);
    // Algo de hace dos días ya no avisa; una controladora ajena, tampoco.
    await gateway
      .alert(controllerId, 2, 'forced', new Date(Date.now() - 2 * 86_400_000))
      .expect(200);
    await gateway.alert('00000000-0000-4000-8000-000000000001', 1, 'forced').expect(200);
    expect(await s.notices('access.door_forced')).toHaveLength(1);
    // Tipo desconocido: 400.
    await gateway
      .post('alerts', { controllerId, door: 1, kind: 'x', at: new Date().toISOString() })
      .expect(400);
  });

  it('entradas indebidas: código suspendido o desconocido avisan; el bueno no', async () => {
    const s = await setup('gwp-indebida');
    const { gateway, controllerId } = s;
    const pin = await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'applied');
    const ref = put!.code.ref;
    const at = new Date();
    const ev = (id: string, r: string) => ({
      id,
      at: new Date(at.getTime() + 1000).toISOString(),
      ref: r,
      door: 1,
      allowed: true,
      method: 'pin' as const,
    });

    // Entra con el código bueno: nada.
    await gateway.post('events', { controllerId, cursor: '1', events: [ev('1', ref)] }).expect(200);
    expect(await s.notices('access.improper_entry')).toHaveLength(0);

    // Se suspende (aún está en la puerta) y alguien entra con él.
    await app.get(AccessCredentialsService).suspend({
      tenantId: s.tenantId,
      userId: null,
      id: pin.id,
      input: { reason: 'manual' },
      meta: {},
    });
    await gateway.post('events', { controllerId, cursor: '2', events: [ev('2', ref)] }).expect(200);
    const notices = await s.notices('access.improper_entry');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain('Noa Ruiz');
    expect(notices[0]!.body).toContain('Puerta principal');
    expect(notices[0]!.body).toContain('suspendido');
    // Otro intento en la misma hora: no avisa otra vez.
    await gateway.post('events', { controllerId, cursor: '3', events: [ev('3', ref)] }).expect(200);
    expect(await s.notices('access.improper_entry')).toHaveLength(1);

    // Un código que TrasterOS no conoce.
    await gateway
      .post('events', { controllerId, cursor: '4', events: [ev('4', '777')] })
      .expect(200);
    expect(await s.notices('access.improper_entry')).toHaveLength(2);

    // El registro lo marca; los denegados y las aperturas desde el panel no cuentan.
    const logs = await db.accessLog.findMany({
      where: { tenantId: s.tenantId },
      orderBy: { occurredAt: 'asc' },
    });
    const marks = logs.map((l) => (l.metadata as { improperEntry?: string }).improperEntry);
    expect(marks.filter(Boolean).sort()).toEqual(['suspended', 'suspended', 'unknown']);
    const api = await http().get('/access/logs').set(s.auth).expect(200);
    expect(JSON.stringify(api.body)).toContain('improperEntry');
    await gateway
      .post('events', {
        controllerId,
        cursor: '5',
        events: [
          { ...ev('5', '888'), allowed: false },
          { ...ev('6', '889'), method: 'remote' },
        ],
      })
      .expect(200);
    expect(await s.notices('access.improper_entry')).toHaveLength(2);
  });

  it('barrido de números: muchos rechazos en una puerta avisan una vez', async () => {
    const s = await setup('gwp-barrido');
    const { gateway, controllerId } = s;
    const at = new Date().toISOString();
    const send = (from: number, count: number) =>
      gateway
        .post('events', {
          controllerId,
          cursor: String(from + count),
          events: Array.from({ length: count }, (_, i) => ({
            id: String(from + i),
            at,
            ref: String(100 + from + i),
            door: 1,
            allowed: false,
            method: 'pin' as const,
          })),
        })
        .expect(200);

    // Despistes: no avisa.
    await send(1, 14);
    expect(await s.notices('access.door_bruteforce')).toHaveLength(0);
    await send(15, 1);
    await send(16, 5);
    const notices = await s.notices('access.door_bruteforce');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain('15 códigos rechazados');
  });

  it('corte por impago: «pendiente de llegar» hasta que la orden de quitar se aplica', async () => {
    const s = await setup('gwp-corte');
    const { gateway, controllerId } = s;
    const pin = await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'applied');

    const draft = await http()
      .post('/invoices')
      .set(s.auth)
      .send({
        customerId: s.customerId,
        contractId: s.contract.contractId,
        items: [{ description: 'Cuota', quantity: 1, unitPrice: 100, taxRate: 21 }],
      })
      .expect(201);
    const invoiceId = draft.body.id as string;
    await http().post(`/invoices/${invoiceId}/issue`).set(s.auth).send({}).expect(200);
    await db.invoice.update({
      where: { id: invoiceId },
      data: { status: 'overdue', dueDate: new Date(Date.now() - 20 * 86_400_000) },
    });
    const row = await db.dunningAction.create({
      data: {
        tenantId: s.tenantId,
        invoiceId,
        actionType: 'access_block',
        status: 'scheduled',
        scheduledFor: new Date(Date.now() - 60_000),
      },
    });
    await app
      .get(DunningService)
      .handleJob(JOB_DUNNING_EXECUTE_ACTION, { tenantId: s.tenantId, actionId: row.id });
    expect((await db.accessCredential.findUniqueOrThrow({ where: { id: pin.id } })).status).toBe(
      'suspended',
    );

    // El código aún está en la puerta: pendiente, no «cortado».
    const arrears = await http().get('/arrears').set(s.auth).expect(200);
    expect(arrears.body.rows[0].accessBlocked).toBe(false);
    expect(arrears.body.rows[0].accessCutPendingSince).toEqual(expect.any(String));
    const summary = await http().get(`/access/customers/${s.customerId}`).set(s.auth).expect(200);
    expect(summary.body.cutForDebt).toBe(true);
    expect(summary.body.cutPendingSince).toEqual(expect.any(String));
    const account = await http().get(`/customers/${s.customerId}/account`).set(s.auth).expect(200);
    expect(account.body.overdue.accessCutPendingSince).toEqual(expect.any(String));

    // El gateway recoge la orden de quitar y la controladora la aplica.
    const [remove] = await gateway.orders();
    expect(remove).toMatchObject({ kind: 'remove', ref: put!.code.ref });
    // Recogida pero sin confirmar: sigue pendiente.
    await gateway.report([remove!], 'delivered');
    expect((await http().get('/arrears').set(s.auth).expect(200)).body.rows[0].accessBlocked).toBe(
      false,
    );
    await gateway.report([remove!], 'applied');

    const done = await http().get('/arrears').set(s.auth).expect(200);
    expect(done.body.rows[0].accessBlocked).toBe(true);
    expect(done.body.rows[0].accessCutPendingSince).toBeNull();
    const after = await http().get(`/access/customers/${s.customerId}`).set(s.auth).expect(200);
    expect(after.body.cutPendingSince).toBeNull();
    const accountAfter = await http()
      .get(`/customers/${s.customerId}/account`)
      .set(s.auth)
      .expect(200);
    expect(accountAfter.body.overdue.accessCutPendingSince).toBeNull();
    expect(controllerId).toBeTruthy();
  });
});
