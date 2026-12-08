import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { scopedUser } from './helpers/scoped-user';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Fianza de los trasteros cedidos (solo informativa): acordada y pendiente,
 * recibida, devuelta en parte al terminar, el resumen de la página «Cedidos»,
 * el filtro, las validaciones y que solo el propietario la cambia.
 */
const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const madridToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
const dayFromToday = (offset: number) => {
  const [y, m, d] = madridToday().split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10);
};

describe('Trasteros cedidos: fianza (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
  });

  async function setup(slug: string, units = 3) {
    const owner = await registerVerifiedUser(app, slug);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const f = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: units,
      pricePerUnit: 50,
    });
    await setTenantFeatureOverride(owner.slug, 'unit_cession', true);
    return { owner, auth, ...f };
  }

  it('pendiente → recibida → terminar devolviendo parte; resumen y filtro', async () => {
    const s = await setup('cessdep-flow');
    const [a, b, c] = s.unitIds as [string, string, string];

    // A: acordada y pendiente de recibir.
    const created = await http()
      .post(`/units/${a}/cession`)
      .set(s.auth)
      .send({ holderName: 'Ana', months: 3, depositAmount: 100 })
      .expect(201);
    expect(created.body).toMatchObject({
      depositAmount: 100,
      depositReceivedOn: null,
      depositStatus: 'pending',
    });
    const cessionA = created.body.id as string;

    // B: recibida al ceder. C: sin fianza.
    await http()
      .post(`/units/${b}/cession`)
      .set(s.auth)
      .send({
        holderName: 'Luis',
        months: 3,
        depositAmount: 80.5,
        depositReceivedOn: dayFromToday(-2),
      })
      .expect(201);
    await http()
      .post(`/units/${c}/cession`)
      .set(s.auth)
      .send({ holderName: 'Eva', months: 3 })
      .expect(201);

    let summary = await http().get('/cessions/deposits/summary').set(s.auth).expect(200);
    expect(summary.body).toEqual({
      held: { count: 1, amount: 80.5 },
      pending: { count: 1, amount: 100 },
      toReturn: { count: 0, amount: 0 },
    });

    // A se recibe hoy (con el PATCH de la cesión).
    const received = await http()
      .patch(`/units/${a}/cession`)
      .set(s.auth)
      .send({ depositReceivedOn: madridToday(), depositNotes: 'En efectivo' })
      .expect(200);
    expect(received.body).toMatchObject({
      depositStatus: 'received',
      depositReceivedOn: madridToday(),
      depositNotes: 'En efectivo',
    });

    // En una cesión viva no se marca devuelta.
    const early = await http()
      .patch(`/units/${a}/cessions/${cessionA}/deposit`)
      .set(s.auth)
      .send({ returnedOn: madridToday() });
    expect(early.status).toBe(400);
    expect(early.body.code).toBe('deposit_return_needs_end');

    // Devolver más de lo recibido: 400 y la cesión sigue viva.
    const tooMuch = await http()
      .post(`/units/${a}/cession/end`)
      .set(s.auth)
      .send({ depositReturnedOn: madridToday(), depositReturnedAmount: 150 });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.code).toBe('deposit_returned_too_much');
    expect(
      (await db.unitCession.findUniqueOrThrow({ where: { id: cessionA } })).endedAt,
    ).toBeNull();

    // Terminar devolviendo 70 de 100.
    const ended = await http()
      .post(`/units/${a}/cession/end`)
      .set(s.auth)
      .send({ depositReturnedOn: madridToday(), depositReturnedAmount: 70 })
      .expect(200);
    expect(ended.body).toMatchObject({
      depositStatus: 'partially_returned',
      depositReturnedOn: madridToday(),
      depositReturnedAmount: 70,
    });

    // B termina sin devolver: queda «por devolver».
    await http().post(`/units/${b}/cession/end`).set(s.auth).send({}).expect(200);
    summary = await http().get('/cessions/deposits/summary').set(s.auth).expect(200);
    expect(summary.body).toEqual({
      held: { count: 1, amount: 80.5 },
      pending: { count: 0, amount: 0 },
      toReturn: { count: 1, amount: 80.5 },
    });

    // Se devuelve después, entera, desde la cesión terminada.
    const bCession = (await http().get(`/units/${b}/cessions`).set(s.auth).expect(200)).body[0];
    const back = await http()
      .patch(`/units/${b}/cessions/${bCession.id as string}/deposit`)
      .set(s.auth)
      .send({ returnedOn: madridToday() })
      .expect(200);
    expect(back.body).toMatchObject({ depositStatus: 'returned', depositReturnedAmount: 80.5 });
    summary = await http().get('/cessions/deposits/summary').set(s.auth).expect(200);
    expect(summary.body.held).toEqual({ count: 0, amount: 0 });

    // Filtros de la página.
    const ids = async (status: string, deposit: string) =>
      (
        await http()
          .get(`/cessions/page?status=${status}&deposit=${deposit}`)
          .set(s.auth)
          .expect(200)
      ).body.items.map((i: { unitId: string }) => i.unitId);
    expect(await ids('all', 'returned')).toEqual(expect.arrayContaining([a, b]));
    expect(await ids('active', 'none')).toEqual([c]);
    expect(await ids('active', 'received')).toEqual([]);
  });

  it('validaciones: fechas futuras o imposibles, sin importe, sin recibir', async () => {
    const s = await setup('cessdep-valid', 2);
    const [a] = s.unitIds as [string];
    const post = (body: Record<string, unknown>) =>
      http()
        .post(`/units/${a}/cession`)
        .set(s.auth)
        .send({ holderName: 'Ana', months: 1, ...body });

    const future = await post({ depositAmount: 50, depositReceivedOn: dayFromToday(2) });
    expect(future.status).toBe(400);
    expect(future.body.code).toBe('deposit_date_in_future');
    expect((await post({ depositAmount: 50, depositReceivedOn: '2026-02-30' })).status).toBe(400);
    expect((await post({ depositReceivedOn: madridToday() })).status).toBe(400);
    expect((await post({ depositAmount: -5 })).status).toBe(400);
    expect((await post({ depositAmount: 1_000_000 })).status).toBe(400);

    await post({ depositAmount: 50 }).expect(201);
    // Terminar devolviendo una fianza que no se recibió.
    const notReceived = await http()
      .post(`/units/${a}/cession/end`)
      .set(s.auth)
      .send({ depositReturnedOn: madridToday() });
    expect(notReceived.status).toBe(400);
    expect(notReceived.body.code).toBe('deposit_not_received');

    // Quitar el importe quita también la fecha.
    await http()
      .patch(`/units/${a}/cession`)
      .set(s.auth)
      .send({ depositReceivedOn: madridToday() })
      .expect(200);
    const cleared = await http()
      .patch(`/units/${a}/cession`)
      .set(s.auth)
      .send({ depositAmount: null })
      .expect(200);
    expect(cleared.body).toMatchObject({
      depositAmount: null,
      depositReceivedOn: null,
      depositStatus: 'none',
    });
  });

  it('solo el propietario cambia la fianza; un gestor la ve', async () => {
    const s = await setup('cessdep-roles', 1);
    const [a] = s.unitIds as [string];
    const created = await http()
      .post(`/units/${a}/cession`)
      .set(s.auth)
      .send({ holderName: 'Ana', months: 1, depositAmount: 40, depositReceivedOn: madridToday() })
      .expect(201);
    const manager = await scopedUser(app, s.owner, {
      role: 'manager',
      facilityIds: [s.facilityId],
      tag: 'cessdepmgr',
    });
    const res = await http()
      .patch(`/units/${a}/cessions/${created.body.id as string}/deposit`)
      .set(manager)
      .send({ amount: 10 });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('owner_only');
    const seen = await http().get(`/units/${a}/cession`).set(manager).expect(200);
    expect(seen.body.cession).toMatchObject({ depositAmount: 40, depositStatus: 'received' });
    const summary = await http().get('/cessions/deposits/summary').set(manager).expect(200);
    expect(summary.body.held).toEqual({ count: 1, amount: 40 });
  });

  it('pasar a contrato: la fianza recibida se propone en el asistente', async () => {
    const s = await setup('cessdep-contract', 1);
    const [a] = s.unitIds as [string];
    await http()
      .post(`/units/${a}/cession`)
      .set(s.auth)
      .send({ holderName: 'Ana', months: 1, depositAmount: 60, depositReceivedOn: madridToday() })
      .expect(201);
    const res = await http().post(`/units/${a}/cession/to-contract`).set(s.auth).expect(200);
    expect(res.body.url).toContain('cessionDeposit=60.00');
    expect(res.body.url).toContain(`cessionDepositOn=${madridToday()}`);
    expect(res.body.cession).toMatchObject({
      depositStatus: 'returned',
      depositNotes: 'Pasa a la fianza del contrato',
    });
    const summary = await http().get('/cessions/deposits/summary').set(s.auth).expect(200);
    expect(summary.body.held).toEqual({ count: 0, amount: 0 });
  });
});
