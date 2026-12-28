import { resolvePayVia } from './pay-via';
import { CHARGEABLE_MANDATE_WHERE } from './sepa-remittance-guard';

import type { Prisma } from '@storageos/database';

/**
 * Cómo se va a pagar una factura, para decírselo al inquilino (en el correo y
 * en el PDF): cobro automático (tarjeta o adeudo por la pasarela), remesa SEPA
 * del propio negocio, o lo paga él (área de clientes y, si hay, transferencia).
 */
export type InvoicePaymentHint =
  | { via: 'auto_card'; brand: string | null; last4: string | null }
  | { via: 'auto_debit'; last4: string | null }
  | { via: 'sepa_remittance'; last4: string }
  | { via: 'manual'; transferIban: string | null };

type Db = Pick<Prisma.TransactionClient, 'tenant' | 'paymentMethod' | 'sepaMandate'>;

/** Lo paga él: ni cobro automático ni remesa. */
export async function manualPaymentHint(
  db: Pick<Db, 'tenant'>,
  tenantId: string,
): Promise<InvoicePaymentHint> {
  const tenant = await db.tenant.findUnique({
    where: { id: tenantId },
    select: { transferIban: true },
  });
  return { via: 'manual', transferIban: tenant?.transferIban ?? null };
}

export async function loadInvoicePaymentHint(
  db: Db,
  tenantId: string,
  customerId: string,
): Promise<InvoicePaymentHint> {
  const [tenant, methods, mandate] = await Promise.all([
    db.tenant.findUnique({
      where: { id: tenantId },
      select: { autoChargeOnIssue: true, transferIban: true },
    }),
    db.paymentMethod.findMany({
      where: { tenantId, customerId, deletedAt: null, type: { in: ['card', 'sepa_debit'] } },
      select: { type: true, isDefault: true, brand: true, last4: true },
    }),
    db.sepaMandate.findFirst({
      where: { tenantId, customerId, ...CHARGEABLE_MANDATE_WHERE },
      select: { ibanLast4: true },
      orderBy: { createdAt: 'desc' },
    }),
  ]);
  // La misma regla que el panel y el área de clientes.
  const pay = resolvePayVia({
    autoChargeOnIssue: !!tenant?.autoChargeOnIssue,
    methods,
    mandate,
  });
  if (pay.automatic && pay.method) {
    return pay.method.type === 'card'
      ? { via: 'auto_card', brand: pay.method.brand ?? null, last4: pay.method.last4 }
      : { via: 'auto_debit', last4: pay.method.last4 };
  }
  if (pay.via === 'sepa_mandate') return { via: 'sepa_remittance', last4: pay.last4 ?? '' };
  return { via: 'manual', transferIban: tenant?.transferIban ?? null };
}
