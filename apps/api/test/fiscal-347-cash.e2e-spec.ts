import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { madridDate, madridYearMonthParts } from './helpers/madrid-date';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/**
 * Modelo 347: va quien supera 3.005,06 € en operaciones del año o quien ha
 * pagado más de 6.000 € en efectivo en el año, contando también lo cobrado en
 * metálico de los saldos del sistema anterior.
 */
describe('Modelo 347: cobros en efectivo (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;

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

  it('incluye a quien pasa de 6.000 € en efectivo aunque no llegue al umbral de operaciones', async () => {
    const http = () => request(app.getHttpServer());
    const owner = await registerVerifiedUser(app, 'fiscal347cash');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const seriesId = await ensureDefaultSeries(app, owner.accessToken);
    const { year } = madridYearMonthParts();
    const today = madridDate();

    const customer = async (firstName: string, nif: string | null) => {
      const c = await http()
        .post('/customers')
        .set(auth)
        .send({ customerType: 'individual', firstName, lastName: 'Fiscal', country: 'ES' })
        .expect(201);
      await db.customer.update({ where: { id: c.body.id }, data: { documentNumber: nif } });
      return c.body.id as string;
    };
    const ana = await customer('Ana', '00000000T'); // factura pequeña + saldo en efectivo
    const bea = await customer('Bea', '11111111H'); // solo un saldo anterior en efectivo
    const cris = await customer('Cris', '22222222J'); // saldo en efectivo por debajo de 6.000
    const dani = await customer('Dani', '33333333P'); // factura grande, sin efectivo
    const eva = await customer('Eva', null); // efectivo > 6.000 sin NIF

    let seq = 70_000;
    const invoice = async (
      customerId: string,
      kind: 'invoice' | 'legacy_balance',
      total: number,
      cash: number,
    ) => {
      seq += 1;
      const inv = await db.invoice.create({
        data: {
          tenantId: owner.tenantId,
          customerId,
          seriesId,
          kind,
          invoiceNumber: `${kind === 'invoice' ? 'F' : 'SA'}-347-${seq}`,
          sequenceNumber: kind === 'invoice' ? seq : 0,
          status: cash >= total ? 'paid' : 'issued',
          issueDate: kind === 'invoice' ? today : new Date(Date.UTC(year - 1, 10, 3)),
          subtotal: total,
          taxAmount: 0,
          total,
          amountPaid: cash,
        },
      });
      if (cash > 0) {
        await db.payment.create({
          data: {
            tenantId: owner.tenantId,
            customerId,
            invoiceId: inv.id,
            amount: cash,
            methodType: 'cash',
            gateway: 'manual',
            status: 'succeeded',
            paidAt: new Date(),
          },
        });
      }
    };
    await invoice(ana, 'invoice', 1210, 1210);
    await invoice(ana, 'legacy_balance', 5500, 5500);
    await invoice(bea, 'legacy_balance', 6500, 6500);
    await invoice(cris, 'legacy_balance', 3000, 3000);
    await invoice(dani, 'invoice', 4000, 0);
    await invoice(eva, 'legacy_balance', 7000, 7000);

    const res = await http().get(`/fiscal/model-347?year=${year}`).set(auth).expect(200);
    const byNif = Object.fromEntries(
      res.body.rows.map((r: { nif: string }) => [r.nif, r]),
    ) as Record<string, { total: number; cash: number; q1: number }>;

    // Ana: 1.210 € de operaciones (por debajo del umbral) y 6.710 € en efectivo.
    expect(byNif['00000000T']).toMatchObject({ total: 1210, cash: 6710 });
    // Bea: solo por el efectivo de un saldo anterior → operaciones 0.
    expect(byNif['11111111H']).toMatchObject({ total: 0, q1: 0, cash: 6500 });
    // Cris no llega a ninguno de los dos umbrales.
    expect(byNif['22222222J']).toBeUndefined();
    // Dani, por sus operaciones.
    expect(byNif['33333333P']).toMatchObject({ total: 4000, cash: 0 });
    // Eva pasa de 6.000 € en efectivo pero sin NIF: aviso.
    expect(res.body.withoutNif).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'customer', total: 7000 })]),
    );
    expect(res.body.rows).toHaveLength(3);
  });
});
