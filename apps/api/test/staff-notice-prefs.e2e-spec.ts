import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { scopedUser } from './helpers/scoped-user';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { MyNoticePrefsDto } from '@storageos/shared';

describe('Qué avisos recibe cada usuario (e2e)', () => {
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
  const pushOf = (body: MyNoticePrefsDto) =>
    Object.fromEntries(body.groups.map((g) => [g.key, g.push]));

  it('cada uno elige los suyos y lo nuevo empieza apagado', async () => {
    const owner = await registerVerifiedUser(app, 'notice-prefs');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    const initial = await http().get('/me/notification-prefs').set(auth).expect(200);
    expect(pushOf(initial.body)).toMatchObject({
      bookings: true,
      leads: true,
      messages: true,
      contracts_signed: false,
      payments: false,
      billing: false,
    });

    await http()
      .patch('/me/notification-prefs')
      .set(auth)
      .send({ push: { payments: true, leads: false } })
      .expect(200);
    const after = await http()
      .patch('/me/notification-prefs')
      .set(auth)
      .send({ push: { billing: true } })
      .expect(200);
    // El segundo cambio no deshace el primero.
    expect(pushOf(after.body)).toMatchObject({ payments: true, leads: false, billing: true });

    // El compañero conserva los suyos.
    const mate = await scopedUser(app, owner, { role: 'staff', facilityIds: [], tag: 'np' });
    const other = await http().get('/me/notification-prefs').set(mate).expect(200);
    expect(pushOf(other.body)).toMatchObject({ leads: true, payments: false });

    await http()
      .patch('/me/notification-prefs')
      .set(auth)
      .send({ push: { inventado: true } })
      .expect(400);
    await http().get('/me/notification-prefs').expect(401);
  });

  it('un contrato firmado deja su aviso en la campana, con quién y qué trastero', async () => {
    const owner = await registerVerifiedUser(app, 'notice-signed');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customer = await http()
      .post('/customers')
      .set(auth)
      .send({
        customerType: 'individual',
        firstName: 'Ana',
        lastName: 'Avisos',
        email: `ana-${Date.now()}@e2e.local`,
      })
      .expect(201);
    const { contractId } = await signedContractFor(app, owner.accessToken, {
      id: customer.body.id,
    });

    const admin = app.get(PrismaAdminService);
    let notice = null;
    for (let i = 0; i < 30 && !notice; i++) {
      notice = await admin.notification.findFirst({
        where: { tenantId: owner.tenantId, type: 'contract.signed' },
      });
      if (!notice) await new Promise((r) => setTimeout(r, 100));
    }
    expect(notice?.link).toBe(`/contracts/${contractId}`);
    expect(notice?.body).toContain('Ana Avisos');
    expect(notice?.facilityId).not.toBeNull();
  });
});
