import { platformEmailShell } from '@storageos/shared';

import { formatDateLong, formatEurGrouped as formatEur } from '../../common/format';

import { howToPay, type DunningPaymentOptions } from './platform-dunning-message';

export interface RenewalNoticeInput {
  tenantName: string;
  planName: string;
  /** Día en que vence el periodo pagado. */
  periodEnd: Date;
  /** Meses de la cuota (12 en la anual). */
  periodMonths: number;
  /** Lo que lleva la cuota (con IVA; el cupón en negativo). */
  lines: { label: string; amount: number }[];
  /** Total de la cuota. */
  total: number;
  /** Extras que se cobran aparte y vencen antes (con su fecha). */
  addons: { name: string; amount: number; date: Date }[];
  payment: DunningPaymentOptions;
  link: string;
}

function escapeHtml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Aviso de renovación a quien paga la suscripción a mano: unos días antes de
 * que venza el periodo pagado, lo que toca pagar (con el cupón y el IVA) y
 * cómo pagarlo (lo mismo que dicen los recordatorios de impago).
 */
export function renewalNoticeMessage(m: RenewalNoticeInput): {
  subject: string;
  html: string;
  text: string;
} {
  const total = formatEur(m.total);
  const date = formatDateLong(m.periodEnd);
  const yearly = m.periodMonths === 12;
  const addonsTotal = m.addons.reduce((s, a) => s + a.amount, 0);
  const lines: string[] = [
    'Hola,',
    `La suscripción de ${m.tenantName} a TrasterOS (plan ${m.planName}) está pagada hasta el ${date}. Para seguir sin cortes, la ${yearly ? 'cuota anual' : 'cuota del mes'} que toca es de ${total} (IVA incluido).`,
  ];
  const detail = m.lines.map((l) => `· ${l.label}: ${formatEur(l.amount)}`);
  const extras = m.addons.map(
    (a) => `· ${a.name} (vence el ${formatDateLong(a.date)}): ${formatEur(a.amount)}`,
  );
  const payLines = howToPay({
    billingMode: 'manual',
    sepaBounced: false,
    mandateSigned: false,
    cardError: null,
    payment: m.payment,
  });
  const closing = [
    'Cuando recibamos el pago, la suscripción se renueva sola y te enviaremos la factura.',
    'Si ya lo has pagado, ignora este correo.',
  ];

  const block = (items: string[]) =>
    items.length
      ? `<ul style="margin:0 0 12px;padding-left:18px">${items
          .map((i) => `<li>${escapeHtml(i.replace(/^· /, ''))}</li>`)
          .join('')}</ul>`
      : '';
  const p = (t: string) => `<p style="margin:0 0 12px">${escapeHtml(t)}</p>`;
  const html = platformEmailShell(
    lines.map(p).join('') +
      block(detail) +
      (extras.length
        ? p(
            `Además, ${extras.length === 1 ? 'este extra se cobra' : 'estos extras se cobran'} aparte (${formatEur(addonsTotal)}):`,
          ) + block(extras)
        : '') +
      payLines.map(p).join('') +
      closing.map(p).join('') +
      `<p style="margin:20px 0 4px"><a href="${escapeHtml(m.link)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:600">Pagar ahora</a></p>`,
  );
  const text = [
    ...lines,
    detail.join('\n'),
    ...(extras.length ? [`Además, aparte (${formatEur(addonsTotal)}):`, extras.join('\n')] : []),
    ...payLines,
    ...closing,
    `Pagar ahora: ${m.link}`,
  ].join('\n\n');
  return {
    subject: `Tu suscripción a TrasterOS vence el ${date}: ${total}`,
    html,
    text,
  };
}
