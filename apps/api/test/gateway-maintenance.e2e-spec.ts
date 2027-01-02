import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { GatewayMaintenanceHub } from '../src/modules/access/gateway/gateway-maintenance-hub';
import { GatewayMaintenanceService } from '../src/modules/access/gateway/gateway-maintenance.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { FakeGateway } from './helpers/fake-gateway';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type {
  GatewayMaintenanceAgentDto,
  GatewayMaintenanceOpenResultDto,
  GatewayMaintenanceOverviewDto,
} from '@storageos/shared';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL!;
const SSH_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHpe2eTestKeyForMaintenance jota@mac';
const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyOfTheGatewayTunnel root@gw';
const GW_WG_KEY = 'Z2F0ZXdheS13Zy1wdWJsaWMta2V5LWUyZS10ZXN0LTE=';

/**
 * Mantenimiento a distancia: el super admin abre una sesión, el gateway la ve, levanta el
 * túnel y avisa; se cierra desde el panel, por el gateway, al vencer o al desconectarlo.
 */
describe('Mantenimiento de gateways (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let superadmin: { Authorization: string };
  let adminPassword: string;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const sa = await seedSuperAdmin('gwmaint');
    adminPassword = sa.password;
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

  it('abrir, levantar el túnel, entrar y cerrar', async () => {
    const hub = app.get(GatewayMaintenanceHub);
    const owner = await registerVerifiedUser(app, 'gwmaint');
    await setTenantPlan(owner.slug, 'starter');
    const me = await http()
      .get('/auth/me')
      .set({ Authorization: `Bearer ${owner.accessToken}` });
    const tenantId = me.body.tenant.id as string;
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const base = `/admin/tenants/${tenantId}/gateways`;
    const created = await http()
      .post(base)
      .set(superadmin)
      .send({ facilityId, name: 'Centro norte' })
      .expect(201);
    const gatewayId = created.body.gateway.id as string;
    const maint = `${base}/${gatewayId}/maintenance`;
    const open = (body: object = { reason: 'Revisar la controladora' }) =>
      http()
        .post(maint)
        .set(superadmin)
        .send({ passwordOrCode: adminPassword, ...body });

    // Sin equipo dado de alta no hay a qué entrar.
    expect((await open()).body.code).toBe('gateway_not_enrolled');
    const gateway = new FakeGateway(app);
    await gateway.enrol(created.body.code as string);

    // Sin clave SSH tampoco.
    expect((await open()).body.code).toBe('ssh_key_required');
    await http()
      .put('/admin/gateway-maintenance/ssh-key')
      .set(superadmin)
      .send({ sshPublicKey: `command="sh" ${SSH_KEY}` })
      .expect(400);
    await http()
      .put('/admin/gateway-maintenance/ssh-key')
      .set(superadmin)
      .send({ sshPublicKey: SSH_KEY })
      .expect(403);
    await http()
      .put('/admin/gateway-maintenance/ssh-key')
      .set(superadmin)
      .send({ sshPublicKey: SSH_KEY, passwordOrCode: 'no-es-esta' })
      .expect(403);
    await http()
      .put('/admin/gateway-maintenance/ssh-key')
      .set(superadmin)
      .send({ sshPublicKey: SSH_KEY, passwordOrCode: adminPassword })
      .expect(200);
    const key = await http().get('/admin/gateway-maintenance/ssh-key').set(superadmin).expect(200);
    expect(key.body.sshPublicKey).toBe(SSH_KEY);

    // Abrir: la configuración del técnico sale una vez.
    expect((await open({ reason: 'x' })).status).toBe(400);
    const opened = await open({ reason: 'Revisar la controladora', durationMinutes: 30 });
    expect(opened.status).toBe(201);
    const result = opened.body as GatewayMaintenanceOpenResultDto;
    const { session } = result;
    expect(session.state).toBe('waiting');
    expect(result.wireguardConfig).toContain('Endpoint = vpn.test:51820');
    expect(result.wireguardConfig).toContain(`ssh -p 2222 trasteros-soporte@`);
    expect(result.wireguardConfig).toContain(`AllowedIPs = ${session.gatewayAddress}/32`);
    expect(result.wireguardConfig).toMatch(/PrivateKey = [A-Za-z0-9+/]{43}=/);
    expect(result.fileName).toMatch(/^trst-[0-9a-f]{8}\.conf$/);
    expect(hub.stubSessions.get(session.id)?.gatewayPublicKey).toBeNull();
    // La clave privada no se guarda.
    const row = await db.gatewayMaintenanceSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(result.wireguardConfig).not.toContain(row.technicianPublicKey);
    expect((await open()).body.code).toBe('maintenance_already_open');

    // El gateway la ve con todo lo que necesita.
    const agent = (await gateway.get('maintenance').expect(200)).body as GatewayMaintenanceAgentDto;
    expect(agent.session).toMatchObject({
      id: session.id,
      address: session.gatewayAddress,
      sshKeys: [SSH_KEY],
      hub: { endpoint: 'vpn.test:51820', address: '10.99.0.1' },
    });
    expect(agent.session?.technicianAddress).toBe(row.technicianAddress);

    // El concentrador no da su clave justo ahora: un error, no «no hay sesión» (con eso el
    // gateway cerraría la que tiene abierta).
    hub.stubKeyDown = true;
    const down = await gateway.get('maintenance');
    expect(down.status).toBe(503);
    expect(down.body.code).toBe('maintenance_hub_unavailable');
    hub.stubKeyDown = false;
    // El concentrador sabe hasta cuándo vale: la quita solo al vencer.
    expect(hub.stubSessions.get(session.id)?.expiresAt).toBe(session.expiresAt);

    // Túnel listo.
    await gateway
      .post(`maintenance/${session.id}/ready`, { publicKey: 'corta', sshHostKey: HOST_KEY })
      .expect(400);
    await gateway
      .post(`maintenance/${session.id}/ready`, { publicKey: GW_WG_KEY, sshHostKey: HOST_KEY })
      .expect(200);
    expect(hub.stubSessions.get(session.id)?.gatewayPublicKey).toBe(GW_WG_KEY);
    const ready = (await http().get(maint).set(superadmin).expect(200))
      .body as GatewayMaintenanceOverviewDto;
    expect(ready.available).toBe(true);
    expect(ready.current?.state).toBe('ready');
    expect(ready.current?.ssh).toEqual({
      command: `ssh -p 2222 trasteros-soporte@${session.gatewayAddress}`,
      knownHosts: `[${session.gatewayAddress}]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyOfTheGatewayTunnel`,
    });

    // El concentrador pide las sesiones con el secreto interno.
    await http().get('/internal/gateway-maintenance/peers').expect(401);
    const peers = await http()
      .get('/internal/gateway-maintenance/peers')
      .set('x-internal-token', process.env.INTERNAL_API_TOKEN!)
      .expect(200);
    expect(peers.body).toContainEqual(
      expect.objectContaining({ sessionId: session.id, gatewayPublicKey: GW_WG_KEY }),
    );

    // Cerrar desde el panel.
    await http().post(`${maint}/${session.id}/close`).set(superadmin).expect(204);
    expect((await gateway.get('maintenance').expect(200)).body.session).toBeNull();
    expect(hub.stubSessions.has(session.id)).toBe(false);
    await gateway
      .post(`maintenance/${session.id}/ready`, { publicKey: GW_WG_KEY, sshHostKey: HOST_KEY })
      .expect(404);
    const after = (await http().get(maint).set(superadmin).expect(200))
      .body as GatewayMaintenanceOverviewDto;
    expect(after.current).toBeNull();
    expect(after.history[0]).toMatchObject({ id: session.id, closedReason: 'closed_by_admin' });

    // El gateway cierra por un error.
    const second = (await open().expect(201)).body as GatewayMaintenanceOpenResultDto;
    await gateway
      .post(`maintenance/${second.session.id}/closed`, { reason: 'error', error: 'sin wg' })
      .expect(200);
    const third = (await http().get(maint).set(superadmin).expect(200))
      .body as GatewayMaintenanceOverviewDto;
    expect(third.history[0]).toMatchObject({
      id: second.session.id,
      closedReason: 'gateway_error',
      closeError: 'sin wg',
    });

    // Vence: el gateway deja de verla y el repaso la cierra.
    const fourth = (await open().expect(201)).body as GatewayMaintenanceOpenResultDto;
    await db.gatewayMaintenanceSession.update({
      where: { id: fourth.session.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await gateway.get('maintenance').expect(200)).body.session).toBeNull();
    const swept = await app.get(GatewayMaintenanceService).sweep();
    expect(swept.expired).toBeGreaterThanOrEqual(1);
    const fourthRow = await db.gatewayMaintenanceSession.findUniqueOrThrow({
      where: { id: fourth.session.id },
    });
    expect(fourthRow.closedReason).toBe('expired');

    // Desconectar el gateway cierra su mantenimiento.
    const fifth = (await open().expect(201)).body as GatewayMaintenanceOpenResultDto;
    await http().post(`${base}/${gatewayId}/disconnect`).set(superadmin).expect(200);
    const fifthRow = await db.gatewayMaintenanceSession.findUniqueOrThrow({
      where: { id: fifth.session.id },
    });
    expect(fifthRow.closedReason).toBe('gateway_removed');
    expect(hub.stubSessions.has(fifth.session.id)).toBe(false);
  });

  it('avisa una vez si el gateway no levanta el túnel', async () => {
    const service = app.get(GatewayMaintenanceService);
    const before = await db.superAdminNotification.count({
      where: { type: 'gateway.maintenance_not_ready' },
    });
    const owner = await registerVerifiedUser(app, 'gwmaint2');
    await setTenantPlan(owner.slug, 'starter');
    const me = await http()
      .get('/auth/me')
      .set({ Authorization: `Bearer ${owner.accessToken}` });
    const tenantId = me.body.tenant.id as string;
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const base = `/admin/tenants/${tenantId}/gateways`;
    const created = await http()
      .post(base)
      .set(superadmin)
      .send({ facilityId, name: 'Centro sur' })
      .expect(201);
    const gateway = new FakeGateway(app);
    await gateway.enrol(created.body.code as string);
    const opened = await http()
      .post(`${base}/${created.body.gateway.id as string}/maintenance`)
      .set(superadmin)
      .send({ reason: 'Comprobar la red', passwordOrCode: adminPassword })
      .expect(201);
    const id = (opened.body as GatewayMaintenanceOpenResultDto).session.id;
    await db.gatewayMaintenanceSession.update({
      where: { id },
      data: { createdAt: new Date(Date.now() - 10 * 60_000) },
    });
    expect((await service.sweep()).notReady).toBeGreaterThanOrEqual(1);
    await service.sweep();
    const after = await db.superAdminNotification.count({
      where: { type: 'gateway.maintenance_not_ready' },
    });
    expect(after - before).toBe(1);
  });

  it('soporte lo ve pero no lo abre', async () => {
    const sa = await seedSuperAdmin('gwmaintsupport');
    await db.superAdmin.update({ where: { email: sa.email }, data: { role: 'support' } });
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    const support = { Authorization: `Bearer ${login.body.accessToken as string}` };
    const anyTenant = '00000000-0000-0000-0000-000000000000';
    const res = await http()
      .post(`/admin/tenants/${anyTenant}/gateways/${anyTenant}/maintenance`)
      .set(support)
      .send({ reason: 'Revisar la controladora' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('insufficient_super_admin_role');
  });
});
