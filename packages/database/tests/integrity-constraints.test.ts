import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createPrismaClient } from '../src/prisma-client';

/**
 * Importes, estados y borrados de dinero y de prueba: lo que la base de datos
 * rechaza aunque la aplicación se equivoque o alguien lo haga a mano.
 */

const admin = createPrismaClient();
const SLUG = 'integrity-a';

let tenantId: string;
let customerId: string;
let seriesId: string;
let invoiceId: string;
let paymentId: string;

async function cleanup(): Promise<void> {
  const where = { tenant: { slug: SLUG } };
  await admin.invoiceRefund.deleteMany({ where });
  await admin.payment.deleteMany({ where });
  await admin.invoice.deleteMany({ where });
  await admin.sepaMandate.deleteMany({ where });
  await admin.customer.deleteMany({ where });
  await admin.invoiceSeries.deleteMany({ where });
  await admin.tenant.deleteMany({ where: { slug: SLUG } });
}

beforeAll(async () => {
  await cleanup();
  tenantId = (await admin.tenant.create({ data: { name: SLUG, slug: SLUG } })).id;
  customerId = (await admin.customer.create({ data: { tenantId, firstName: 'Ana' } })).id;
  seriesId = (
    await admin.invoiceSeries.create({
      data: { tenantId, name: 'General', code: 'A', prefix: 'FA' },
    })
  ).id;
  invoiceId = (
    await admin.invoice.create({
      data: {
        tenantId,
        seriesId,
        sequenceNumber: 1,
        invoiceNumber: 'FA-1',
        customerId,
        status: 'paid',
        total: 10,
        amountPaid: 10,
      },
    })
  ).id;
  paymentId = (
    await admin.payment.create({
      data: {
        tenantId,
        invoiceId,
        customerId,
        amount: 10,
        status: 'succeeded',
        methodType: 'cash',
      },
    })
  ).id;
});

afterAll(async () => {
  await cleanup();
  await admin.$disconnect();
});

describe('restricciones de integridad', () => {
  it('quedan todas validadas en una base sin incumplimientos', async () => {
    const rows = await admin.$queryRaw<{ constraint_name: string; status: string }[]>`
      SELECT constraint_name, status FROM integrity_check()`;
    expect(rows.length).toBeGreaterThan(30);
    expect(rows.filter((r) => r.status !== 'validada')).toEqual([]);
  });

  it('rechaza importes y estados imposibles', async () => {
    await expect(
      admin.payment.update({ where: { id: paymentId }, data: { amount: 0 } }),
    ).rejects.toThrow(/payments_amount_positive_check/);
    await expect(
      admin.payment.update({ where: { id: paymentId }, data: { refundedAmount: 11 } }),
    ).rejects.toThrow(/payments_refunded_amount_check/);
    await expect(
      admin.invoice.update({ where: { id: invoiceId }, data: { amountPaid: -1 } }),
    ).rejects.toThrow(/invoices_amount_paid_check/);
    await expect(
      admin.invoice.update({ where: { id: invoiceId }, data: { kind: 'recibo' } }),
    ).rejects.toThrow(/invoices_kind_check/);
  });

  it('admite un abono saldado con importes en negativo', async () => {
    const credit = await admin.invoice.create({
      data: {
        tenantId,
        seriesId,
        sequenceNumber: 2,
        invoiceNumber: 'R-1',
        customerId,
        status: 'paid',
        invoiceType: 'R4',
        total: -10,
        amountPaid: -10,
      },
    });
    expect(Number(credit.amountPaid)).toBe(-10);
  });

  it('no deja borrar una factura con cobros ni un inquilino con mandato', async () => {
    await expect(admin.invoice.delete({ where: { id: invoiceId } })).rejects.toThrow();
    const payment = await admin.payment.findUniqueOrThrow({ where: { id: paymentId } });
    expect(payment.invoiceId).toBe(invoiceId);

    const other = await admin.customer.create({ data: { tenantId, firstName: 'Luis' } });
    await admin.sepaMandate.create({
      data: {
        tenantId,
        customerId: other.id,
        reference: 'MND-INTEGRITY',
        debtorName: 'Luis',
        ibanEncrypted: 'x',
        ibanLast4: '0000',
        signedAt: new Date('2027-01-01'),
      },
    });
    await expect(admin.customer.delete({ where: { id: other.id } })).rejects.toThrow();
  });

  it('el cobro que no cuadra con su factura aparece en la comprobación', async () => {
    const mine = async () =>
      (
        await admin.$queryRaw<{ invoice_id: string }[]>`
          SELECT invoice_id FROM invoice_payment_mismatches()
           WHERE tenant_id = ${tenantId}::uuid`
      ).map((r) => r.invoice_id);
    expect(await mine()).toEqual([]);
    await admin.invoice.update({ where: { id: invoiceId }, data: { amountPaid: 7 } });
    expect(await mine()).toEqual([invoiceId]);
    await admin.invoice.update({ where: { id: invoiceId }, data: { amountPaid: 10 } });
  });

  it('con filas que la incumplen no se crea, y se crea al corregirlas', async () => {
    const rollback = new Error('rollback');
    const seen: string[] = [];
    await expect(
      admin.$transaction(async (tx) => {
        const status = async () =>
          (
            await tx.$queryRaw<{ status: string }[]>`
              SELECT status FROM integrity_check()
               WHERE constraint_name = 'payments_amount_positive_check'`
          )[0]!.status;
        await tx.$executeRaw`ALTER TABLE payments DROP CONSTRAINT payments_amount_positive_check`;
        await tx.payment.update({ where: { id: paymentId }, data: { amount: 0 } });
        await tx.$executeRaw`SELECT integrity_add(1)`;
        await tx.$executeRaw`SELECT integrity_validate()`;
        seen.push(await status());
        // La fila antigua se sigue pudiendo tocar.
        await tx.payment.update({ where: { id: paymentId }, data: { notes: 'revisar' } });
        await tx.payment.update({ where: { id: paymentId }, data: { amount: 10 } });
        await tx.$executeRaw`SELECT integrity_add(1)`;
        seen.push(await status());
        await tx.$executeRaw`SELECT integrity_validate()`;
        seen.push(await status());
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(seen).toEqual(['falta', 'sin validar', 'validada']);
  });
});
