import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { madridToday } from './helpers/madrid-date';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ID = '00000000-0000-4000-8000-000000000000';
/** DNI de un inquilino y pasaporte de una persona autorizada. */
const DNI = '12345678Z';
const PASSPORT = 'PAB765432';
const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_ADMIN_URL! } } });

describe('Impersonación: lo reservado al negocio y documentos ocultos (e2e)', () => {
  let app: INestApplication;
  let owner: VerifiedUser;
  let superadmin: { Authorization: string };
  let support: { Authorization: string };
  let previousDemo: string | null = null;
  let customerId: string;
  let contractId: string;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function adminLogin(prefix: string, role: 'superadmin' | 'support') {
    const admin = await seedSuperAdmin(prefix);
    await db.superAdmin.update({ where: { id: admin.id }, data: { role } });
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password })
      .expect(200);
    return bearer(login.body.accessToken as string);
  }

  async function impersonate(tenantId: string, readOnly: boolean, auth = superadmin) {
    const res = await http()
      .post(`/admin/tenants/${tenantId}/impersonate`)
      .set(auth)
      .send({ reason: 'Revisar una incidencia', readOnly })
      .expect(200);
    return bearer(res.body.accessToken as string);
  }

  /** Lo que una sesión de soporte no hace ni con permiso para cambiar. */
  const reserved = () =>
    [
      ['post', `/contracts/${ID}/sign`, {}],
      ['put', '/sepa/settings', {}],
      ['put', '/settings/redsys', {}],
      ['put', '/settings/gocardless', {}],
      ['delete', '/settings/stripe-connect', {}],
      ['put', '/settings/stripe-connect/card-provider', {}],
      ['patch', '/settings/tenant/billing', { transferIban: 'ES9121000418450200051332' }],
      ['patch', '/Settings/Tenant/Billing/', { transferIban: '' }],
      ['post', '/owners', { iban: 'ES9121000418450200051332' }],
      ['patch', `/owners/${ID}`, { iban: '' }],
      ['patch', '/settings/tenant/web-analytics', { gtmContainerId: 'GTM-ABC1234' }],
      ['post', '/billing/aeat-credentials', {}],
      ['patch', '/billing/aeat-credentials/me/representative', {}],
      ['delete', '/billing/aeat-credentials/me', {}],
      ['post', `/owners/${ID}/aeat-credential`, {}],
      ['delete', `/owners/${ID}/aeat-credential`, {}],
      ['post', '/settings/data-export', {}],
      ['post', `/rgpd/customers/${customerId}/anonymize`, {}],
      ['post', `/customers/${customerId}/merge`, {}],
    ] as const;

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    app = await createTestApp();
    superadmin = await adminLogin('imp-res-root', 'superadmin');
    support = await adminLogin('imp-res-support', 'support');
    owner = await registerVerifiedUser(app, 'imp-reserved');
    await setTenantPlan(owner.slug, 'pro');
    previousDemo = (await db.platformSalesSettings.findFirst())?.demoTenantId ?? null;
    customerId = await createCustomer(app, owner.accessToken, {
      firstName: 'Lucía',
      lastName: 'Documentada',
      documentNumber: DNI,
    });
    await db.customerAuthorizedPerson.create({
      data: {
        tenantId: owner.tenantId,
        customerId,
        fullName: 'Persona autorizada',
        documentNumber: PASSPORT,
      },
    });
    ({ contractId } = await signedContractFor(app, owner.accessToken, { id: customerId }));
  }, 120_000);

  afterAll(async () => {
    await db.platformSalesSettings.updateMany({ data: { demoTenantId: previousDemo } });
    await db.$disconnect();
    await app.close();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('con cambios no firma, no toca cobros ni certificado, no exporta ni borra', async () => {
    const imp = await impersonate(owner.tenantId, false);
    for (const [method, path, body] of reserved()) {
      const res = await http()[method](path).set(imp).send(body);
      expect({ path, status: res.status, code: res.body.code }).toEqual({
        path,
        status: 403,
        code: 'not_allowed_while_impersonating',
      });
      expect(res.body.message).toMatch(/^Durante una sesión de soporte no se /);
    }
    // El resto de los ajustes de cobro sí se pueden cambiar.
    await http()
      .patch('/settings/tenant/billing')
      .set(imp)
      .send({ invoiceDueDays: 20 })
      .expect(200);
    // Y los de analítica, también quitar el contenedor.
    await http()
      .patch('/settings/tenant/web-analytics')
      .set(imp)
      .send({ gtmContainerId: '', ecommerce: true })
      .expect(200);
  });

  it('la exportación de un inquilino tampoco en solo lectura', async () => {
    for (const readOnly of [true, false]) {
      const imp = await impersonate(owner.tenantId, readOnly);
      const res = await http().get(`/rgpd/customers/${customerId}/export`).set(imp);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('not_allowed_while_impersonating');
    }
    await http()
      .get(`/rgpd/customers/${customerId}/export`)
      .set(bearer(owner.accessToken))
      .expect(200);
  });

  it('el rol soporte no ve los documentos de identidad en ninguna respuesta', async () => {
    const imp = await impersonate(owner.tenantId, true, support);
    const year = madridToday().slice(0, 4);
    const paths = [
      '/customers',
      '/customers/page',
      '/customers?search=Documentada',
      `/customers/${customerId}`,
      `/customers/${customerId}/authorized-persons`,
      '/search?q=Documentada',
      `/contracts/${contractId}`,
      `/contracts/${contractId}/signing`,
      `/fiscal/accountant-export?from=${year}-01-01&to=${year}-12-31&format=json`,
      `/fiscal/accountant-export?from=${year}-01-01&to=${year}-12-31&format=csv`,
    ];
    for (const path of paths) {
      const res = await http().get(path).set(imp).expect(200);
      const text = res.text;
      expect({ path, dni: text.includes(DNI), passport: text.includes(PASSPORT) }).toEqual({
        path,
        dni: false,
        passport: false,
      });
    }
    const detail = await http().get(`/customers/${customerId}`).set(imp).expect(200);
    expect(detail.body.documentNumber).toBe('***678Z');
    const signing = await http().get(`/contracts/${contractId}/signing`).set(imp).expect(200);
    expect(JSON.stringify(signing.body)).toContain('***678Z');
    const people = await http()
      .get(`/customers/${customerId}/authorized-persons`)
      .set(imp)
      .expect(200);
    expect(JSON.stringify(people.body)).toContain('***5432');
  });

  it('el rol soporte no descarga documentos subidos ni los PDF que los llevan', async () => {
    const imp = await impersonate(owner.tenantId, true, support);
    const root = await impersonate(owner.tenantId, true);
    for (const path of [
      `/customers/${customerId}/documents/${ID}/download`,
      `/contracts/${contractId}/signed-pdf`,
      `/contracts/${contractId}/annexes/${ID}/pdf`,
      `/invoices/${ID}/signed-pdf`,
      `/sepa/mandates/${ID}/document`,
      `/contracts/${contractId}/deposit-registry/receipt`,
    ]) {
      const res = await http().get(path).set(imp);
      expect({ path, status: res.status, code: res.body.code }).toEqual({
        path,
        status: 403,
        code: 'not_allowed_while_impersonating',
      });
      // El superadmin llega al controlador (aquí no hay fichero).
      const other = await http().get(path).set(root);
      expect({ path, code: other.body.code }).not.toEqual({
        path,
        code: 'not_allowed_while_impersonating',
      });
    }
  });

  it('el superadmin y el propio negocio los siguen viendo enteros', async () => {
    for (const auth of [
      await impersonate(owner.tenantId, true),
      await impersonate(owner.tenantId, false),
      bearer(owner.accessToken),
    ]) {
      const detail = await http().get(`/customers/${customerId}`).set(auth).expect(200);
      expect(detail.body.documentNumber).toBe(DNI);
    }
  });

  it('la cuenta de demostración queda fuera de las restricciones nuevas', async () => {
    const settings = await db.platformSalesSettings.findFirst();
    if (settings) {
      await db.platformSalesSettings.update({
        where: { id: settings.id },
        data: { demoTenantId: owner.tenantId },
      });
    } else {
      await db.platformSalesSettings.create({ data: { demoTenantId: owner.tenantId } });
    }
    const imp = await impersonate(owner.tenantId, false);
    for (const [method, path, body] of reserved()) {
      // Anonimizar y fusionar de verdad estropearían el resto de la prueba.
      if (/anonymize|merge|data-export/.test(path)) continue;
      const res = await http()[method](path).set(imp).send(body);
      expect({ path, code: res.body.code }).not.toEqual({
        path,
        code: 'not_allowed_while_impersonating',
      });
    }
    await http().get(`/rgpd/customers/${customerId}/export`).set(imp).expect(200);
    const detail = await http().get(`/customers/${customerId}`).set(imp).expect(200);
    expect(detail.body.documentNumber).toBe(DNI);
  });
});
