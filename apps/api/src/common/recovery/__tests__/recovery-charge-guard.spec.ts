import { ServiceUnavailableException } from '@nestjs/common';

import { BillingSaasService } from '../../../modules/billing-saas/billing-saas.service';
import { PlatformRedsysService } from '../../../modules/billing-saas/platform-redsys/platform-redsys.service';
import { PlatformSepaRemittanceService } from '../../../modules/billing-saas/platform-sepa/platform-sepa-remittance.service';
import { GoCardlessChargeService } from '../../../modules/payments/gocardless/gocardless-charge.service';
import { GoCardlessMandatesService } from '../../../modules/payments/gocardless/gocardless-mandates.service';
import { PaymentMethodsService } from '../../../modules/payments/payment-methods.service';
import { PaymentRetryService } from '../../../modules/payments/payment-retry.service';
import { PaymentsService } from '../../../modules/payments/payments.service';
import { RedsysChargeService } from '../../../modules/payments/redsys/redsys-charge.service';
import { RedsysService } from '../../../modules/payments/redsys/redsys.service';
import { SepaAutomationService } from '../../../modules/sepa/sepa-automation.service';
import { SepaService } from '../../../modules/sepa/sepa.service';
import { assertRecoveryChargeAllowed } from '../recovery-charge-guard';

const RECOVERY = { RECOVERY_WORKER_MODE: 'true' } as NodeJS.ProcessEnv;
const saved = { ...process.env };

/**
 * Las entradas de cobro se prueban SIN construir el servicio: `Object.create`
 * deja sin dependencias. Si la aserción no corta antes, el método fallaría con
 * un TypeError (no con 503), que es lo que se comprueba.
 */
const ARGS = {
  tenantId: 't',
  invoiceId: 'i',
  userId: null,
  input: {},
  opts: {},
  meta: {},
} as never;

const ENTRY_POINTS: Array<[string, { prototype: object }, string]> = [
  ['PaymentsService', PaymentsService, 'chargeInvoice'],
  ['PaymentsService', PaymentsService, 'bulkCharge'],
  ['PaymentMethodsService', PaymentMethodsService, 'createSetupIntent'],
  ['RedsysService', RedsysService, 'createRedirect'],
  ['RedsysChargeService', RedsysChargeService, 'charge'],
  ['GoCardlessChargeService', GoCardlessChargeService, 'charge'],
  ['GoCardlessMandatesService', GoCardlessMandatesService, 'startFlow'],
  ['GoCardlessMandatesService', GoCardlessMandatesService, 'completeFlow'],
  ['BillingSaasService', BillingSaasService, 'createCheckoutSession'],
  ['BillingSaasService', BillingSaasService, 'createPortalSession'],
  ['BillingSaasService', BillingSaasService, 'changePlanSelfService'],
  ['PlatformRedsysService', PlatformRedsysService, 'createRedirect'],
  ['PlatformRedsysService', PlatformRedsysService, 'runAutoCharges'],
  ['SepaService', SepaService, 'createRemittance'],
  ['PlatformSepaRemittanceService', PlatformSepaRemittanceService, 'createRemittance'],
  ['PlatformSepaRemittanceService', PlatformSepaRemittanceService, 'autoPrepare'],
  ['SepaAutomationService', SepaAutomationService, 'autoPrepareAll'],
  ['PaymentRetryService', PaymentRetryService, 'runRetries'],
];

describe('assertRecoveryChargeAllowed', () => {
  afterEach(() => {
    process.env = { ...saved };
  });

  it('en recuperación lanza 503 con código recovery_blocked', () => {
    expect(() => assertRecoveryChargeAllowed('cobrar', RECOVERY)).toThrow(
      ServiceUnavailableException,
    );
    try {
      assertRecoveryChargeAllowed('cobrar', RECOVERY);
    } catch (err) {
      expect((err as ServiceUnavailableException).getStatus()).toBe(503);
      expect((err as ServiceUnavailableException).getResponse()).toMatchObject({
        code: 'recovery_blocked',
      });
    }
  });

  it('en modo normal no lanza', () => {
    expect(() =>
      assertRecoveryChargeAllowed('cobrar', { RECOVERY_WORKER_MODE: 'false' } as never),
    ).not.toThrow();
    expect(() => assertRecoveryChargeAllowed('cobrar', {} as NodeJS.ProcessEnv)).not.toThrow();
  });
});

describe('entradas de cobro, sesión de pago y remesa (modo recuperación)', () => {
  afterEach(() => {
    process.env = { ...saved };
  });

  it.each(ENTRY_POINTS)('%s.%s responde 503 antes de tocar nada', async (_name, klass, method) => {
    process.env = { ...process.env, ...RECOVERY };
    const fn = (klass.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>)[method];
    const instance = Object.create(klass.prototype) as Record<string, unknown>;
    const err = await (fn as (...a: unknown[]) => Promise<unknown>)
      .apply(instance, [ARGS, ARGS, ARGS])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).getResponse()).toMatchObject({
      code: 'recovery_blocked',
    });
  });

  it.each(ENTRY_POINTS)(
    '%s.%s en modo normal no se bloquea por recuperación',
    async (_name, klass, method) => {
      process.env = { ...process.env, RECOVERY_WORKER_MODE: 'false' };
      const fn = (klass.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>)[method];
      const instance = Object.create(klass.prototype) as Record<string, unknown>;
      const err = await (fn as (...a: unknown[]) => Promise<unknown>)
        .apply(instance, [ARGS, ARGS, ARGS])
        .catch((e: unknown) => e);
      // Sin dependencias el método falla más adelante, pero nunca con el 503 de recuperación.
      expect(err).not.toBeInstanceOf(ServiceUnavailableException);
    },
  );
});
