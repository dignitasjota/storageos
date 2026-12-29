import { InvoicesService } from '../invoices.service';

import type { AuditService } from '../../auth/audit.service';
import type { PrismaService } from '../../database/prisma.service';
import type { GoCardlessChargeService } from '../../payments/gocardless/gocardless-charge.service';
import type { PaymentGateway } from '../../payments/payment-gateway.interface';

/**
 * Refund REAL vía pasarela (bug de dinero): el botón «Reembolsar» solo tocaba
 * la BD; el dinero nunca salía de Stripe. Ahora, si el pago tiene
 * `gatewayPaymentId`, se llama a `gateway.refund` y se actualiza
 * `payment.refundedAmount` para que el webhook `charge.refunded` no doble-cuente.
 */

const TENANT = '019e3d20-aaaa-7c2f-bf37-6511065b9fc5';
const INVOICE = '019e3d20-cccc-7c2f-bf37-6511065b9fc5';

/** Fila de factura suficiente para `toDto`. */
function invoiceRow(overrides: Record<string, unknown> = {}) {
  const now = new Date('2026-05-01T00:00:00.000Z');
  return {
    id: INVOICE,
    invoiceNumber: 'A-1',
    seriesId: 'series-1',
    series: { code: 'A' },
    sequenceNumber: 1,
    customerId: 'cust-1',
    customer: null,
    contractId: null,
    contract: null,
    status: 'paid',
    invoiceType: 'F1',
    rectifiesInvoiceId: null,
    rectifiesInvoice: null,
    rectifiedBy: [],
    lateFeeForInvoiceId: null,
    lateFeeInvoice: null,
    rectificationReason: null,
    correctionMethod: null,
    issueDate: now,
    dueDate: now,
    periodStart: null,
    periodEnd: null,
    subtotal: 100,
    taxAmount: 0,
    total: 100,
    amountPaid: 100,
    amountRefunded: 0,
    currency: 'EUR',
    pdfUrl: null,
    notes: null,
    hash: 'h',
    previousHash: null,
    qrCodeUrl: null,
    verifactuMode: 'verifactu',
    aeatSentAt: null,
    aeatStatus: null,
    aeatCsv: null,
    holdedDocumentId: null,
    paidAt: now,
    cancelledAt: null,
    items: [],
    payments: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function buildService(deps: {
  gatewayPayment: Record<string, unknown> | null;
  gatewayRefund?: jest.Mock;
  goCardlessRefund?: jest.Mock;
}) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    invoice: {
      findFirst: jest.fn().mockResolvedValue(invoiceRow()),
      // Lectura fresca con la fila bloqueada: misma fila que `findFirst`.
      findUniqueOrThrow: jest.fn((): unknown => tx.invoice.findFirst()),
      update: jest
        .fn()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve(invoiceRow(data)),
        ),
    },
    payment: {
      findFirst: jest.fn().mockResolvedValue(deps.gatewayPayment),
      // Con id de pasarela, el cobro de la prueba; si no, el dinero cobrado de la
      // factura (límite del reembolso).
      findMany: jest.fn(
        async ({ where }: { where: { gatewayPaymentId?: unknown } }): Promise<unknown[]> =>
          where.gatewayPaymentId
            ? deps.gatewayPayment
              ? [deps.gatewayPayment]
              : []
            : [{ amount: 1000 }],
      ),
      update: jest.fn().mockResolvedValue(undefined),
    },
    invoiceRefund: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(undefined),
    },
  };
  const prisma = {
    withTenant: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const audit = { write: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const gateway = {
    refund: deps.gatewayRefund ?? jest.fn(),
  } as unknown as PaymentGateway;
  const goCardlessCharge = {
    refund: deps.goCardlessRefund ?? jest.fn(),
  } as unknown as GoCardlessChargeService;
  const events = { emit: jest.fn() };
  const service = new InvoicesService(
    prisma,
    audit,
    null as never,
    null as never,
    events as never,
    null as never,
    null as never,
    gateway,
    null as never,
    goCardlessCharge,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
  );
  return { service, tx, gateway, goCardlessCharge, events };
}

describe('InvoicesService.refund — reembolso real vía pasarela', () => {
  it('con pago de pasarela: llama a gateway.refund y actualiza payment.refundedAmount (anti-doble-cómputo)', async () => {
    const gatewayRefund = jest
      .fn()
      .mockResolvedValue({ gatewayRefundId: 're_1', status: 'succeeded' });
    const { service, tx } = buildService({
      gatewayPayment: {
        id: 'pay-1',
        gatewayPaymentId: 'pi_x',
        gateway: 'stripe',
        amount: 100,
        refundedAmount: 0,
        status: 'succeeded',
      },
      gatewayRefund,
    });

    const result = await service.refund({
      tenantId: TENANT,
      userId: 'user-1',
      invoiceId: INVOICE,
      input: { amount: 50, reason: 'descuento' },
      meta: {},
    });

    // Devolvió el dinero DE VERDAD (50 € → 5000 céntimos).
    expect(gatewayRefund).toHaveBeenCalledWith(
      expect.objectContaining({ gatewayPaymentId: 'pi_x', amountCents: 5000 }),
    );
    // Actualizó payment.refundedAmount → el webhook posterior no doble-cuenta.
    expect(tx.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'pay-1' },
        data: expect.objectContaining({ refundedAmount: 50, status: 'partially_refunded' }),
      }),
    );
    expect(result.status).toBe('partially_refunded');
  });

  it('Stripe Connect: devuelve la parte de la comisión de lo devuelto y la anota en el pago', async () => {
    const gatewayRefund = jest.fn().mockResolvedValue({
      gatewayRefundId: 're_c',
      status: 'succeeded',
      applicationFeeRefundedCents: 121,
    });
    const { service, tx } = buildService({
      gatewayPayment: {
        id: 'pay-c',
        gatewayPaymentId: 'pi_c',
        gateway: 'stripe',
        stripeAccountId: 'acct_t',
        amount: 121,
        refundedAmount: 0,
        applicationFeeAmount: 2.42,
        applicationFeeRefunded: 0,
        status: 'succeeded',
      },
      gatewayRefund,
    });
    await service.refund({
      tenantId: TENANT,
      userId: 'user-1',
      invoiceId: INVOICE,
      input: { amount: 60.5 },
      meta: {},
    });
    expect(gatewayRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        stripeAccount: 'acct_t',
        amountCents: 6050,
        applicationFeeRefundCents: 121,
      }),
    );
    // El total acumulado de comisión devuelta (0 + 1,21), nunca a la baja: el
    // aviso `application_fee.refunded` de Stripe pone también su total.
    const raw = tx.$executeRaw.mock.calls[0] as unknown[];
    expect((raw[0] as string[]).join('?')).toMatch(/GREATEST\(application_fee_refunded/);
    expect(raw[1]).toBe(1.21);
    expect(raw[2]).toBe('pay-c');
  });

  it('Stripe Connect: si la comisión no se pudo devolver, avisa y no la da por devuelta', async () => {
    const gatewayRefund = jest.fn().mockResolvedValue({
      gatewayRefundId: 're_d',
      status: 'succeeded',
      applicationFeeRefundedCents: 0,
      applicationFeeRefundFailed: true,
    });
    const { service, tx, events } = buildService({
      gatewayPayment: {
        id: 'pay-d',
        gatewayPaymentId: 'pi_d',
        gateway: 'stripe',
        stripeAccountId: 'acct_t',
        amount: 100,
        refundedAmount: 0,
        applicationFeeAmount: 2,
        applicationFeeRefunded: 0,
        status: 'succeeded',
      },
      gatewayRefund,
    });
    await service.refund({
      tenantId: TENANT,
      userId: 'user-1',
      invoiceId: INVOICE,
      input: { amount: 100 },
      meta: {},
    });
    expect(events.emit).toHaveBeenCalledWith(
      'domain.platform_fee_refund_failed',
      expect.objectContaining({ paymentId: 'pay-d', amount: 2 }),
    );
    const data = (tx.payment.update.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data.applicationFeeRefunded).toBeUndefined();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('sin pago de pasarela (cobro manual): NO llama al gateway; anota la devolución y cómo salió el dinero', async () => {
    const gatewayRefund = jest.fn();
    const { service, tx } = buildService({ gatewayPayment: null, gatewayRefund });
    // Cobros a mano de la factura (los que no tienen id de pasarela).
    tx.payment.findMany.mockImplementation(({ where }) =>
      Promise.resolve(
        where.gatewayPaymentId === null
          ? [{ id: 'pay-tr', amount: 100, refundedAmount: 0, methodType: 'bank_transfer' }]
          : where.gatewayPaymentId
            ? []
            : [{ amount: 1000 }],
      ),
    );

    await service.refund({
      tenantId: TENANT,
      userId: 'user-1',
      invoiceId: INVOICE,
      input: { amount: 30 },
      meta: {},
    });

    expect(gatewayRefund).not.toHaveBeenCalled();
    expect(tx.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'pay-tr' },
        data: expect.objectContaining({ refundedAmount: 30, status: 'partially_refunded' }),
      }),
    );
    expect(tx.invoiceRefund.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          via: 'manual',
          method: 'bank_transfer',
          paymentId: 'pay-tr',
        }),
      }),
    );
    expect(tx.invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amountRefunded: 30 }) }),
    );
  });

  it('si la pasarela rechaza el reembolso: lanza y NO toca la BD', async () => {
    const gatewayRefund = jest
      .fn()
      .mockResolvedValue({ gatewayRefundId: 're_2', status: 'failed' });
    const { service, tx } = buildService({
      gatewayPayment: {
        id: 'pay-1',
        gatewayPaymentId: 'pi_x',
        gateway: 'stripe',
        amount: 100,
        refundedAmount: 0,
        status: 'succeeded',
      },
      gatewayRefund,
    });

    await expect(
      service.refund({
        tenantId: TENANT,
        userId: 'user-1',
        invoiceId: INVOICE,
        input: { amount: 50 },
        meta: {},
      }),
    ).rejects.toMatchObject({ response: { code: 'gateway_refund_failed' } });
    // Solo la marca de «sin confirmar», puesta antes y quitada al negarla.
    expect(tx.payment.update).toHaveBeenLastCalledWith({
      where: { id: 'pay-1' },
      data: { refundUnconfirmedTotal: null, refundUnconfirmedAt: null },
    });
    expect(tx.invoice.update).not.toHaveBeenCalled();
  });

  it('cobro por GoCardless: reembolsa por su API (no llama a Stripe) y actualiza la BD', async () => {
    const gatewayRefund = jest.fn();
    const goCardlessRefund = jest
      .fn()
      .mockResolvedValue({ gatewayRefundId: 'RF-1', status: 'processing' });
    const { service, tx } = buildService({
      gatewayPayment: {
        id: 'pay-1',
        gatewayPaymentId: 'PM-gc-1',
        gateway: 'gocardless',
        amount: 100,
        refundedAmount: 20,
        status: 'partially_refunded',
      },
      gatewayRefund,
      goCardlessRefund,
    });

    const result = await service.refund({
      tenantId: TENANT,
      userId: 'user-1',
      invoiceId: INVOICE,
      input: { amount: 50, reason: 'baja' },
      meta: {},
    });

    // Se reembolsó por GoCardless (no por Stripe), con el confirmation acumulado
    // (20 ya reembolsados + 50 = 70 € → 7000 céntimos).
    expect(gatewayRefund).not.toHaveBeenCalled();
    expect(goCardlessRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: 'PM-gc-1',
        amountCents: 5000,
        totalAmountConfirmationCents: 7000,
      }),
    );
    expect(tx.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'pay-1' },
        data: expect.objectContaining({ refundedAmount: 70 }),
      }),
    );
    expect(result.status).toBe('partially_refunded');
  });

  it('GoCardless rechaza el reembolso: lanza y NO toca la BD', async () => {
    const goCardlessRefund = jest
      .fn()
      .mockResolvedValue({ gatewayRefundId: 'gc_refund_failed_x', status: 'failed' });
    const { service, tx } = buildService({
      gatewayPayment: {
        id: 'pay-1',
        gatewayPaymentId: 'PM-gc-1',
        gateway: 'gocardless',
        amount: 100,
        refundedAmount: 0,
        status: 'succeeded',
      },
      goCardlessRefund,
    });

    await expect(
      service.refund({
        tenantId: TENANT,
        userId: 'user-1',
        invoiceId: INVOICE,
        input: { amount: 50 },
        meta: {},
      }),
    ).rejects.toMatchObject({ response: { code: 'gateway_refund_failed' } });
    // Solo la marca de «sin confirmar», puesta antes y quitada al negarla.
    expect(tx.payment.update).toHaveBeenLastCalledWith({
      where: { id: 'pay-1' },
      data: { refundUnconfirmedTotal: null, refundUnconfirmedAt: null },
    });
    expect(tx.invoice.update).not.toHaveBeenCalled();
  });

  it('cobro con el TPV (Redsys): pide devolverlo en el banco y después lo registra', async () => {
    const gatewayRefund = jest.fn();
    const { service, tx } = buildService({
      gatewayPayment: {
        id: 'pay-1',
        gatewayPaymentId: 'redsys-order-1',
        gateway: 'redsys',
        amount: 100,
        refundedAmount: 0,
        status: 'succeeded',
      },
      gatewayRefund,
    });

    await expect(
      service.refund({
        tenantId: TENANT,
        userId: 'user-1',
        invoiceId: INVOICE,
        input: { amount: 50 },
        meta: {},
      }),
    ).rejects.toMatchObject({ response: { code: 'refund_needs_bank' } });
    expect(tx.invoice.update).not.toHaveBeenCalled();

    const result = await service.refund({
      tenantId: TENANT,
      userId: 'user-1',
      invoiceId: INVOICE,
      input: { amount: 50, registeredExternally: true },
      meta: {},
    });
    expect(gatewayRefund).not.toHaveBeenCalled();
    expect(tx.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'pay-1' },
        data: expect.objectContaining({ refundedAmount: 50, status: 'partially_refunded' }),
      }),
    );
    expect(tx.invoiceRefund.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ via: 'bank', amount: 50 }) }),
    );
    expect(result.status).toBe('partially_refunded');
  });

  it('la misma devolución dos veces seguidas desde el panel: 409 la segunda', async () => {
    const { service, tx } = buildService({ gatewayPayment: null });
    tx.invoiceRefund.findFirst.mockResolvedValueOnce({ id: 'r-1' });
    await expect(
      service.refund({
        tenantId: TENANT,
        userId: 'user-1',
        invoiceId: INVOICE,
        input: { amount: 30 },
        meta: {},
        rejectDuplicate: true,
      }),
    ).rejects.toMatchObject({ response: { code: 'duplicate_refund' } });
    expect(tx.invoice.update).not.toHaveBeenCalled();
  });

  describe('sin respuesta de la pasarela', () => {
    const PAYMENT = {
      id: 'pay-1',
      gatewayPaymentId: 'PM1',
      gateway: 'gocardless',
      amount: 100,
      refundedAmount: 20,
      status: 'partially_refunded',
    };
    const PENDING = { refundUnconfirmedTotal: 70, refundUnconfirmedAt: new Date() };
    const refund = (service: InvoicesService, input: { amount: number; method?: 'credit' }) =>
      service.refund({ tenantId: TENANT, userId: 'user-1', invoiceId: INVOICE, input, meta: {} });

    it('queda anotada antes de pedirla y dice que no se sabe', async () => {
      const goCardlessRefund = jest.fn();
      const { service, tx } = buildService({ gatewayPayment: PAYMENT, goCardlessRefund });
      goCardlessRefund.mockImplementation(async () => {
        expect(tx.payment.update).toHaveBeenCalledWith({
          where: { id: 'pay-1' },
          data: { refundUnconfirmedTotal: 70, refundUnconfirmedAt: expect.any(Date) },
        });
        return { gatewayRefundId: '', status: 'unknown' };
      });
      await expect(refund(service, { amount: 50 })).rejects.toMatchObject({
        response: { code: 'refund_unconfirmed' },
      });
      // La marca sigue puesta y no se anota ninguna devolución.
      expect(tx.payment.update).toHaveBeenCalledTimes(1);
      expect(tx.invoice.update).not.toHaveBeenCalled();
      expect(tx.invoiceRefund.create).not.toHaveBeenCalled();
    });

    it('repetida por el mismo importe: misma clave, comprobando antes', async () => {
      const goCardlessRefund = jest
        .fn()
        .mockResolvedValue({ gatewayRefundId: 'RF1', status: 'processing' });
      const { service, tx } = buildService({
        gatewayPayment: { ...PAYMENT, ...PENDING },
        goCardlessRefund,
      });
      await refund(service, { amount: 50 });
      expect(goCardlessRefund).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: 'refund-pay-1-7000', checkExisting: true }),
      );
      expect(tx.payment.update).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ refundedAmount: 70, refundUnconfirmedTotal: null }),
        }),
      );
    });

    it.each([{ amount: 30 }, { amount: 50, method: 'credit' as const }])(
      'de otra forma (%j): avisa y no devuelve nada',
      async (input) => {
        const goCardlessRefund = jest.fn();
        const { service, tx } = buildService({
          gatewayPayment: { ...PAYMENT, ...PENDING },
          goCardlessRefund,
        });
        await expect(refund(service, input)).rejects.toMatchObject({
          response: { code: 'refund_unconfirmed_pending', details: { amount: 50 } },
        });
        expect(goCardlessRefund).not.toHaveBeenCalled();
        expect(tx.invoice.update).not.toHaveBeenCalled();
      },
    );

    it('aclarada por el aviso de la pasarela: se puede devolver el resto', async () => {
      const goCardlessRefund = jest
        .fn()
        .mockResolvedValue({ gatewayRefundId: 'RF2', status: 'processing' });
      const { service } = buildService({
        gatewayPayment: { ...PAYMENT, ...PENDING, refundedAmount: 70 },
        goCardlessRefund,
      });
      await refund(service, { amount: 30 });
      expect(goCardlessRefund).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: 'refund-pay-1-10000' }),
      );
    });
  });
});
