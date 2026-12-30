import { UnrecoverableError } from 'bullmq';

import { BillingRecurringProcessor } from '../../../modules/billing/billing-recurring.processor';
import { PlatformInvoicesService } from '../../../modules/billing-saas/platform-invoices.service';
import { PlatformRedsysService } from '../../../modules/billing-saas/platform-redsys/platform-redsys.service';
import { ContractAnnexesService } from '../../../modules/move-in/contract-annexes.service';

const saved = { ...process.env };

beforeEach(() => {
  delete process.env.RECOVERY_WORKER_MODE;
  process.env.RECOVERY_READ_ONLY = 'true';
});
afterEach(() => {
  process.env = { ...saved };
});

/** Llama a un método con un `this` falso (sin levantar el módulo). */
function call(service: { prototype: object }, method: string, self: object, ...args: unknown[]) {
  const fn = (service.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!;
  return fn.call(self, ...args);
}

describe('lecturas sin efectos en recuperación', () => {
  it('el PDF de un anexo que aún no existe no se genera', async () => {
    const self = { files: { putObject: jest.fn() }, renderPdf: jest.fn() };
    await expect(
      call(ContractAnnexesService, 'pdfUrl', self, { status: 'signed', pdfKey: null }),
    ).rejects.toMatchObject({ response: { code: 'recovery_blocked' } });
    expect(self.renderPdf).not.toHaveBeenCalled();
    expect(self.files.putObject).not.toHaveBeenCalled();
  });

  it.each(['getPdfUrl', 'getPdfUrlForTenant'])(
    '%s: sin PDF no lo genera; con PDF lo entrega',
    async (method) => {
      const found = jest.fn().mockResolvedValue({ id: 'i', pdfUrl: null });
      const self = {
        admin: { platformInvoice: { findUnique: found, findFirst: found } },
        ensurePdf: jest.fn(),
        files: { getPresignedGetUrl: jest.fn().mockResolvedValue('url') },
      };
      await expect(call(PlatformInvoicesService, method, self, 'i', 't')).rejects.toMatchObject({
        response: { code: 'recovery_blocked' },
      });
      expect(self.ensurePdf).not.toHaveBeenCalled();

      found.mockResolvedValue({ id: 'i', pdfUrl: 'clave.pdf' });
      await expect(call(PlatformInvoicesService, method, self, 'i', 't')).resolves.toEqual({
        url: 'url',
      });
    },
  );

  it.each([
    ['true', false],
    ['false', true],
  ])('opciones de pago de Redsys con RECOVERY_READ_ONLY=%s: syncUnits=%s', async (value, sync) => {
    process.env.RECOVERY_READ_ONLY = value;
    const dueFor = jest.fn().mockResolvedValue(null);
    const sub = {
      billingMode: 'manual',
      status: 'active',
      currentPeriodEnd: new Date(),
      plan: { name: 'Basic', includedUnits: 19 },
    };
    const none = { findUnique: jest.fn().mockResolvedValue(null) };
    const self = {
      resolved: jest.fn().mockResolvedValue({ enabled: true }),
      dueFor,
      admin: {
        tenantSubscription: { findUnique: jest.fn().mockResolvedValue(sub) },
        tenant: none,
        platformRedsysCard: none,
        subscriptionPlan: none,
      },
    };
    await call(PlatformRedsysService, 'paymentOptions', self, 't');
    expect(dueFor).toHaveBeenCalledWith('t', { syncUnits: sync });
  });

  it('el worker no reintenta un PDF sin vincular, y sí otros fallos', async () => {
    process.env.RECOVERY_READ_ONLY = 'false';
    const job = { name: 'invoice-pdf', data: { tenantId: 't', invoiceId: 'i', refresh: true } };
    const generate = jest.fn().mockRejectedValue({ response: { code: 'invoice_pdf_unlinked' } });
    const self = { pdf: { generate } };
    await expect(call(BillingRecurringProcessor, 'process', self, job)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    const other = new Error('almacén caído');
    generate.mockRejectedValue(other);
    await expect(call(BillingRecurringProcessor, 'process', self, job)).rejects.toBe(other);
  });
});
