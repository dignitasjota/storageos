import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { loadInvoicePaymentHint } from '../src/common/invoice-payment-hint';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const CREDITOR_IBAN = 'ES9121000418450200051332';
const DEBTOR_IBAN = 'ES7921000813610123456789';

/**
 * Un mandato SEPA firmado es una forma de pago: el área de clientes, el panel y
 * los correos de factura lo cuentan igual (sus recibos van en la remesa).
 */
describe('Mandato SEPA como forma de pago (e2e)', () => {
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

  it('el portal, el panel y el correo dicen «domiciliación SEPA» con el mandato firmado', async () => {
    const http = () => request(app.getHttpServer());
    const owner = await registerVerifiedUser(app, 'portalsepamandate');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantPlan(owner.slug, 'pro');
    await ensureDefaultSeries(app, owner.accessToken);
    await http()
      .put('/sepa/settings')
      .set(auth)
      .send({
        creditorName: 'Trasteros SL',
        creditorId: 'ES97ZZZB12345678',
        creditorIban: CREDITOR_IBAN,
        enabled: true,
      })
      .expect(200);
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: 2,
      pricePerUnit: 50,
    });
    const newCustomer = async (firstName: string, unitId: string) => {
      const c = await http()
        .post('/customers')
        .set(auth)
        .send({
          customerType: 'individual',
          firstName,
          lastName: 'Domiciliada',
          email: `${firstName.toLowerCase()}-sepa@e2e.local`,
          country: 'ES',
        })
        .expect(201);
      const contract = await http()
        .post('/contracts')
        .set(auth)
        .send({
          customerId: c.body.id,
          unitId,
          startDate: '2026-01-01',
          priceMonthly: 50,
          depositAmount: 0,
        })
        .expect(201);
      await http().post(`/contracts/${contract.body.id}/sign`).set(auth).send({}).expect(200);
      return c.body.id as string;
    };
    const signed = await newCustomer('Ana', unitIds[0]!);
    const pending = await newCustomer('Bea', unitIds[1]!);

    // Ana: mandato firmado fuera (importado). Bea: mandato aún sin firmar.
    const mandate = await http()
      .post('/sepa/mandates')
      .set(auth)
      .send({ customerId: signed, iban: DEBTOR_IBAN, signedOutside: true, signedAt: '2026-01-15' })
      .expect(201);
    await db.sepaMandate.create({
      data: {
        tenantId: owner.tenantId,
        customerId: pending,
        reference: `MND-PEND-${Date.now()}`,
        ibanEncrypted: 'x',
        ibanLast4: '6789',
        signedAt: new Date('2026-01-15'),
        status: 'active',
        signatureStatus: 'pending',
      },
    });

    const portalAuth = async (customerId: string) => {
      const link = await http().post(`/customers/${customerId}/portal-link`).set(auth).expect(201);
      const token = new URL(link.body.url).searchParams.get('token');
      const session = await http().post('/portal/login/consume').send({ token }).expect(200);
      return { Authorization: `Bearer ${session.body.accessToken}` };
    };

    const ana = await portalAuth(signed);
    const account = await http().get('/portal/me/account').set(ana).expect(200);
    expect(account.body).toMatchObject({
      payVia: 'sepa_mandate',
      payLast4: '6789',
      automatic: true,
      sepaMandate: { reference: mandate.body.reference, ibanLast4: '6789' },
    });
    // No tiene tarjeta ni IBAN en la pasarela: la lista de métodos va vacía,
    // pero el área de clientes ya no dice «sin método de pago» (usa `sepaMandate`).
    expect(await http().get('/portal/me/payment-methods').set(ana).expect(200)).toHaveProperty(
      'body',
      [],
    );

    const panel = await http().get(`/customers/${signed}/account`).set(auth).expect(200);
    expect(panel.body).toMatchObject({
      payVia: 'sepa_mandate',
      payViaLabel: 'Domiciliación SEPA ··6789',
    });
    const overview = await http().get('/customers/overview').set(auth).expect(200);
    const row = (id: string) => overview.body.find((r: { id: string }) => r.id === id);
    expect(row(signed).payVia).toBe('sepa_mandate');
    expect(row(pending).payVia).toBeNull();
    expect(await loadInvoicePaymentHint(db, owner.tenantId, signed)).toEqual({
      via: 'sepa_remittance',
      last4: '6789',
    });

    // Bea: el mandato sin firmar no cobra nada.
    const bea = await portalAuth(pending);
    const beaAccount = await http().get('/portal/me/account').set(bea).expect(200);
    expect(beaAccount.body).toMatchObject({ payVia: null, automatic: false, sepaMandate: null });

    // Con una tarjeta guardada y el cobro automático apagado sigue mandando la
    // remesa (es la que cobra); con el cobro automático, la tarjeta.
    await db.paymentMethod.create({
      data: {
        tenantId: owner.tenantId,
        customerId: signed,
        type: 'card',
        gateway: 'stripe',
        gatewayTokenEncrypted: 'x',
        last4: '4242',
        brand: 'visa',
        isDefault: true,
      },
    });
    const withCard = await http().get('/portal/me/account').set(ana).expect(200);
    expect(withCard.body).toMatchObject({ payVia: 'sepa_mandate', automatic: true });
    expect(
      (await http().get(`/customers/${signed}/account`).set(auth).expect(200)).body.payVia,
    ).toBe('sepa_mandate');

    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { autoChargeOnIssue: true },
    });
    const auto = await http().get('/portal/me/account').set(ana).expect(200);
    expect(auto.body).toMatchObject({ payVia: 'card', payLast4: '4242', automatic: true });
    expect(auto.body.sepaMandate).toMatchObject({ ibanLast4: '6789' });
    const autoPanel = await http().get(`/customers/${signed}/account`).set(auth).expect(200);
    expect(autoPanel.body).toMatchObject({ payVia: 'card', autoCharge: true });
    expect(await loadInvoicePaymentHint(db, owner.tenantId, signed)).toMatchObject({
      via: 'auto_card',
      last4: '4242',
    });
  });
});
