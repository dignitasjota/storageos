import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { madridDate, madridToday } from './helpers/madrid-date';
import { cleanupTestTenants, setTenantPlan, withAdminDb } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const DAY = 86_400_000;
const day = (s: string) => new Date(`${s}T00:00:00Z`);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const dmy = (s: string) => s.split('-').reverse().join('/');

/** Seguros: periodos por contrato, informes y la fecha del aviso de la baja. */
describe('Seguros: periodos, informes y fecha del aviso (e2e)', () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  async function business(tag: string) {
    const owner = await registerVerifiedUser(app, tag);
    await setTenantPlan(owner.slug, 'pro');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const facility = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Centro',
      unitsCount: 4,
    });
    return { owner, auth, facility };
  }

  async function contract(
    b: Awaited<ReturnType<typeof business>>,
    unitId: string,
    name: string,
    startDate: string,
    insurancePlanId?: string,
  ): Promise<string> {
    const customerId = await createCustomer(app, b.owner.accessToken, {
      firstName: name,
      lastName: 'Prueba',
    });
    const res = await http()
      .post('/contracts')
      .set(b.auth)
      .send({
        customerId,
        unitId,
        startDate,
        priceMonthly: 50,
        depositAmount: 0,
        ...(insurancePlanId ? { insurancePlanId } : {}),
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  const sign = (b: { auth: Record<string, string> }, id: string) =>
    http().post(`/contracts/${id}/sign`).set(b.auth).expect(200);

  const periodsOf = (contractId: string) =>
    withAdminDb((db) =>
      db.contractInsurancePeriod.findMany({
        where: { contractId },
        orderBy: { startsOn: 'asc' },
      }),
    );

  const preview = async (
    b: { auth: Record<string, string> },
    generator: string,
    params: Record<string, unknown>,
  ) => {
    const res = await http().post('/reports/preview').set(b.auth).send({ generator, params });
    expect(res.status).toBe(200);
    return res.body as {
      title: string;
      totalRows: number;
      rows: Record<string, string | number>[];
      summary: { label: string; value: string }[];
    };
  };
  const summaryOf = (r: { summary: { label: string; value: string }[] }, label: string) =>
    r.summary.find((s) => s.label === label)?.value.replace(/\s/g, ' ');

  it('poner, cambiar y quitar el seguro deja sus periodos y salen en los dos informes', async () => {
    const b = await business('insreports');
    const [u1, u2, u3] = b.facility.unitIds as [string, string, string];
    const planA = (
      await http()
        .post('/insurance-plans')
        .set(b.auth)
        .send({ name: 'Básico', monthlyPrice: 5, coverageAmount: 3000, taxRate: 21 })
        .expect(201)
    ).body.id as string;
    const planB = (
      await http()
        .post('/insurance-plans')
        .set(b.auth)
        .send({ name: 'Plus', monthlyPrice: 8, coverageAmount: 6000, taxRate: 21 })
        .expect(201)
    ).body.id as string;
    const today = madridToday();
    const yesterday = madridToday(-1);

    // C1: alta con el plan Básico; después, cambio al Plus (desde hoy).
    const c1 = await contract(b, u1, 'Ana', '2025-03-01', planA);
    let p = await periodsOf(c1);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ planName: 'Básico', startsWithContract: true, endsOn: null });
    expect(Number(p[0]!.monthlyPremium)).toBe(5);
    expect(Number(p[0]!.coverageAmount)).toBe(3000);
    await sign(b, c1);
    await http().put(`/contracts/${c1}/insurance`).set(b.auth).send({ planId: planB }).expect(200);
    p = await periodsOf(c1);
    expect(p).toHaveLength(2);
    expect(ymd(p[0]!.endsOn!)).toBe(yesterday);
    expect(p[1]).toMatchObject({ planName: 'Plus', startsWithContract: false, endsOn: null });
    expect(ymd(p[1]!.startsOn)).toBe(today);
    // El mismo plan otra vez no abre otro periodo.
    await http().put(`/contracts/${c1}/insurance`).set(b.auth).send({ planId: planB }).expect(200);
    expect(await periodsOf(c1)).toHaveLength(2);

    // C2: sin seguro al alta; se pone y se quita después.
    const c2 = await contract(b, u2, 'Bruno', '2025-03-10');
    await sign(b, c2);
    expect(await periodsOf(c2)).toHaveLength(0);
    await http().put(`/contracts/${c2}/insurance`).set(b.auth).send({ planId: planA }).expect(200);
    p = await periodsOf(c2);
    expect(ymd(p[0]!.startsOn)).toBe(today);
    // Se lleva el alta al 20 de marzo de 2025 para el informe.
    await withAdminDb((db) =>
      db.contractInsurancePeriod.update({
        where: { id: p[0]!.id },
        data: { startsOn: day('2025-03-20') },
      }),
    );
    await http().put(`/contracts/${c2}/insurance`).set(b.auth).send({ planId: null }).expect(200);
    p = await periodsOf(c2);
    expect(p).toHaveLength(1);
    expect(ymd(p[0]!.endsOn!)).toBe(yesterday);

    // C3: en borrador se cambia de plan dos veces: queda uno solo desde el inicio.
    const c3 = await contract(b, u3, 'Carla', '2025-04-05', planA);
    await http().put(`/contracts/${c3}/insurance`).set(b.auth).send({ planId: planB }).expect(200);
    await http().put(`/contracts/${c3}/insurance`).set(b.auth).send({ planId: planA }).expect(200);
    p = await periodsOf(c3);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ planName: 'Básico', startsWithContract: true });
    expect(ymd(p[0]!.startsOn)).toBe('2025-04-05');
    await sign(b, c3);

    // Fechas fijas para los informes: C1 cambia de plan el 15 de abril de
    // 2025 y C2 deja el seguro el 20 de abril.
    const c1p = await periodsOf(c1);
    await withAdminDb(async (db) => {
      await db.contractInsurancePeriod.update({
        where: { id: c1p[0]!.id },
        data: { endsOn: day('2025-04-14') },
      });
      await db.contractInsurancePeriod.update({
        where: { id: c1p[1]!.id },
        data: { startsOn: day('2025-04-15') },
      });
      await db.contractInsurancePeriod.updateMany({
        where: { contractId: c2 },
        data: { endsOn: day('2025-04-20') },
      });
    });

    // Lo facturado por seguro en abril: dos facturas con su línea de protección.
    for (const [contractId, issue] of [
      [c1, '2025-04-03'],
      [c3, '2025-04-10'],
    ] as const) {
      const detail = await http().get(`/contracts/${contractId}`).set(b.auth).expect(200);
      const inv = await http()
        .post('/invoices')
        .set(b.auth)
        .send({
          customerId: detail.body.customerId,
          contractId,
          items: [
            { description: 'Alquiler abril', quantity: 1, unitPrice: 50, taxRate: 21 },
            {
              description: 'Protección de contenido — Básico',
              quantity: 1,
              unitPrice: 5,
              taxRate: 21,
            },
          ],
        });
      expect(inv.status).toBe(201);
      await http().post(`/invoices/${inv.body.id}/issue`).set(b.auth).expect(200);
      await withAdminDb((db) =>
        db.invoice.update({ where: { id: inv.body.id }, data: { issueDate: day(issue) } }),
      );
    }

    // Asegurados a 10 de abril de 2025: los tres con el plan Básico.
    const at10 = await http()
      .get('/insurance-plans/insured')
      .query({ atDate: '2025-04-10' })
      .set(b.auth)
      .expect(200);
    expect(at10.body.totals.contracts).toBe(3);
    expect(
      at10.body.items.map((i: { customerName: string; since: string }) => [
        i.customerName,
        i.since,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['Ana Prueba', '2025-03-01'],
        ['Bruno Prueba', '2025-03-20'],
        ['Carla Prueba', '2025-04-05'],
      ]),
    );

    // A 25 de abril: Ana con el Plus y Carla con el Básico.
    const insured = await preview(b, 'insured_units', { atDate: '2025-04-25' });
    expect(insured.totalRows).toBe(2);
    const ana = insured.rows.find((r) => r.customer === 'Ana Prueba')!;
    expect(ana).toMatchObject({ plan: 'Plus', coverage: 6000, premium: 8, since: '15/04/2025' });
    expect(ana.premiumVat).toBe(9.68);
    expect(summaryOf(insured, 'Unidades aseguradas')).toBe('2');
    expect(summaryOf(insured, 'Primas al mes sin IVA')).toBe('13,00 €');
    expect(summaryOf(insured, 'Primas al mes con IVA')).toBe('15,73 €');

    // Marzo de 2025: dos altas (Ana el 1 y Bruno el 20), 31 + 12 días.
    const march = await preview(b, 'insurance_month', { month: '2025-03' });
    expect(march.totalRows).toBe(2);
    expect(summaryOf(march, 'Unidades aseguradas en el mes')).toBe('2');
    expect(summaryOf(march, 'Altas')).toBe('2');
    expect(summaryOf(march, 'Bajas')).toBe('0');
    expect(summaryOf(march, 'Cambios de plan')).toBe('0');
    expect(summaryOf(march, 'Días cubiertos')).toBe('43');
    // 5,00 + 5 × 12 / 31 = 5,00 + 1,94.
    expect(summaryOf(march, 'Prima del mes sin IVA')).toBe('6,94 €');
    expect(summaryOf(march, 'Facturado por seguro (total)')).toBe('0,00 €');

    // Abril de 2025: cambio de Ana el 15, baja de Bruno el 20 y alta de Carla el 5.
    const april = await preview(b, 'insurance_month', { month: '2025-04' });
    expect(april.totalRows).toBe(4);
    expect(summaryOf(april, 'Unidades aseguradas en el mes')).toBe('3');
    expect(summaryOf(april, 'Aseguradas a final de mes')).toBe('2');
    expect(summaryOf(april, 'Altas')).toBe('1');
    expect(summaryOf(april, 'Bajas')).toBe('1');
    expect(summaryOf(april, 'Cambios de plan')).toBe('1');
    expect(summaryOf(april, 'Días cubiertos')).toBe(String(14 + 16 + 20 + 26));
    // 2,33 (Ana, Básico) + 4,27 (Ana, Plus) + 3,33 (Bruno) + 4,33 (Carla).
    expect(summaryOf(april, 'Prima del mes sin IVA')).toBe('14,26 €');
    expect(summaryOf(april, 'Plan «Plus»')).toBe('1 unidad · 16 días · 4,27 € sin IVA');
    expect(summaryOf(april, 'Facturado por seguro (base)')).toBe('10,00 €');
    expect(summaryOf(april, 'Facturado por seguro (IVA)')).toBe('2,10 €');
    expect(summaryOf(april, 'Facturado por seguro (total)')).toBe('12,10 €');
    const bruno = april.rows.find((r) => r.customer === 'Bruno Prueba')!;
    expect(bruno).toMatchObject({
      from: '01/04/2025',
      to: '20/04/2025',
      days: 20,
      movement: 'Baja',
    });
    const anaRows = april.rows.filter((r) => r.customer === 'Ana Prueba');
    expect(anaRows.map((r) => r.movement).sort()).toEqual([
      'Cambio de plan (entra)',
      'Cambio de plan (sale)',
    ]);

    // Terminar el contrato de Carla cierra su seguro en su último día.
    await http().post(`/contracts/${c3}/end`).set(b.auth).expect(200);
    const c3p = await periodsOf(c3);
    expect(ymd(c3p[0]!.endsOn!)).toBe(today);
    // Un contrato terminado no admite seguro nuevo.
    const closed = await http()
      .put(`/contracts/${c3}/insurance`)
      .set(b.auth)
      .send({ planId: planA });
    expect(closed.status).toBe(400);
    expect(closed.body.code).toBe('contract_closed');

    // Los dos informes salen en el catálogo.
    const catalog = await http().get('/reports/catalog').set(b.auth).expect(200);
    const codes = (catalog.body as { code: string }[]).map((g) => g.code);
    expect(codes).toEqual(expect.arrayContaining(['insured_units', 'insurance_month']));
  });

  it('la fecha del aviso: el preaviso cuenta desde ella, con y sin fin de mes', async () => {
    const b = await business('insnotice');
    const [u1, u2, u3] = b.facility.unitIds as [string, string, string];
    const prepare = async (unitId: string, name: string, endOfMonth: boolean) => {
      const id = await contract(b, unitId, name, '2025-01-01');
      await sign(b, id);
      await withAdminDb((db) =>
        db.contract.update({
          where: { id },
          data: {
            signedAt: new Date('2025-01-01T10:00:00Z'),
            moveOutEndOfMonth: endOfMonth,
            cancellationNoticeDays: 15,
          },
        }),
      );
      return id;
    };

    // Sin fin de mes: aviso de hace 20 días → baja 5 días antes de hoy.
    const d1 = await prepare(u1, 'Diego', false);
    const future = await http()
      .post(`/contracts/${d1}/request-end`)
      .set(b.auth)
      .send({ noticeReceivedOn: madridToday(1) });
    expect(future.status).toBe(400);
    expect(future.body.code).toBe('notice_date_in_future');
    const before = await http()
      .post(`/contracts/${d1}/request-end`)
      .set(b.auth)
      .send({ noticeReceivedOn: '2024-12-31' });
    expect(before.status).toBe(400);
    expect(before.body.code).toBe('notice_date_before_signature');
    const notice = madridToday(-20);
    const ended = await http()
      .post(`/contracts/${d1}/request-end`)
      .set(b.auth)
      .send({ noticeReceivedOn: notice })
      .expect(200);
    expect(ended.body.noticeReceivedOn).toBe(notice);
    expect(ended.body.endDate).toBe(ymd(new Date(madridDate(-20).getTime() + 15 * DAY)));
    const events = await http().get(`/contracts/${d1}/events`).set(b.auth).expect(200);
    const requested = (
      events.body as { eventType: string; payload: Record<string, unknown> }[]
    ).find((e) => e.eventType === 'ending_requested');
    expect(requested?.payload.noticeReceivedOn).toBe(notice);

    // Con fin de mes: el último día del mes en que se cumple el preaviso.
    const d2 = await prepare(u2, 'Elena', true);
    const eom = await http()
      .post(`/contracts/${d2}/request-end`)
      .set(b.auth)
      .send({ noticeReceivedOn: notice })
      .expect(200);
    const target = new Date(madridDate(-20).getTime() + 15 * DAY);
    const lastOfMonth = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0));
    expect(eom.body.endDate).toBe(ymd(lastOfMonth));

    // Sin fecha del aviso: es hoy.
    const d3 = await prepare(u3, 'Fran', false);
    const plain = await http()
      .post(`/contracts/${d3}/request-end`)
      .set(b.auth)
      .send({})
      .expect(200);
    expect(plain.body.noticeReceivedOn).toBe(madridToday());
    expect(plain.body.endDate).toBe(madridToday(15));

    // El informe de bajas enseña cuándo avisó.
    await http().post(`/contracts/${d1}/end`).set(b.auth).expect(200);
    const moveOuts = await preview(b, 'move_outs_period', {
      from: madridToday(-1),
      to: madridToday(1),
    });
    const row = moveOuts.rows.find((r) => r.customer === 'Diego Prueba');
    expect(row?.notice).toBe(dmy(notice));
  });
});
