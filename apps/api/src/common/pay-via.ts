/**
 * Cómo se le cobra a un inquilino, con la misma regla en el panel (lista,
 * ficha y estado de cuenta), el área de clientes y los correos de factura
 * (`loadInvoicePaymentHint`):
 *
 * 1. Con el cobro automático del negocio y una tarjeta o adeudo guardados →
 *    se cobra solo con ese método al emitir la factura.
 * 2. Si no, con un mandato SEPA cobrable (firmado o firmado fuera, activo) →
 *    va en la remesa SEPA del negocio: también es automático.
 * 3. Si no, con un método guardado → lo tiene, pero hay que cobrarle a mano.
 * 4. Sin nada → paga a mano.
 */
export interface PayViaMethod {
  type: string;
  isDefault: boolean;
  last4: string | null;
  brand?: string | null;
}

export interface ResolvedPayVia<M extends PayViaMethod> {
  via: 'card' | 'sepa_debit' | 'sepa_mandate' | null;
  /** El método guardado que se usa (null con remesa o sin nada). */
  method: M | null;
  /** Últimas cifras de la tarjeta, del IBAN del adeudo o del IBAN del mandato. */
  last4: string | null;
  /** Se cobra sin que el inquilino haga nada. */
  automatic: boolean;
}

export function resolvePayVia<M extends PayViaMethod>(args: {
  autoChargeOnIssue: boolean;
  methods: M[];
  mandate: { ibanLast4: string } | null;
}): ResolvedPayVia<M> {
  const pm = args.methods.find((m) => m.isDefault) ?? args.methods[0] ?? null;
  if (pm && args.autoChargeOnIssue) {
    return { via: pm.type as 'card' | 'sepa_debit', method: pm, last4: pm.last4, automatic: true };
  }
  if (args.mandate) {
    return { via: 'sepa_mandate', method: null, last4: args.mandate.ibanLast4, automatic: true };
  }
  if (pm) {
    return {
      via: pm.type as 'card' | 'sepa_debit',
      method: pm,
      last4: pm.last4,
      automatic: false,
    };
  }
  return { via: null, method: null, last4: null, automatic: false };
}
