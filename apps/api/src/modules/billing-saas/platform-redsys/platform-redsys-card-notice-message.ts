import { platformEmailShell } from '@storageos/shared';

import { formatDateLong, formatEurGrouped as formatEur } from '../../../common/format';

const BRANDS: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'American Express',
  diners: 'Diners',
  jcb: 'JCB',
};

export interface CardLabelInput {
  brand: string | null;
  last4: string | null;
}

/** «Visa ···· 4242» (o «tu tarjeta» sin datos). */
export function cardLabel(card: CardLabelInput): string {
  const brand = card.brand ? (BRANDS[card.brand] ?? card.brand) : null;
  if (brand && card.last4) return `${brand} ···· ${card.last4}`;
  if (card.last4) return `la tarjeta ···· ${card.last4}`;
  return brand ? `tu ${brand}` : 'tu tarjeta';
}

function escapeHtml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function render(
  paragraphs: string[],
  button: string,
  link: string,
): { html: string; text: string } {
  const html = platformEmailShell(
    paragraphs.map((t) => `<p style="margin:0 0 12px">${escapeHtml(t)}</p>`).join('') +
      `<p style="margin:20px 0 4px"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:600">${escapeHtml(button)}</a></p>`,
  );
  const text = `${paragraphs.join('\n\n')}\n\n${button}: ${link}`;
  return { html, text };
}

/** Lo que dice `readableCardError` cuando el banco no da un motivo conocido. */
const GENERIC_REASON = 'el banco ha rechazado el cobro';

export interface ChargeFailedNoticeInput {
  tenantName: string;
  card: CardLabelInput;
  amount: number;
  /** El motivo en palabras («no hay saldo suficiente»). */
  reason: string;
  /** Cuándo se vuelve a intentar (null = no quedan intentos). */
  retryAt: Date | null;
  /** Intentos que quedan tras este. */
  attemptsLeft: number;
  link: string;
}

/**
 * Primer rechazo del cobro automático de una cuota: el motivo en palabras, el
 * día del reintento y cómo pagar con otra tarjeta.
 */
export function chargeFailedNoticeMessage(m: ChargeFailedNoticeInput): {
  subject: string;
  html: string;
  text: string;
} {
  const label = cardLabel(m.card);
  const paragraphs = [
    'Hola,',
    `Hoy hemos intentado cobrar la cuota de la suscripción de ${m.tenantName} a TrasterOS (${formatEur(m.amount)}, IVA incluido) con ${label} y el banco ${
      m.reason === GENERIC_REASON
        ? 'lo ha rechazado sin decirnos el motivo (tu banco te lo puede aclarar)'
        : `no lo ha aceptado: ${m.reason}`
    }.`,
    m.retryAt
      ? `No tienes que hacer nada si el problema se resuelve solo (por ejemplo, saldo o límite de la tarjeta): lo volveremos a intentar el ${formatDateLong(m.retryAt)}${m.attemptsLeft > 1 ? ` (quedan ${m.attemptsLeft} intentos)` : ' (es el último intento)'}.`
      : 'No lo volveremos a intentar con esta tarjeta.',
    'Si prefieres, paga ahora la cuota con otra tarjeta o con Bizum en Ajustes → Suscripción. Si marcas «Guardar la tarjeta…», los próximos cobros irán con la nueva.',
    'Si ya lo has resuelto, ignora este correo.',
  ];
  return {
    subject: `No hemos podido cobrar tu suscripción con ${label}`,
    ...render(paragraphs, 'Ir a Suscripción', m.link),
  };
}

export interface CardExpiryNoticeInput {
  tenantName: string;
  card: CardLabelInput;
  /** Último día en que vale (`YYYY-MM-DD`). */
  expiresOn: string;
  expired: boolean;
  /** Próximo cobro automático (null si no se sabe). */
  nextChargeAt: Date | null;
  link: string;
}

/** La tarjeta guardada caduca dentro de un mes o ya ha caducado. */
export function cardExpiryNoticeMessage(m: CardExpiryNoticeInput): {
  subject: string;
  html: string;
  text: string;
} {
  const label = cardLabel(m.card);
  const date = formatDateLong(new Date(`${m.expiresOn}T12:00:00Z`));
  const next = m.nextChargeAt ? ` (el próximo es el ${formatDateLong(m.nextChargeAt)})` : '';
  const paragraphs = m.expired
    ? [
        'Hola,',
        `La tarjeta con la que cobramos la suscripción de ${m.tenantName} a TrasterOS, ${label}, caducó el ${date}. Con ella los próximos cobros${next} no saldrán.`,
        'Para seguir sin cortes, paga la próxima cuota con la tarjeta nueva en Ajustes → Suscripción y marca «Guardar la tarjeta…»: desde ese pago los cobros irán con ella. También puedes pagar con Bizum o desactivar el cobro automático.',
      ]
    : [
        'Hola,',
        `La tarjeta con la que cobramos la suscripción de ${m.tenantName} a TrasterOS, ${label}, caduca el ${date}.`,
        `Si tu banco te ha dado una nueva, guárdala antes para que los próximos cobros${next} no fallen: paga la próxima cuota con ella en Ajustes → Suscripción y marca «Guardar la tarjeta…».`,
        'Si ya lo has hecho, ignora este correo.',
      ];
  return {
    subject: m.expired
      ? `Tu tarjeta guardada (${label}) ha caducado`
      : `Tu tarjeta guardada (${label}) caduca el ${date}`,
    ...render(paragraphs, 'Ir a Suscripción', m.link),
  };
}
