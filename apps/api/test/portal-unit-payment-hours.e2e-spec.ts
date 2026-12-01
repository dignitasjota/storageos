import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Plazo para firmar y pagar un trastero adicional contratado desde el área de
 * clientes: lo elige cada negocio (Reservas → Ajustes), va al contrato y a su
 * texto, y la caducidad lo respeta. La reserva online de la web no cambia.
 */
describe('Portal: plazo para pagar un trastero adicional (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  const http = () => request(app.getHttpServer());

  it('el negocio elige las horas y el contrato del área de clientes las usa', async () => {
    const owner = await registerVerifiedUser(app, 'portalhours');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);

    // Por defecto, 72 h; fuera de 24-168 → 400.
    const before = await http().get('/reservations/settings').set(auth).expect(200);
    expect(before.body.portalUnitPaymentHours).toBe(72);
    await http()
      .put('/reservations/settings')
      .set(auth)
      .send({ portalUnitPaymentHours: 12 })
      .expect(400);
    await http()
      .put('/reservations/settings')
      .set(auth)
      .send({ portalUnitPaymentHours: 200 })
      .expect(400);
    const saved = await http()
      .put('/reservations/settings')
      .set(auth)
      .send({ portalUnitPaymentHours: 24 })
      .expect(200);
    expect(saved.body.portalUnitPaymentHours).toBe(24);
    // Los demás ajustes no cambian.
    expect(saved.body.waitlistHoldHours).toBe(before.body.waitlistHoldHours);

    const facility = await http()
      .post('/facilities')
      .set(auth)
      .send({ name: 'Local PH', city: 'Madrid', postalCode: '28001' });
    const unitType = await http()
      .post('/unit-types')
      .set(auth)
      .send({ name: 'M', defaultPriceMonthly: 50, defaultDepositAmount: 0 });
    const mkUnit = (code: string) =>
      http().post('/units').set(auth).send({
        facilityId: facility.body.id,
        unitTypeId: unitType.body.id,
        code,
        widthM: 2,
        depthM: 2,
        heightM: 2,
        basePriceMonthly: 50,
      });
    const uBase = await mkUnit('PH-BASE');
    const uExtra = await mkUnit('PH-EXTRA');

    const customer = await http()
      .post('/customers')
      .set(auth)
      .send({
        customerType: 'individual',
        firstName: 'Eva',
        lastName: 'Sanz',
        email: `eva-ph-${Date.now()}@e2e.local`,
      });
    const customerId = customer.body.id as string;
    const base = await http()
      .post('/contracts')
      .set(auth)
      .send({ customerId, unitId: uBase.body.id, priceMonthly: 50, startDate: '2026-01-01' });
    await http().post(`/contracts/${base.body.id}/sign`).set(auth).send({}).expect(200);

    const link = await http().post(`/customers/${customerId}/portal-link`).set(auth);
    const token = new URL(link.body.url).searchParams.get('token')!;
    const consume = await http().post('/portal/login/consume').send({ token });
    const portalAuth = { Authorization: `Bearer ${consume.body.accessToken}` };

    // El resumen antes de contratar dice el plazo.
    const quote = await http()
      .post(`/portal/me/units/${uExtra.body.id}/quote`)
      .set(portalAuth)
      .send({ months: 1 })
      .expect(200);
    expect(quote.body.paymentHoldHours).toBe(24);

    const startedAt = Date.now();
    const booked = await http()
      .post('/portal/me/contracts')
      .set(portalAuth)
      .send({ unitId: uExtra.body.id })
      .expect(201);

    const admin = app.get(PrismaAdminService);
    const contract = await admin.contract.findUniqueOrThrow({
      where: { id: booked.body.contractId },
    });
    expect(contract.paymentHoldHours).toBe(24);
    const deadlineMs = contract.firstPaymentDeadline!.getTime();
    expect(deadlineMs).toBeGreaterThanOrEqual(startedAt + 24 * 3_600_000 - 5_000);
    expect(deadlineMs).toBeLessThanOrEqual(Date.now() + 24 * 3_600_000 + 5_000);

    // El contrato que firma dice esas horas, no las 72 de la reserva online.
    const view = await http().get(`/public/move-in/sign/${booked.body.signingToken}`).expect(200);
    expect(view.body.termsText).toContain('en las 24 horas siguientes');
    expect(view.body.termsText).not.toContain('en las 72 horas siguientes');
  });
});
