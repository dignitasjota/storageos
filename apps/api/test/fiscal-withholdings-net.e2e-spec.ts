import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { madridToday } from './helpers/madrid-date';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Las retenciones que te practican cuentan igual que el IVA: una factura
 * sustituida vale lo que su sustitutiva, y una anulada con abono, nada.
 */
describe('Fiscalidad: retenciones netas (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('no suma dos veces lo sustituido ni cuenta lo anulado o abonado', async () => {
    const user = await registerVerifiedUser(app, 'whnet');
    const auth = { Authorization: `Bearer ${user.accessToken}` };
    await ensureDefaultSeries(app, user.accessToken);
    const { unitIds } = await createFacilityWithUnits(app, user.accessToken, {
      unitsCount: 1,
      pricePerUnit: 100,
    });
    const customerId = await createCustomer(app, user.accessToken);
    const contract = await http()
      .post('/contracts')
      .set(auth)
      .send({
        customerId,
        unitId: unitIds[0],
        startDate: '2026-01-01',
        priceMonthly: 100,
        depositAmount: 0,
      })
      .expect(201);
    const contractId = contract.body.id as string;
    await http().post(`/contracts/${contractId}/sign`).set(auth).send({}).expect(200);
    await http()
      .put(`/contracts/${contractId}/irpf-retention`)
      .set(auth)
      .send({ pct: 19 })
      .expect(200);

    const line = (unitPrice: number) => ({
      description: 'Alquiler',
      quantity: 1,
      unitPrice,
      taxRate: 21,
    });
    const issue = async (id: string) =>
      (await http().post(`/invoices/${id}/issue`).set(auth).send({}).expect(200)).body;
    const invoice = async (unitPrice: number) => {
      const draft = await http()
        .post('/invoices')
        .set(auth)
        .send({ customerId, contractId, items: [line(unitPrice)] })
        .expect(201);
      return issue(draft.body.id);
    };
    const rectify = async (id: string, correctionMethod: string, unitPrice: number) => {
      const draft = await http()
        .post(`/invoices/${id}/rectify`)
        .set(auth)
        .send({
          rectificationType: 'R4',
          reason: 'Importe equivocado',
          correctionMethod,
          items: [line(unitPrice)],
        })
        .expect(201);
      return issue(draft.body.id);
    };

    // Sin tocar: 19 €.
    expect((await invoice(100)).withholdingAmount).toBe(19);
    // Sustituida: 38 € → 28,50 €.
    const replaced = await invoice(200);
    expect(replaced.withholdingAmount).toBe(38);
    expect((await rectify(replaced.id, 'by_substitution', 150)).withholdingAmount).toBe(28.5);
    // Anulada con su abono: 19 € → 0 €.
    const voided = await invoice(100);
    await http()
      .post(`/invoices/${voided.id}/cancel`)
      .set(auth)
      .send({ reason: 'No procede' })
      .expect((r) => expect(r.status).toBeLessThan(300));
    // Abonada en parte (40 € de base): 19 € → 11,40 €.
    const credited = await invoice(100);
    await rectify(credited.id, 'by_differences', -40);

    const today = madridToday();
    const year = Number(today.slice(0, 4));
    const quarter = Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1;
    const received = async (y: number, q: number) =>
      (await http().get(`/fiscal/withholdings?year=${y}&quarter=${q}`).set(auth).expect(200)).body
        .received;
    expect(await received(year, quarter)).toEqual({ count: 3, base: 310, amount: 58.9 });

    // La base es la misma que declara el libro de IVA.
    const book = await http()
      .get(`/fiscal/vat-book?from=${today}&to=${today}`)
      .set(auth)
      .expect(200);
    expect(book.body.totals.base).toBe(310);

    // Y la exportación para la asesoría suma lo mismo.
    const exported = await http()
      .get(`/fiscal/accountant-export?from=${today}&to=${today}`)
      .set(auth)
      .expect(200);
    const rows = exported.body.invoices as { withholding: number }[];
    expect(rows.reduce((s, r) => s + Math.round(r.withholding * 100), 0)).toBe(5890);

    // Anular ahora una factura del trimestre anterior resta en este.
    const [prevYear, prevQuarter] = quarter === 1 ? [year - 1, 4] : [year, quarter - 1];
    await admin.invoice.update({
      where: { id: voided.id, tenantId: user.tenantId },
      data: { issueDate: new Date(Date.UTC(prevYear!, (prevQuarter! - 1) * 3 + 1, 1)) },
    });
    expect(await received(prevYear!, prevQuarter!)).toEqual({ count: 1, base: 100, amount: 19 });
    expect(await received(year, quarter)).toEqual({ count: 4, base: 210, amount: 39.9 });
  });
});
