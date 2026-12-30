import { ServiceUnavailableException } from '@nestjs/common';

import { AccessCredentialsService } from '../../../modules/access/access-credentials.service';
import { AccessIntegrationsService } from '../../../modules/access/access-integrations.service';
import { AccessVerifyController } from '../../../modules/access/access-verify.controller';
import { SaasAddonsService } from '../../../modules/billing-saas/saas-addons.service';
import { NightPassService } from '../../../modules/portal/night-pass.service';
import { PortalService } from '../../../modules/portal/portal.service';
import { isRecoveryBlockedCallbackPath } from '../recovery-webhook-block';

/**
 * Bloqueos de negocio en modo recuperación. Cada prueba construye el servicio
 * con `Object.create` y dependencias falsas: si el bloqueo no corta antes, la
 * llamada falla con un TypeError o toca una dependencia, y la aserción lo
 * detecta. Modo normal: el mismo camino sigue llegando a su lógica.
 */
const saved = { ...process.env };

function setRecovery(on: boolean): void {
  if (on) process.env.RECOVERY_WORKER_MODE = 'true';
  else delete process.env.RECOVERY_WORKER_MODE;
}

/** Helpers privados de Stripe del servicio de extras, tipados para la prueba. */
interface SaasHelpers {
  ensureStripePrice(addon: unknown): Promise<unknown>;
  ensureStripeProduct(addon: unknown): Promise<unknown>;
  deleteStripeItem(itemId: string, prorate: boolean): Promise<unknown>;
  syncStripeItemQuantity(itemId: string, quantity: number): Promise<unknown>;
  syncStripePriceForAddon(addonId: string): Promise<unknown>;
}

const silentLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

afterEach(() => {
  process.env = { ...saved };
});

