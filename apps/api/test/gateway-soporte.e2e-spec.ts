import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { signedContractFor } from './helpers/contract-fixtures';
import { FakeGateway } from './helpers/fake-gateway';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type {
  AccessGatewayDto,
  AdminGatewayDto,
  AdminGatewaySupportOrderDto,
  GatewayOrderDto,
} from '@storageos/shared';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ?? 'postgresql://storageos:storageos@localhost:5432/storageos';

type Put = Extract<GatewayOrderDto, { kind: 'put' }>;

const FINGERPRINT = 'ab'.repeat(32);
const OTHER_FINGERPRINT = 'cd'.repeat(32);

/**
 * Soporte sin túnel (reiniciar, registros, probar, levantar bloqueo), reencontrar la
 * controladora, certificado nuevo y renumerar al trasladar de trastero.
 */
describe('Gateway de accesos: soporte y operación (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let superadmin: { Authorization: string };
  let support: { Authorization: string };

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const sa = await seedSuperAdmin('gwsoporte');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    superadmin = { Authorization: `Bearer ${login.body.accessToken as string}` };
    const sp = await seedSuperAdmin('gwsoporte-sp');
    await db.superAdmin.update({ where: { id: sp.id }, data: { role: 'support' } });
    const spLogin = await http()
      .post('/admin/auth/login')
      .send({ email: sp.email, password: sp.password });
    support = { Authorization: `Bearer ${spLogin.body.accessToken as string}` };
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
        email: `soporte-${Math.random().toString(36).slice(2, 10)}@e2e.local`,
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
      owner,
      tenantId,
      customerId,
      contract,
      gateway,
      controllerId,
      base: `${base}/${gateway.id}`,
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

  it('soporte: reiniciar, registros sin secretos, probar y permisos', async () => {
    const s = await setup('gws-soporte');
    const { gateway, controllerId, base } = s;

    // Solo el superadmin: soporte y el propio negocio, no.
    await http().post(`${base}/support`).set(support).send({ kind: 'support_restart' }).expect(403);
    await http().post(`${base}/support`).set(s.auth).send({ kind: 'support_restart' }).expect(401);
    await http().get(`${base}/support-orders`).set(support).expect(403);
    // La sonda necesita controladora.
    await http()
      .post(`${base}/support`)
      .set(superadmin)
      .send({ kind: 'support_probe' })
      .expect(400);
    await http()
      .post(`${base}/support`)
      .set(superadmin)
      .send({ kind: 'support_probe', controllerId: '00000000-0000-4000-8000-000000000001' })
      .expect(404);

    // Reiniciar: la orden es del gateway entero, sin controladora.
    const restart = await http()
      .post(`${base}/support`)
      .set(superadmin)
      .send({ kind: 'support_restart' })
      .expect(200);
    expect(restart.body).toMatchObject({ kind: 'support_restart', status: 'pending' });
    // Dos pulsaciones seguidas: la misma orden.
    const again = await http()
      .post(`${base}/support`)
      .set(superadmin)
      .send({ kind: 'support_restart' })
      .expect(200);
    expect(again.body.id).toBe(restart.body.id);

    const orders = await gateway.orders();
    expect(orders).toEqual([
      expect.objectContaining({
        id: restart.body.id,
        kind: 'support_restart',
        controllerId: null,
        expiresInMs: expect.any(Number),
      }),
    ]);
    expect((orders[0] as { expiresInMs: number }).expiresInMs).toBeGreaterThan(200_000);
    await gateway.report(orders, 'applied');

    // Registros: se guardan sin PIN ni contraseñas.
    const logsOrder = await http()
      .post(`${base}/support`)
      .set(superadmin)
      .send({ kind: 'support_logs' })
      .expect(200);
    const [asked] = await gateway.orders();
    expect(asked).toMatchObject({ kind: 'support_logs', controllerId: null });
    const text =
      'inicio\npassword=hunter2 usuario 12#4821# Authorization: Bearer abcdef123456789\nfin';
    await gateway.supportLogs(logsOrder.body.id as string, text).expect(200);
    await gateway.report([asked!], 'applied');
    // Una orden ajena no admite registros.
    await gateway.supportLogs('00000000-0000-4000-8000-000000000009', 'x').expect(400);
    await gateway.supportLogs(restart.body.id as string, 'x').expect(400);

    // Prueba de la controladora: el resultado llega en `detail`.
    const probe = await http()
      .post(`${base}/support`)
      .set(superadmin)
      .send({ kind: 'support_probe', controllerId })
      .expect(200);
    const [probeOrder] = await gateway.orders();
    expect(probeOrder).toMatchObject({ kind: 'support_probe', controllerId });
    await gateway.report(
      [probeOrder!],
      'applied',
      undefined,
      'HTTPS ok · Digest ok · modelo DHI-ASC4202C-D · 3 fichas',
    );

    const list = (await http().get(`${base}/support-orders`).set(superadmin).expect(200))
      .body as AdminGatewaySupportOrderDto[];
    expect(list.map((o) => o.kind)).toEqual(['support_probe', 'support_logs', 'support_restart']);
    const logs = list.find((o) => o.kind === 'support_logs')!;
    expect(logs.status).toBe('applied');
    expect(logs.logs).toContain('inicio');
    expect(logs.logs).not.toContain('hunter2');
    expect(logs.logs).not.toContain('4821');
    expect(logs.logs).not.toContain('abcdef123456789');
    expect(list.find((o) => o.id === probe.body.id)).toMatchObject({
      status: 'applied',
      detail: expect.stringContaining('3 fichas'),
      controllerName: 'Dahua',
    });

    // Todo queda en el registro del superadmin.
    const audit = await db.superAdminAuditLog.findMany({
      where: { action: 'admin.gateway.support_order', targetTenantId: s.tenantId },
    });
    expect(audit.length).toBeGreaterThanOrEqual(3);
  });

  it('soporte: caduca a los 5 minutos si el gateway no la recoge y no estorba a los códigos', async () => {
    const s = await setup('gws-caduca');
    const { gateway, base } = s;
    await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'applied');

    const restart = await http()
      .post(`${base}/support`)
      .set(superadmin)
      .send({ kind: 'support_restart' })
      .expect(200);
    await db.accessOrder.update({
      where: { id: restart.body.id as string },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    // No se manda, y el plan de códigos sigue quieto.
    expect(await gateway.orders()).toEqual([]);
    const list = (await http().get(`${base}/support-orders`).set(superadmin).expect(200))
      .body as AdminGatewaySupportOrderDto[];
    expect(list[0]).toMatchObject({ kind: 'support_restart', status: 'expired' });
  });

  it('levantar bloqueo: el negocio repone el código y el plan de códigos no se mezcla', async () => {
    const s = await setup('gws-unlock');
    const { gateway, controllerId } = s;
    const pin = await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    await gateway.report([put!], 'applied');

    // Un PIN de otro inquilino que no existe: 404.
    await http()
      .post('/access/credentials/00000000-0000-4000-8000-000000000001/unlock')
      .set(s.auth)
      .expect(404);

    const res = await http().post(`/access/credentials/${pin.id}/unlock`).set(s.auth).expect(200);
    expect(res.body).toEqual({ queued: 1 });
    // Dos pulsaciones: no duplica.
    await http().post(`/access/credentials/${pin.id}/unlock`).set(s.auth).expect(200);
    const orders = await gateway.orders();
    expect(orders).toEqual([
      expect.objectContaining({
        kind: 'unlock_user',
        controllerId,
        ref: put!.code.ref,
        expiresInMs: expect.any(Number),
      }),
    ]);
    await gateway.report(orders, 'applied');
    // El código sigue donde estaba: ninguna orden de código nueva.
    expect(await gateway.orders()).toEqual([]);

    // Un acceso suspendido no está en ninguna puerta.
    await http()
      .post(`/access/credentials/${pin.id}/suspend`)
      .set(s.auth)
      .send({ reason: 'prueba' })
      .expect(200);
    const [remove] = await gateway.orders();
    await gateway.report([remove!], 'applied');
    await http().post(`/access/credentials/${pin.id}/unlock`).set(s.auth).expect(409);
  });

  it('reencontrar la controladora: aviso una vez al día y «Usar esta»', async () => {
    const s = await setup('gws-encontrada');
    const { gateway, controllerId } = s;

    // Direcciones que no son de una controladora, rechazadas.
    await gateway
      .status([{ id: controllerId, online: false, foundAddress: 'javascript:alert(1)' }])
      .expect(400);
    await http()
      .post(`/access/controllers/${controllerId}/use-found-address`)
      .set(s.auth)
      .expect(409);

    await gateway
      .status([{ id: controllerId, online: false, foundAddress: 'https://192.168.1.77/' }])
      .expect(200);
    await gateway
      .status([{ id: controllerId, online: false, foundAddress: 'https://192.168.1.77' }])
      .expect(200);
    const [g] = await s.gateways();
    expect(g!.controllers[0]!.foundAddress).toBe('https://192.168.1.77');
    // Un solo aviso por controladora y día.
    expect(await s.notices('access.controller_found')).toHaveLength(1);

    const used = await http()
      .post(`/access/controllers/${controllerId}/use-found-address`)
      .set(s.auth)
      .expect(200);
    expect(used.body).toEqual({ address: 'https://192.168.1.77' });
    const row = await db.accessController.findUniqueOrThrow({ where: { id: controllerId } });
    expect(row.address).toBe('https://192.168.1.77');
    expect(row.foundAddress).toBeNull();
    // El gateway recibe la dirección nueva en su configuración.
    const config = await s.gateway.get('config').expect(200);
    expect(config.body.controllers[0].address).toBe('https://192.168.1.77');

    // Si la controladora vuelve a contestar, no queda dirección «encontrada».
    await gateway
      .status([{ id: controllerId, online: false, foundAddress: 'https://192.168.1.90' }])
      .expect(200);
    await gateway.status([{ id: controllerId, online: true }]).expect(200);
    expect((await s.gateways())[0]!.controllers[0]!.foundAddress).toBeNull();
  });

  it('certificado nuevo: aviso, solo superadmin acepta y solo con la huella vista', async () => {
    const s = await setup('gws-cert');
    const { gateway, controllerId, base } = s;
    await gateway
      .status([
        { id: controllerId, online: false, certChanged: true, certFingerprint: FINGERPRINT },
      ])
      .expect(200);
    // Una huella con formato raro, rechazada.
    await gateway
      .status([{ id: controllerId, online: false, certChanged: true, certFingerprint: 'xyz' }])
      .expect(400);

    expect((await s.gateways())[0]!.controllers[0]!.certChanged).toBe(true);
    expect(await s.notices('access.controller_cert_changed')).toHaveLength(1);
    const dto = (await http().get(`/admin/tenants/${s.tenantId}/gateways`).set(superadmin))
      .body as AdminGatewayDto[];
    expect(dto[0]!.controllers[0]).toMatchObject({
      certChanged: true,
      certFingerprint: FINGERPRINT,
    });

    const path = `${base}/controllers/${controllerId}/accept-cert`;
    await http().post(path).set(support).send({ fingerprint: FINGERPRINT }).expect(403);
    await http().post(path).set(s.auth).send({ fingerprint: FINGERPRINT }).expect(401);
    // La huella que se vio no es la que presenta ahora.
    await http().post(path).set(superadmin).send({ fingerprint: OTHER_FINGERPRINT }).expect(409);
    await http().post(path).set(superadmin).send({ fingerprint: 'corta' }).expect(400);

    const accepted = await http()
      .post(path)
      .set(superadmin)
      .send({ fingerprint: FINGERPRINT.toUpperCase() })
      .expect(200);
    expect(accepted.body).toMatchObject({ kind: 'accept_cert', ref: FINGERPRINT });
    const orders = await gateway.orders();
    expect(orders).toEqual([
      expect.objectContaining({ kind: 'accept_cert', controllerId, ref: FINGERPRINT }),
    ]);
    await gateway.report(orders, 'applied');
    const row = await db.accessController.findUniqueOrThrow({ where: { id: controllerId } });
    expect(row.certChanged).toBe(false);
    expect(row.certFingerprint).toBeNull();
    // Y el gateway ya no lo cuenta: sin orden que aceptar.
    await http().post(path).set(superadmin).send({ fingerprint: FINGERPRINT }).expect(409);
  });

  it('traslado de trastero: el número pasa al del trastero nuevo, se quita el viejo y se avisa', async () => {
    const s = await setup('gws-traslado');
    const { gateway, auth, contract } = s;
    const type = await http()
      .post('/unit-types')
      .set(auth)
      .send({ name: 'Traslado', defaultPriceMonthly: 50 })
      .expect(201);
    const unit = async (code: string) =>
      (
        await http()
          .post('/units')
          .set(auth)
          .send({
            facilityId: contract.facilityId,
            unitTypeId: type.body.id,
            code,
            widthM: 2,
            depthM: 2,
            heightM: 2,
            basePriceMonthly: 50,
          })
          .expect(201)
      ).body.id as string;
    const unit12 = await unit('12');
    const unit40 = await unit('40');
    // El inquilino vive en el 12.
    await http()
      .post(`/contracts/${contract.contractId}/change-unit`)
      .set(auth)
      .send({ newUnitId: unit12 })
      .expect(200);
    const credId = (await s.newPin()).id;
    const numberOf = async () =>
      (await db.accessKeypadNumber.findFirst({ where: { credentialId: credId } }))?.number;
    const waitFor = async <T>(fn: () => Promise<T | undefined | false | null>): Promise<T> => {
      const until = Date.now() + 15_000;
      for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > until) throw new Error('timeout');
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const first = (await gateway.orders()) as Put[];
    expect(first.map((o) => o.code.ref)).toEqual(['12']);
    await gateway.report(first, 'applied');

    // Se traslada al 40.
    await http()
      .post(`/contracts/${contract.contractId}/change-unit`)
      .set(auth)
      .send({ newUnitId: unit40 })
      .expect(200);
    await waitFor(async () => ((await numberOf()) === 40 ? true : undefined));

    // El plan pone el 40 y quita el 12.
    const orders = await gateway.orders();
    expect(orders).toHaveLength(2);
    expect(orders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'put', code: expect.objectContaining({ ref: '40' }) }),
        expect.objectContaining({ kind: 'remove', ref: '12' }),
      ]),
    );
    const put40 = orders.find((o) => o.kind === 'put') as Put;
    expect(put40.code.pin).toBeTruthy();

    // Correo al inquilino con su número nuevo (y sin el PIN).
    const mail = await waitFor(() =>
      db.communication.findFirst({
        where: { tenantId: s.tenantId, source: 'customer_email.keypad_number_changed' },
      }),
    );
    expect(mail.bodyText).toContain('40');
    expect(mail.bodyText).not.toContain(put40.code.pin as string);

    // El 12 queda libre para alquilar, pero su número no se da a otro mientras siga en la puerta.
    const other = await http()
      .post('/customers')
      .set(auth)
      .send({
        customerType: 'individual',
        firstName: 'Leo',
        lastName: 'Gil',
        country: 'ES',
        email: `traslado-${Math.random().toString(36).slice(2, 10)}@e2e.local`,
      })
      .expect(201);
    const otherContract = await http()
      .post('/contracts')
      .set(auth)
      .send({
        customerId: other.body.id,
        unitId: unit12,
        startDate: '2026-01-01',
        priceMonthly: 50,
        depositAmount: 0,
      })
      .expect(201);
    await http()
      .post(`/contracts/${otherContract.body.id as string}/sign`)
      .set(auth)
      .send({})
      .expect(200);
    const otherPin = await http()
      .post('/access/credentials')
      .set(auth)
      .send({ customerId: other.body.id, method: 'pin', allFacilities: true })
      .expect(201);
    const pending = await gateway.orders();
    const newcomer = pending.find((o) => o.kind === 'put' && o.code.ref !== '40') as
      | Put
      | undefined;
    expect(newcomer).toBeDefined();
    expect(newcomer!.code.ref).not.toBe('12');
    expect(otherPin.body.id).toBeTruthy();
    await gateway.report(orders, 'applied');
  });

  it('traslado de trastero: un inquilino con otro trastero más bajo conserva su número', async () => {
    const s = await setup('gws-traslado2');
    const { gateway, auth, contract } = s;
    const type = await http()
      .post('/unit-types')
      .set(auth)
      .send({ name: 'Traslado2', defaultPriceMonthly: 50 })
      .expect(201);
    const mk = async (code: string) =>
      (
        await http()
          .post('/units')
          .set(auth)
          .send({
            facilityId: contract.facilityId,
            unitTypeId: type.body.id,
            code,
            widthM: 2,
            depthM: 2,
            heightM: 2,
            basePriceMonthly: 50,
          })
          .expect(201)
      ).body.id as string;
    const a = await mk('7');
    const b = await mk('30');
    const c = await mk('50');
    await http()
      .post(`/contracts/${contract.contractId}/change-unit`)
      .set(auth)
      .send({ newUnitId: a })
      .expect(200);
    const second = await http()
      .post('/contracts')
      .set(auth)
      .send({
        customerId: s.customerId,
        unitId: b,
        startDate: '2026-01-01',
        priceMonthly: 50,
        depositAmount: 0,
      })
      .expect(201);
    await http()
      .post(`/contracts/${second.body.id as string}/sign`)
      .set(auth)
      .send({})
      .expect(200);
    // El contrato nuevo da su propio acceso al firmar: se descarta para probar con uno solo.
    const until = Date.now() + 5_000;
    while (Date.now() < until) {
      if ((await db.accessCredential.count({ where: { tenantId: s.tenantId } })) > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await db.accessCredential.deleteMany({ where: { tenantId: s.tenantId } });
    const pin = await s.newPin();
    const [put] = (await gateway.orders()) as Put[];
    expect(put!.code.ref).toBe('7');
    await gateway.report([put!], 'applied');
    // El segundo contrato pasa del 30 al 50: el más bajo sigue siendo el 7.
    await http()
      .post(`/contracts/${second.body.id as string}/change-unit`)
      .set(auth)
      .send({ newUnitId: c })
      .expect(200);
    await new Promise((r) => setTimeout(r, 1500));
    expect(
      (await db.accessKeypadNumber.findFirst({ where: { credentialId: pin.id } }))?.number,
    ).toBe(7);
    expect(await gateway.orders()).toEqual([]);
    expect(
      await db.communication.count({
        where: { tenantId: s.tenantId, source: 'customer_email.keypad_number_changed' },
      }),
    ).toBe(0);
  });
});
