import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { uniqueCompanyTaxId } from './helpers/tax-id';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/** Un NIF solo puede emitir desde un sitio: una empresa o un propietario. */
describe('NIF de los propietarios frente a los demás emisores (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
  });

  afterAll(async () => {
    await admin.superAdminNotification.deleteMany({ where: { type: 'tenant.claim_conflict' } });
    await app.close();
    await cleanupTestTenants();
  });

  async function account(suffix: string) {
    const user = await registerVerifiedUser(app, suffix);
    await setTenantFeatureOverride(user.slug, 'multi_owner', true);
    const auth = { Authorization: `Bearer ${user.accessToken}` };
    return {
      ...user,
      auth,
      company: (taxId: string, address = 'C/ Uno 1') =>
        http().post('/settings/saas-billing/billing-details').set(auth).send({
          legalName: 'Gestora SL',
          taxId,
          address,
          city: 'Sevilla',
          postalCode: '41001',
        }),
      addOwner: (taxId: string, legalName = 'Propietaria SL') =>
        http().post('/owners').set(auth).send({ legalName, taxId }),
      editOwner: (id: string, body: Record<string, unknown>) =>
        http().patch(`/owners/${id}`).set(auth).send(body),
    };
  }

  const notices = (tenantId: string) =>
    admin.superAdminNotification.findMany({
      where: { type: 'tenant.claim_conflict', link: `/admin/tenants/${tenantId}` },
      orderBy: { createdAt: 'asc' },
    });

  it('no admite el NIF de la propia empresa, ni al revés', async () => {
    const a = await account('nifprop');
    const companyNif = uniqueCompanyTaxId();
    await a.company(companyNif).expect(200);

    const dup = await a.addOwner(companyNif.toLowerCase()).expect(409);
    expect(dup.body.code).toBe('owner_tax_id_is_company');

    const ownerNif = uniqueCompanyTaxId();
    const owner = await a.addOwner(ownerNif).expect(201);
    expect(owner.body.sameTaxIdAsCompany).toBe(false);
    const change = await a.editOwner(owner.body.id, { taxId: companyNif }).expect(409);
    expect(change.body.code).toBe('owner_tax_id_is_company');

    // La empresa tampoco toma el NIF de un propietario suyo…
    const reverse = await a.company(ownerNif).expect(409);
    expect(reverse.body.code).toBe('tax_id_is_owner');
    // …salvo que ya no esté activo.
    await a.editOwner(owner.body.id, { isActive: false }).expect(200);
    await a.company(ownerNif).expect(200);
  });

  it('no admite el de otra cuenta, sin decir de quién es, y avisa al super admin', async () => {
    const a = await account('nifcuentaa');
    const b = await account('nifcuentab');
    const companyNif = uniqueCompanyTaxId();
    const ownerNif = uniqueCompanyTaxId();
    await a.company(companyNif).expect(200);
    const owner = await a.addOwner(ownerNif, 'Dueña Secreta SL').expect(201);

    for (const nif of [companyNif, ownerNif]) {
      const res = await b.addOwner(nif).expect(409);
      expect(res.body.code).toBe('tax_id_in_use');
      expect(res.body.message).not.toMatch(/Secreta|Gestora|nifcuentaa/i);
    }
    const asCompany = await b.company(ownerNif).expect(409);
    expect(asCompany.body.code).toBe('tax_id_in_use');
    expect(asCompany.body.message).not.toMatch(/Secreta/);
    expect(await notices(b.tenantId)).toHaveLength(3);

    // El propietario deja a su administrador: el nuevo ya lo puede dar de alta.
    await a.editOwner(owner.body.id, { isActive: false }).expect(200);
    await b.addOwner(ownerNif).expect(201);
  });

  it('dos altas a la vez con el mismo NIF: solo entra una', async () => {
    const [a, b] = [await account('nifraceuno'), await account('nifracedos')];
    for (let i = 0; i < 4; i += 1) {
      const nif = uniqueCompanyTaxId();
      const statuses = (
        await Promise.all([a.addOwner(nif), i % 2 ? b.addOwner(nif) : b.company(nif)])
      ).map((r) => r.status);
      expect(statuses.filter((s) => s < 300)).toHaveLength(1);
      expect(statuses).toContain(409);
    }
  });

  it('lo que ya estaba repetido sigue editándose y facturando, y se avisa', async () => {
    const a = await account('nifviejoa');
    const b = await account('nifviejob');
    await ensureDefaultSeries(app, a.accessToken);
    const nif = uniqueCompanyTaxId();
    // Datos anteriores a la comprobación: empresa y propietario de A y propietario de B.
    await a.company(nif).expect(200);
    const mine = await admin.owner.create({
      data: { tenantId: a.tenantId, legalName: 'Gestora SL', taxId: nif },
    });
    const theirs = await admin.owner.create({
      data: { tenantId: b.tenantId, legalName: 'Repetida SL', taxId: nif },
    });

    // Editar otros datos, también si el formulario manda el NIF de siempre.
    const edited = await a
      .editOwner(mine.id, { taxId: nif, phone: '600000000', feeValue: 5 })
      .expect(200);
    expect(edited.body).toMatchObject({ phone: '600000000', sameTaxIdAsCompany: true });
    await b.editOwner(theirs.id, { phone: '611111111' }).expect(200);
    await a.company(nif, 'C/ Nueva 2').expect(200);

    // Facturar a nombre de ese propietario.
    const { facilityId, unitIds } = await createFacilityWithUnits(app, a.accessToken, {
      unitsCount: 1,
      pricePerUnit: 100,
    });
    await http()
      .patch(`/facilities/${facilityId}`)
      .set(a.auth)
      .send({ ownerId: mine.id })
      .expect(200);
    const customerId = await createCustomer(app, a.accessToken);
    const contract = await http()
      .post('/contracts')
      .set(a.auth)
      .send({
        customerId,
        unitId: unitIds[0],
        startDate: '2026-01-01',
        priceMonthly: 100,
        depositAmount: 0,
      })
      .expect(201);
    await http().post(`/contracts/${contract.body.id}/sign`).set(a.auth).send({}).expect(200);
    const draft = await http()
      .post('/invoices')
      .set(a.auth)
      .send({
        customerId,
        contractId: contract.body.id,
        items: [{ description: 'Alquiler', quantity: 1, unitPrice: 100, taxRate: 21 }],
      })
      .expect(201);
    const issued = await http()
      .post(`/invoices/${draft.body.id}/issue`)
      .set(a.auth)
      .send({})
      .expect(200);
    expect(issued.body).toMatchObject({ status: 'issued', ownerId: mine.id });

    // Avisos: al propio negocio por el suyo; al super admin por el de otra cuenta.
    const list = await http().get('/owners').set(a.auth).expect(200);
    expect(list.body[0].sameTaxIdAsCompany).toBe(true);
    const health = await http().get('/settings/tenant/health').set(a.auth).expect(200);
    expect(health.body.map((i: { key: string }) => i.key)).toContain('owner_with_company_tax_id');
    const [notice] = await notices(b.tenantId);
    expect(notice?.title).toContain('comparte el NIF de un propietario');
    expect(notice?.body).toContain('No se ha bloqueado nada');
  });
});