describe('recuperación: compra de accesorios (PortalService.purchaseProducts)', () => {
  function build() {
    const productSales = { create: jest.fn(), issuePendingInvoice: jest.fn() };
    const payments = { chargeInvoice: jest.fn(), assertChargeableDefaultMethod: jest.fn() };
    const admin = {
      contract: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const svc = Object.assign(Object.create(PortalService.prototype), {
      admin,
      productSales,
      payments,
      logger: silentLogger,
      requireCustomer: jest.fn().mockResolvedValue(undefined),
    });
    return { svc: svc as PortalService, productSales, payments, admin };
  }

  it('en recuperación responde 503 recovery_blocked sin crear venta, factura ni stock', async () => {
    setRecovery(true);
    const { svc, productSales, payments, admin } = build();
    await expect(
      svc.purchaseProducts('t', 'c', [{ productId: 'p', quantity: 1 }] as never),
    ).rejects.toMatchObject({ response: { code: 'recovery_blocked' } });
    await expect(
      svc.purchaseProducts('t', 'c', [{ productId: 'p', quantity: 1 }] as never),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(productSales.create).not.toHaveBeenCalled();
    expect(payments.chargeInvoice).not.toHaveBeenCalled();
    expect(admin.contract.findFirst).not.toHaveBeenCalled();
  });

  it('modo normal: pasa la guarda y llega a la comprobación de contrato', async () => {
    setRecovery(false);
    const { svc, productSales } = build();
    await expect(
      svc.purchaseProducts('t', 'c', [{ productId: 'p', quantity: 1 }] as never),
    ).rejects.toMatchObject({ response: { code: 'no_active_contract' } });
    expect(productSales.create).not.toHaveBeenCalled();
  });
});

describe('recuperación: pase nocturno (NightPassService.buy)', () => {
  function build() {
    const admin = { tenant: { findUnique: jest.fn() }, facility: { findMany: jest.fn() } };
    const credentials = {
      createNightPassForCustomer: jest.fn(),
      isCutForDebt: jest.fn().mockResolvedValue(false),
    };
    const invoices = { create: jest.fn(), issueOnPaymentReceived: jest.fn() };
    const series = { getDefault: jest.fn() };
    const payments = { chargeInvoice: jest.fn(), assertChargeableDefaultMethod: jest.fn() };
    const svc = Object.assign(Object.create(NightPassService.prototype), {
      admin,
      credentials,
      invoices,
      series,
      payments,
      logger: silentLogger,
    });
    return { svc: svc as NightPassService, admin, credentials, invoices, series, payments };
  }

  it('en recuperación responde 503 sin crear PIN, factura ni cobro (también el gratuito)', async () => {
    setRecovery(true);
    const { svc, admin, credentials, invoices, payments } = build();
    await expect(svc.buy('t', 'c')).rejects.toMatchObject({
      response: { code: 'recovery_blocked' },
    });
    expect(admin.tenant.findUnique).not.toHaveBeenCalled();
    expect(credentials.createNightPassForCustomer).not.toHaveBeenCalled();
    expect(invoices.create).not.toHaveBeenCalled();
    expect(payments.chargeInvoice).not.toHaveBeenCalled();
  });

  it('modo normal: un pase gratuito se emite sin cobro', async () => {
    setRecovery(false);
    const { svc, admin, credentials, payments } = build();
    admin.tenant.findUnique.mockResolvedValue({
      nightPassEnabled: true,
      nightPassPrice: 0,
      deletedAt: null,
    });
    admin.facility.findMany.mockResolvedValue([{ id: 'f1', name: 'Local' }]);
    credentials.createNightPassForCustomer.mockResolvedValue({ id: 'cred-1' });
    const out = await svc.buy('t', 'c');
    expect(out).toEqual({ id: 'cred-1' });
    expect(credentials.createNightPassForCustomer).toHaveBeenCalledWith('t', 'c', 'f1');
    expect(payments.chargeInvoice).not.toHaveBeenCalled();
  });
});

describe('recuperación: listeners de accesos', () => {
  function build() {
    const credentials = {
      extendScopeForContract: jest.fn(),
      rescopeForCustomer: jest.fn(),
    };
    const prisma = { withTenant: jest.fn() };
    const admin = { invoice: { findFirst: jest.fn() }, tenant: { findUnique: jest.fn() } };
    const svc = Object.assign(Object.create(AccessIntegrationsService.prototype), {
      logger: silentLogger,
      credentials,
      admin,
      prisma,
    }) as unknown as AccessIntegrationsService;
    const issue = jest.spyOn(
      svc as unknown as { issueCredential: () => Promise<void> },
      'issueCredential',
    );
    issue.mockResolvedValue(undefined);
    return { svc, credentials, issue, prisma, admin };
  }

  const payload = {
    tenantId: 't',
    customerId: 'c',
    entityId: 'e',
    scope: {},
  } as never;

  it('contract_signed en recuperación no crea credenciales', async () => {
    setRecovery(true);
    const { svc, credentials, issue } = build();
    await svc.onContractSigned(payload);
    expect(issue).not.toHaveBeenCalled();
    expect(credentials.extendScopeForContract).not.toHaveBeenCalled();
  });

  it('contract_signed en modo normal sí emite la credencial', async () => {
    setRecovery(false);
    const { svc, credentials, issue } = build();
    await svc.onContractSigned(payload);
    expect(credentials.extendScopeForContract).toHaveBeenCalledWith('t', 'c', 'e');
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it('invoice_voided, contract_unit_changed, contract_ended y pre_opening no tocan accesos en recuperación', async () => {
    setRecovery(true);
    const { svc, credentials, prisma } = build();
    await svc.onInvoiceVoided({ tenantId: 't', invoiceId: 'i' } as never);
    await svc.onContractUnitChanged({ tenantId: 't', customerId: 'c' } as never);
    await svc.onContractEnded(payload);
    await svc.onPreOpeningStarted({ tenantId: 't', customerId: 'c', contractId: 'k' } as never);
    expect(credentials.rescopeForCustomer).not.toHaveBeenCalled();
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it('suspendForDunning en recuperación no suspende ni manda comandos', async () => {
    setRecovery(true);
    const { svc } = build();
    const out = await svc.suspendForDunning({ tenantId: 't', customerId: 'c', invoiceId: 'i' });
    expect(out).toEqual({ applied: false, skipped: 'recovery_blocked' });
  });
});

describe('recuperación: extras de Stripe (SaasAddonsService)', () => {
  function build(configured = true) {
    const stripe = {
      prices: { create: jest.fn() },
      products: { create: jest.fn() },
      subscriptionItems: { del: jest.fn(), create: jest.fn(), update: jest.fn(), list: jest.fn() },
    };
    const admin = { subscriptionAddon: { update: jest.fn(), findUnique: jest.fn() } };
    const svc = Object.assign(Object.create(SaasAddonsService.prototype), {
      stripe,
      stripeGateway: { isConfigured: () => configured },
      admin,
      logger: silentLogger,
    });
    return {
      svc: svc as SaasAddonsService & Record<string, (...a: unknown[]) => unknown>,
      stripe,
      admin,
    };
  }

  it('en recuperación ningún helper de Stripe llega al SDK ni escribe en BD', async () => {
    setRecovery(true);
    const { svc, stripe, admin } = build();
    const addon = {
      id: 'a',
      slug: 's',
      name: 'n',
      priceMonthly: { toString: () => '5' },
      stripePriceId: null,
      stripeProductId: null,
    };
    const s = svc as unknown as SaasHelpers;
    await expect(s.ensureStripePrice(addon)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(s.ensureStripeProduct(addon)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(s.deleteStripeItem('si_1', false)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(s.syncStripeItemQuantity('si_1', 2)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(s.syncStripePriceForAddon('a')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(stripe.prices.create).not.toHaveBeenCalled();
    expect(stripe.products.create).not.toHaveBeenCalled();
    expect(stripe.subscriptionItems.del).not.toHaveBeenCalled();
    expect(stripe.subscriptionItems.update).not.toHaveBeenCalled();
    expect(admin.subscriptionAddon.update).not.toHaveBeenCalled();
  });

  it('modo normal: un Price ya enlazado se devuelve sin llamar a Stripe', async () => {
    setRecovery(false);
    const { svc, stripe } = build();
    const s = svc as unknown as SaasHelpers;
    const id = await s.ensureStripePrice({
      id: 'a',
      slug: 's',
      name: 'n',
      priceMonthly: { toString: () => '5' },
      stripePriceId: 'price_1',
      stripeProductId: 'prod_1',
    });
    expect(id).toBe('price_1');
    expect(stripe.prices.create).not.toHaveBeenCalled();
  });
});

describe('recuperación: credenciales de autoservicio del portal (AccessCredentialsService)', () => {
  it('regenerar, crear extra y pase nocturno cortan con 503 antes de tocar BD', async () => {
    setRecovery(true);
    const prisma = { withTenant: jest.fn() };
    const serialized = jest.fn();
    const svc = Object.assign(Object.create(AccessCredentialsService.prototype), {
      prisma,
      serialized,
      addExtra: jest.fn(),
      logger: silentLogger,
    }) as unknown as AccessCredentialsService;
    expect(() => svc.createExtraForCustomer('t', 'c', { label: 'x' } as never)).toThrow(
      ServiceUnavailableException,
    );
    await expect(svc.regenerateForCustomer('t', 'c', 'cr')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(svc.createNightPassForCustomer('t', 'c', 'f')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(prisma.withTenant).not.toHaveBeenCalled();
    expect(serialized).not.toHaveBeenCalled();
  });
});

describe('recuperación: webhooks de correo, WhatsApp, Telegram y cámaras', () => {
  it.each([
    '/webhooks/whatsapp',
    '/v1/webhooks/whatsapp',
    '/webhooks/email-inbound',
    '/webhooks/email-events/brevo',
    '/webhooks/telegram',
    '/webhooks/cameras/events',
  ])('se corta %s en recuperación', (path) => {
    expect(isRecoveryBlockedCallbackPath(path)).toBe(true);
  });

  it('no corta rutas de negocio que no son webhooks', () => {
    expect(isRecoveryBlockedCallbackPath('/access/verify')).toBe(false);
    expect(isRecoveryBlockedCallbackPath('/webhooks/whatsapp-otro')).toBe(false);
  });
});

describe('recuperación: /access/verify no concede entradas', () => {
  it('responde 503 antes de autenticar, decidir o registrar nada', async () => {
    setRecovery(true);
    const service = { authenticateDevice: jest.fn(), verify: jest.fn(), log: jest.fn() };
    const ctrl = Object.assign(Object.create(AccessVerifyController.prototype), { service });
    await expect(
      (ctrl as unknown as { run(a: object): Promise<unknown> }).run({
        apiKey: 'k',
        method: 'pin',
        credential: '1234',
        deviceRef: 'd',
        ipAddress: '1.2.3.4',
      }),
    ).rejects.toMatchObject({ response: { code: 'recovery_blocked' } });
    expect(service.authenticateDevice).not.toHaveBeenCalled();
    expect(service.verify).not.toHaveBeenCalled();
  });
});
