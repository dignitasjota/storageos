import { randomBytes } from 'node:crypto';

import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { PLATFORM_CREDITOR_ADDRESS, platformMandateBody } from './helpers/platform-sepa';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'sepa-redsys-comunes@storageos.local';
const IBAN = 'ES9121000418450200051332';

/** Data URL PNG de `bytes` bytes (el servidor no decodifica la imagen). */
function pngOf(bytes: number): string {
  return `data:image/png;base64,${randomBytes(bytes).toString('base64')}`;
}

/**
 * Arreglos transversales de la revisión de «Cuenta SEPA», «Remesas SEPA» y
 * «TPV Redsys» (2026-12-09): tamaño de las firmas y del cuerpo, impersonación
 * y pagos, y tenants dados de baja.
 */
describe('Comunes de SEPA y Redsys (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let adminToken: string;
  const http = () => request(app.getHttpServer());
  const admin = () => ({ Authorization: `Bearer ${adminToken}` });

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Comunes',
        role: 'superadmin',
      },
    });
    app = await createTestApp();
    adminToken = (
      await http().post('/admin/auth/login').send({ email: ADMIN_EMAIL, password: 'AdminTest!23' })
    ).body.accessToken as string;
    await http()
      .put('/admin/platform-sepa/settings')
      .set(admin())
      .send({
        creditorName: 'TrasterOS SL',
        ...PLATFORM_CREDITOR_ADDRESS,
        creditorId: 'ES23ZZZ47690558N',
        creditorIban: IBAN,
        creditorBic: 'BBVAESMMXXX',
        enabled: true,
      })
      .expect(200);
  });

  afterAll(async () => {
    await app.close();
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  describe('firmas dibujadas y tamaño del cuerpo', () => {
    it('una firma de 300 KB (lo que mandaba el pad de antes en escritorio) firma el mandato', async () => {
      const t = await registerVerifiedUser(app, 'comfirmagrande');
      const signatureImage = pngOf(220_000); // ~293 KB en base64
      const res = await http()
        .post('/settings/saas-billing/sepa-mandate')
        .set({ Authorization: `Bearer ${t.accessToken}` })
        .send({
          ...platformMandateBody(IBAN),
          method: 'drawn',
          typedSignature: undefined,
          signatureImage,
        });
      expect(res.status).toBe(200);
      const stored = await db.platformSepaMandate.findFirst({
        where: { tenantId: t.tenantId },
        orderBy: { createdAt: 'desc' },
        select: { signatureImage: true },
      });
      expect(stored?.signatureImage).toBe(signatureImage);
    });

    it('la firma del contrato en el local admite una firma grande', async () => {
      const t = await registerVerifiedUser(app, 'comfirmacontrato');
      const auth = { Authorization: `Bearer ${t.accessToken}` };
      const customerId = await createCustomer(app, t.accessToken, { firstName: 'Ana' });
      const facility = await http()
        .post('/facilities')
        .set(auth)
        .send({ name: 'Local firma', city: 'Madrid', postalCode: '28001' })
        .expect(201);
      const type = await http()
        .post('/unit-types')
        .set(auth)
        .send({ name: 'Mediano', defaultPriceMonthly: 50 })
        .expect(201);
      const unit = await http()
        .post('/units')
        .set(auth)
        .send({
          facilityId: facility.body.id,
          unitTypeId: type.body.id,
          code: 'F1',
          widthM: 2,
          depthM: 2,
          heightM: 2,
          basePriceMonthly: 50,
        })
        .expect(201);
      const contract = await http()
        .post('/contracts')
        .set(auth)
        .send({
          customerId,
          unitId: unit.body.id,
          startDate: '2026-01-01',
          priceMonthly: 50,
          depositAmount: 0,
        })
        .expect(201);
      const terms = await http()
        .get(`/contracts/${contract.body.id}/general-terms`)
        .set(auth)
        .expect(200);
      const signatureImage = pngOf(200_000);
      await http()
        .post(`/contracts/${contract.body.id}/sign`)
        .set(auth)
        .send({
          signerName: 'Ana Pérez',
          method: 'drawn',
          signatureImage,
          generalTermsHash: terms.body.hash,
        })
        .expect(200);
      const stored = await db.contractSignature.findFirst({
        where: { contractId: contract.body.id },
        select: { signatureImage: true },
      });
      expect(stored?.signatureImage).toBe(signatureImage);
    });

    it('un cuerpo que pasa del límite da 413 con mensaje, no 500', async () => {
      const t = await registerVerifiedUser(app, 'comfirma413');
      const auth = { Authorization: `Bearer ${t.accessToken}` };
      // Ruta de firma: más de 1 MB.
      const big = await http()
        .post('/settings/saas-billing/sepa-mandate')
        .set(auth)
        .send({ ...platformMandateBody(IBAN), method: 'drawn', signatureImage: pngOf(900_000) });
      expect(big.status).toBe(413);
      expect(big.body.code).toBe('payload_too_large');
      expect(big.body.message).toMatch(/firma dibujada/);
      // Cualquier otra ruta se queda en 100 KB.
      const other = await http()
        .post('/customers')
        .set(auth)
        .send({ customerType: 'individual', firstName: 'X', notes: 'a'.repeat(150_000) });
      expect(other.status).toBe(413);
      expect(other.body.code).toBe('payload_too_large');
    });

    it('una firma que no es PNG ni JPEG (SVG) se rechaza con 400', async () => {
      const t = await registerVerifiedUser(app, 'comfirmasvg');
      const res = await http()
        .post('/settings/saas-billing/sepa-mandate')
        .set({ Authorization: `Bearer ${t.accessToken}` })
        .send({
          ...platformMandateBody(IBAN),
          method: 'drawn',
          signatureImage: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        })
        .expect(400);
      expect(res.body.message).toMatch(/no es una imagen válida/);
    });

    it('un JSON roto da 400, no 500', async () => {
      const t = await registerVerifiedUser(app, 'comjsonroto');
      await http()
        .post('/settings/saas-billing/sepa-mandate')
        .set({ Authorization: `Bearer ${t.accessToken}`, 'Content-Type': 'application/json' })
        .send('{"iban": ')
        .expect(400);
    });
  });

  describe('sesión de soporte con cambios', () => {
    it('no firma ni cancela el mandato, ni paga, ni cambia de plan; sí corrige los datos fiscales', async () => {
      const t = await registerVerifiedUser(app, 'comimppago');
      const imp = await http()
        .post(`/admin/tenants/${t.tenantId}/impersonate`)
        .set(admin())
        .send({ reason: 'ayudar con el pago', readOnly: false })
        .expect(200);
      const auth = { Authorization: `Bearer ${imp.body.accessToken as string}` };

      const blocked: [string, string, object | undefined][] = [
        ['post', '/settings/saas-billing/sepa-mandate', platformMandateBody(IBAN)],
        ['delete', '/settings/saas-billing/sepa-mandate', undefined],
        ['post', '/settings/saas-billing/redsys/redirect', { payMethod: 'card' }],
        ['delete', '/settings/saas-billing/redsys/card', undefined],
        ['post', '/settings/saas-billing/checkout', { planId: t.tenantId }],
        ['post', '/settings/saas-billing/portal', { returnUrl: 'https://x.test' }],
        ['post', '/settings/saas-billing/change-plan', { planId: t.tenantId }],
        ['post', '/settings/saas-billing/addons', { addonId: t.tenantId }],
        ['post', '/settings/saas-billing/cancel-request', {}],
        ['post', '/settings/stripe-connect/dashboard-link', {}],
      ];
      for (const [method, url, body] of blocked) {
        const req = method === 'post' ? http().post(url) : http().delete(url);
        const res = await req.set(auth).send(body ?? {});
        expect({ url, status: res.status, code: res.body.code }).toEqual({
          url,
          status: 403,
          code: 'not_allowed_while_impersonating',
        });
      }
      expect(await db.platformSepaMandate.count({ where: { tenantId: t.tenantId } })).toBe(0);

      // Corregir los datos fiscales sí se puede.
      const fiscal = await http().post('/settings/saas-billing/billing-details').set(auth).send({});
      expect(fiscal.status).not.toBe(403);
    });
  });

  describe('tenant dado de baja', () => {
    it('queda en solo lectura: ni escribe ni paga, pero descarga sus datos y escribe a soporte', async () => {
      const t = await registerVerifiedUser(app, 'combaja');
      const auth = { Authorization: `Bearer ${t.accessToken}` };
      await db.tenant.update({
        where: { id: t.tenantId },
        data: { status: 'cancelled', canceledAt: new Date() },
      });
      await db.tenantSubscription.update({
        where: { tenantId: t.tenantId },
        data: { status: 'cancelled' },
      });

      await http().get('/customers').set(auth).expect(200);
      const write = await http()
        .post('/customers')
        .set(auth)
        .send({ customerType: 'individual', firstName: 'Nuevo' })
        .expect(403);
      expect(write.body.code).toBe('tenant_cancelled_read_only');
      expect(write.body.message).toMatch(/dada de baja/);

      for (const url of [
        '/settings/saas-billing/redsys/redirect',
        '/settings/saas-billing/sepa-mandate',
        '/settings/saas-billing/checkout',
      ]) {
        const pay = await http().post(url).set(auth).send({});
        expect({ url, status: pay.status, code: pay.body.code }).toEqual({
          url,
          status: 403,
          code: 'tenant_cancelled_read_only',
        });
      }

      const exported = await http().post('/settings/data-export').set(auth).send({});
      expect(exported.status).not.toBe(403);
      await http()
        .post('/support/tickets')
        .set(auth)
        .send({ subject: 'Quiero volver', body: 'Hola, quiero reactivar la cuenta.' })
        .expect(201);

      const status = await http().get('/settings/billing-status').set(auth).expect(200);
      expect(status.body).toMatchObject({ cancelled: true, expired: false, hasIssue: true });
    });
  });
});
