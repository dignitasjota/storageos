import { createHash, createHmac } from 'node:crypto';

import {
  purchaseLineKind,
  serverPaymentMethod,
  tenantPurchase,
  type BrowserPurchaseDto,
  type ServerPaymentProvider,
  type TenantPurchase,
} from '@storageos/shared';

import { deriveLinkKeys, signingKey, type LinkSecrets } from './crypto/link-keys';
import { tenantServerConversionActive } from './ga4-server-conversion';
import { toCents } from './money';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

/** Clave del `transaction_id` (HMAC), derivada de la maestra sin reutilizarla tal cual. */
export function ga4TransactionKey(secrets: LinkSecrets): Buffer {
  return signingKey(
    deriveLinkKeys(secrets, (s) => createHash('sha256').update(`ga4-transaction:v1:${s}`).digest()),
  );
}

/**
 * `transaction_id` que se manda a GA4: estable para la misma contratación (GA4
 * deduplica por él) pero sin exponer el id interno del contrato.
 */
export function ga4TransactionId(key: Buffer, contractId: string): string {
  return createHmac('sha256', key).update(contractId).digest('hex').slice(0, 32);
}

/** Estados de una factura que ya se cobró (aunque después se devolviera). */
const COLLECTED = ['paid', 'partially_refunded', 'refunded'] as const;

/**
 * ¿Es la primera factura con importe que se cobra de esa contratación? Las
 * cuotas siguientes no son una venta nueva.
 */
export async function isFirstContractPayment(
  admin: PrismaAdminService,
  args: { tenantId: string; contractId: string; invoiceId: string; paidAt: Date | null },
): Promise<boolean> {
  const earlier = await admin.invoice.count({
    where: {
      tenantId: args.tenantId,
      contractId: args.contractId,
      kind: 'invoice',
      status: { in: [...COLLECTED] },
      total: { gt: 0 },
      id: { not: args.invoiceId },
      paidAt: { lt: args.paidAt ?? new Date() },
      deletedAt: null,
    },
  });
  return earlier === 0;
}

/**
 * Compra (`purchase` de GA4) de una factura si es el primer pago de una
 * contratación, o null. Importes sin IVA ni fianza, leídos de la factura: no se
 * recalcula ninguna tarifa ni promoción.
 */
export async function contractPurchase(
  admin: PrismaAdminService,
  key: Buffer,
  args: {
    tenantId: string;
    invoiceId: string;
    payment?: { methodType: string | null; provider: ServerPaymentProvider };
  },
): Promise<{ contractId: string; purchase: TenantPurchase } | null> {
  const invoice = await admin.invoice.findFirst({
    where: {
      id: args.invoiceId,
      tenantId: args.tenantId,
      kind: 'invoice',
      deletedAt: null,
      contractId: { not: null },
    },
    select: {
      total: true,
      paidAt: true,
      items: { select: { description: true, total: true, taxAmount: true } },
      tenant: { select: { currency: true } },
      contract: {
        select: {
          id: true,
          priceMonthly: true,
          discountAmount: true,
          firstPaymentMonths: true,
          billingIntervalMonths: true,
          couponRedemptions: {
            select: { freeMonths: true, coupon: { select: { code: true } } },
            take: 1,
          },
          unit: {
            select: {
              areaM2: true,
              unitType: { select: { id: true, name: true, propertyKind: true } },
              facility: { select: { id: true, publicSlug: true, name: true } },
            },
          },
        },
      },
    },
  });
  const contract = invoice?.contract;
  // Sin importe no hay cobro: no es una compra.
  if (!invoice || !contract || Number(invoice.total) <= 0) return null;
  if (
    !(await isFirstContractPayment(admin, {
      tenantId: args.tenantId,
      contractId: contract.id,
      invoiceId: args.invoiceId,
      paidAt: invoice.paidAt,
    }))
  ) {
    return null;
  }
  const redemption = contract.couponRedemptions[0];
  const interval = contract.billingIntervalMonths;
  const months = interval > 1 ? interval : contract.firstPaymentMonths;
  const { unit } = contract;
  return {
    contractId: contract.id,
    purchase: tenantPurchase({
      transactionId: ga4TransactionId(key, contract.id),
      currency: invoice.tenant.currency,
      lines: invoice.items.map((i) => ({
        kind: purchaseLineKind(i.description),
        netCents: toCents(i.total) - toCents(i.taxAmount),
        taxCents: toCents(i.taxAmount),
      })),
      unit: {
        typeId: unit.unitType.id,
        typeName: unit.unitType.name,
        areaM2: unit.areaM2 == null ? null : Number(unit.areaM2),
        housing: unit.unitType.propertyKind === 'housing',
      },
      facility: unit.facility,
      monthlyPrice: Math.max(0, Number(contract.priceMonthly) - Number(contract.discountAmount)),
      // Un solo mes sin cupón va prorrateado: no son meses completos.
      months: months > 1 || redemption ? months : null,
      freeMonths: redemption?.freeMonths ?? 0,
      coupon: redemption?.coupon.code ?? null,
      ...(args.payment
        ? {
            paymentMethod: serverPaymentMethod(args.payment.methodType),
            paymentProvider: args.payment.provider,
          }
        : {}),
    }),
  };
}

/**
 * La misma compra para el navegador, solo si el negocio mide con GA4 y no la
 * manda ya el servidor (nunca las dos). Nunca falla: la medición no puede
 * parar un cobro.
 */
export async function browserPurchase(
  admin: PrismaAdminService,
  secrets: LinkSecrets,
  args: { tenantId: string; invoiceId: string },
): Promise<BrowserPurchaseDto | null> {
  try {
    const tenant = await admin.tenant.findUnique({
      where: { id: args.tenantId },
      select: {
        id: true,
        slug: true,
        googleAnalyticsId: true,
        ga4ApiSecretEncrypted: true,
        webAnalyticsEnabled: true,
        webEcommerceEnabled: true,
      },
    });
    if (!tenant?.googleAnalyticsId || !tenant.webAnalyticsEnabled || !tenant.webEcommerceEnabled) {
      return null;
    }
    if (await tenantServerConversionActive(admin, tenant)) {
      return null;
    }
    const found = await contractPurchase(admin, ga4TransactionKey(secrets), args);
    return found ? { tenantSlug: tenant.slug, purchase: found.purchase } : null;
  } catch {
    return null;
  }
}
