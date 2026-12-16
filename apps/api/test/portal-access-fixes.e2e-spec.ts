import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { nightPassExpiry } from '../src/modules/access/access-credentials.service';
import { AccessCredentialsService } from '../src/modules/access/access-credentials.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { generalTermsHash } from './helpers/general-terms';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fallos de Accesos e Incidencias del área de clientes. */
describe('Área de clientes: accesos e incidencias (e2e)', () => {
  let app: INestApplication;
  const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_ADMIN_URL! } } });
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
  });

  async function setup(suffix: string) {
    const owner = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken, {
      email: `${suffix}-${Date.now()}@e2e.local`,
    });
    const portal = async () => {
      const link = await http().post(`/customers/${customerId}/portal-link`).set(auth);
      const res = await http()
        .post('/portal/login/consume')
        .send({ token: new URL(link.body.url).searchParams.get('token') });
      return { Authorization: `Bearer ${res.body.accessToken}` };
    };
    const device = async (facilityId: string, unitId: string | null) => {
      const hardwareId = `hw-${Math.random().toString(36).slice(2)}`;
      const res = await http()
        .post('/access/devices')
        .set(auth)
        .send({
          facilityId,
          ...(unitId ? { unitId } : {}),
          type: unitId ? 'unit_lock' : 'gate',
          name: unitId ? 'Trastero' : 'Cancela',
          hardwareId,
        })
        .expect(201);
      return {
        id: res.body.id as string,
        tryPin: async (pin: string) =>
          (
            await http()
              .post('/access/verify')
              .set('X-Device-Key', res.body.revealedApiKey)
              .send({ method: 'pin', credential: pin, deviceId: hardwareId })
          ).body.result as string,
      };
    };
    const pins = async (p: Record<string, string>) =>
      (await http().get('/portal/me/access').set(p)).body as {
        id: string;
        value: string;
        removable?: boolean;
      }[];
    return { owner, auth, customerId, portal, device, pins };
  }

  it('al dejar un trastero, sus códigos dejan de abrirlo', async () => {
    const s = await setup('pafend');
    await signedContractFor(app, s.owner.accessToken, { id: s.customerId });
    await wait(700);
    const b = await signedContractFor(app, s.owner.accessToken, { id: s.customerId });
    await wait(700);
    const p = await s.portal();
    const gate = await s.device(b.facilityId, null);
    const lock = await s.device(b.facilityId, b.unitId);
    const before = await s.pins(p);
    // Los dos códigos abren lo nuevo: el que ya tenía se amplió.
    for (const c of before) expect(await gate.tryPin(c.value)).toBe('allowed');

    await http().post(`/contracts/${b.contractId}/end`).set(s.auth).expect(200);
    await wait(1200);
    for (const c of await s.pins(p)) {
      expect(await gate.tryPin(c.value)).not.toBe('allowed');
      expect(await lock.tryPin(c.value)).not.toBe('allowed');
    }
  });

  it('al pagar otro trastero contratado desde el portal, el código lo abre', async () => {
    const s = await setup('pafpay');
    const a = await signedContractFor(app, s.owner.accessToken, { id: s.customerId });
    await wait(700);
    const type = await http()
      .post('/unit-types')
      .set(s.auth)
      .send({ name: 'Otro', defaultPriceMonthly: 50 });
    const unit = await http().post('/units').set(s.auth).send({
      facilityId: a.facilityId,
      unitTypeId: type.body.id,
      code: 'NEW-1',
      widthM: 2,
      depthM: 2,
      heightM: 2,
      basePriceMonthly: 50,
    });
    const lock = await s.device(a.facilityId, unit.body.id);
    const p = await s.portal();
    const booked = await http()
      .post('/portal/me/contracts')
      .set(p)
      .send({ unitId: unit.body.id })
      .expect(201);
    const token = booked.body.signingToken as string;
    await http()
      .post(`/public/move-in/sign/${token}`)
      .send({
        immediateStart: true,
        signerName: 'Leo Paz',
        method: 'typed',
        typedSignature: 'Leo Paz',
        accept: true,
        generalTermsHash: await generalTermsHash(app, token),
      })
      .expect(201);
    const [code] = await s.pins(p);
    expect(await lock.tryPin(code!.value)).not.toBe('allowed');
    const invoice = await db.invoice.findFirstOrThrow({
      where: { contractId: booked.body.contractId, kind: 'invoice' },
    });
    await http()
      .post(`/invoices/${invoice.id}/mark-paid`)
      .set(s.auth)
      .send({ amount: Number(invoice.total), methodType: 'card', includeBundledDeposit: true })
      .expect(200);
    await wait(1500);
    expect(await lock.tryPin(code!.value)).toBe('allowed');
  });

  it('un pase de visita vale 30 minutos en todas las puertas', async () => {
    const s = await setup('pafpass');
    const a = await signedContractFor(app, s.owner.accessToken, { id: s.customerId });
    await wait(700);
    const p = await s.portal();
    const gate = await s.device(a.facilityId, null);
    const lock = await s.device(a.facilityId, a.unitId);
    const pass = await http()
      .post('/portal/me/access/visitor')
      .set(p)
      .send({ name: 'Mudanzas' })
      .expect(201);
    expect(await gate.tryPin(pass.body.value)).toBe('allowed');
    expect(await lock.tryPin(pass.body.value)).toBe('allowed');
    expect((await s.pins(p)).some((c) => c.id === pass.body.id)).toBe(true);
    await db.accessCredential.update({
      where: { id: pass.body.id },
      data: { firstUsedAt: new Date(Date.now() - 31 * 60_000) },
    });
    expect(await gate.tryPin(pass.body.value)).toBe('denied_inactive_credential');
    expect((await s.pins(p)).some((c) => c.id === pass.body.id)).toBe(false);
    await app.get(AccessCredentialsService).sweep();
    const row = await db.accessCredential.findUniqueOrThrow({ where: { id: pass.body.id } });
    expect(row.status).toBe('expired');
  });

  it('topes con peticiones a la vez, y quitar y regenerar', async () => {
    const s = await setup('paflimit');
    await signedContractFor(app, s.owner.accessToken, { id: s.customerId });
    await wait(700);
    const p = await s.portal();
    const extras = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        http()
          .post('/portal/me/access/extra')
          .set(p)
          .send({ label: `E${i}` }),
      ),
    );
    expect(extras.filter((r) => r.status === 201)).toHaveLength(2);
    const visits = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        http()
          .post('/portal/me/access/visitor')
          .set(p)
          .send({ name: `V${i}x` }),
      ),
    );
    expect(visits.filter((r) => r.status === 201)).toHaveLength(3);

    const extra = extras.find((r) => r.status === 201)!.body as { id: string };
    const rotated = await http().post(`/portal/me/access/${extra.id}/regenerate`).set(p);
    expect(rotated.body.extra).toBe(true);
    await http().delete(`/portal/me/access/${extra.id}`).set(p).expect(204);
    expect((await s.pins(p)).some((c) => c.id === extra.id)).toBe(false);
    expect(
      await db.auditLog.count({ where: { tenantId: s.owner.tenantId, entityId: extra.id } }),
    ).toBeGreaterThanOrEqual(3);
    // El acceso principal no se puede quitar desde el portal.
    const main = (await s.pins(p)).find((c) => !c.removable)!;
    await http().delete(`/portal/me/access/${main.id}`).set(p).expect(404);
  });

  it('el pase nocturno solo se vende donde hay horario de cierre', async () => {
    const s = await setup('pafnight');
    const a = await signedContractFor(app, s.owner.accessToken, { id: s.customerId });
    await http()
      .patch('/settings/tenant/access')
      .set(s.auth)
      .send({ nightPassEnabled: true, nightPassPrice: 0 })
      .expect(200);
    const p = await s.portal();
    expect((await http().get('/portal/me/access/night-pass').set(p)).body.enabled).toBe(false);
    await http().post('/portal/me/access/night-pass').set(p).send({}).expect(409);
    await http()
      .patch(`/facilities/${a.facilityId}`)
      .set(s.auth)
      .send({ accessCurfewEnabled: true, accessCurfewStart: '23:00', accessCurfewEnd: '09:00' })
      .expect(200);
    expect((await http().get('/portal/me/access/night-pass').set(p)).body.enabled).toBe(true);
    await http().post('/portal/me/access/night-pass').set(p).send({}).expect(201);
  });

  it('el pase caduca al final del toque de queda', () => {
    const at = (iso: string) =>
      nightPassExpiry('UTC', { start: '23:00', end: '09:00' }, new Date(iso)).toISOString();
    expect(at('2026-03-10T23:30:00Z')).toBe('2026-03-11T09:00:00.000Z');
    expect(at('2026-03-11T06:00:00Z')).toBe('2026-03-11T09:00:00.000Z');
    expect(at('2026-03-11T14:00:00Z')).toBe('2026-03-12T09:00:00.000Z');
  });

  it('al resolver una incidencia se le escribe, y ve lo que envió', async () => {
    const s = await setup('pafinc');
    await signedContractFor(app, s.owner.accessToken, { id: s.customerId });
    const p = await s.portal();
    const incident = await http()
      .post('/portal/me/incidents')
      .set(p)
      .send({ title: 'Gotera en el techo', description: 'Cae agua', category: 'water' })
      .expect(201);
    expect(incident.body.photos).toEqual([]);
    await http()
      .post(`/incidents/${incident.body.id}/transition`)
      .set(s.auth)
      .send({ status: 'resolved', resolution: 'Reparado' })
      .expect(201);
    await wait(1500);
    const mails = await db.communication.findMany({
      where: { customerId: s.customerId, source: 'customer_email.incident_update' },
    });
    expect(mails).toHaveLength(1);
    expect(mails[0]!.bodyText).toContain('Reparado');
  });
});
