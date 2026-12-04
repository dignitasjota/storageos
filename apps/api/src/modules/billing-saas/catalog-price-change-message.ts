import { platformEmailShell } from '@storageos/shared';

import { formatDateLong, formatEurGrouped as formatEur } from '../../common/format';

export interface PriceChangeNoticeInput {
  tenantName: string;
  kind: 'plan' | 'addon';
  /** Nombre del plan o del extra. */
  itemName: string;
  cycle: 'monthly' | 'yearly';
  /** Precio de hoy y el nuevo (por mes o por año según el ciclo; por unidad × cantidad en un extra). */
  oldPrice: number;
  newPrice: number;
  quantity: number;
  /** Los precios llevan el IVA incluido o van «+ IVA». */
  includeVat: boolean;
  effectiveDate: Date;
  /** Paga por Stripe (el cobro se ajusta solo). */
  viaStripe: boolean;
  link: string;
}

export interface PriceChangeCancelledInput {
  tenantName: string;
  kind: 'plan' | 'addon';
  /** Qué se anula, si no es un plan ni un extra (p. ej. los tramos de la domiciliación). */
  custom?: string;
  itemName: string;
  effectiveDate: Date;
  link: string;
}

function escapeHtml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function render(paragraphs: string[], cta: { label: string; link: string }) {
  const html = platformEmailShell(
    paragraphs.map((t) => `<p style="margin:0 0 12px">${escapeHtml(t)}</p>`).join('') +
      `<p style="margin:20px 0 4px"><a href="${escapeHtml(cta.link)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:600">${escapeHtml(cta.label)}</a></p>`,
  );
  const text = [...paragraphs, `${cta.label}: ${cta.link}`].join('\n\n');
  return { html, text };
}

/**
 * Aviso de un cambio de precio a quien ya tiene el plan o el extra: el precio
 * de hoy y el nuevo, desde cuándo, y su derecho a darse de baja antes sin
 * penalización si no está de acuerdo (cuando sube).
 */
export function priceChangeNoticeMessage(m: PriceChangeNoticeInput): {
  subject: string;
  html: string;
  text: string;
} {
  const per = m.cycle === 'yearly' ? 'al año' : 'al mes';
  const vat = m.includeVat ? 'IVA incluido' : 'más IVA';
  const what =
    m.kind === 'plan'
      ? `el plan ${m.itemName}`
      : `el extra «${m.itemName}»${m.quantity > 1 ? ` (${m.quantity} unidades)` : ''}`;
  const date = formatDateLong(m.effectiveDate);
  const up = m.newPrice > m.oldPrice;
  const paragraphs = [
    'Hola,',
    `Te escribimos para avisarte con tiempo de un cambio en el precio de ${what} de ${m.tenantName} en TrasterOS.`,
    `Desde el ${date}, pasará de ${formatEur(m.oldPrice)} a ${formatEur(m.newPrice)} ${per} (${vat}). Hasta entonces sigues pagando lo de siempre, y lo que ya has pagado no cambia.`,
    m.viaStripe
      ? 'Se aplicará solo en tu próximo cobro con tarjeta a partir de esa fecha: no tienes que hacer nada.'
      : 'Se aplicará en tu primera cuota a partir de esa fecha: no tienes que hacer nada.',
    ...(up
      ? [
          m.kind === 'plan'
            ? `Si no estás de acuerdo, puedes darte de baja antes del ${date} sin ninguna penalización, desde Ajustes → Suscripción, o escribirnos para buscar juntos otra opción.`
            : `Si no estás de acuerdo, puedes cancelar el extra antes del ${date} sin ninguna penalización, desde Ajustes → Suscripción.`,
        ]
      : []),
    'Si tienes cualquier duda, responde a este correo o escríbenos desde Soporte.',
  ];
  return {
    subject: up
      ? `Cambio de precio de ${m.kind === 'plan' ? `tu plan ${m.itemName}` : `«${m.itemName}»`} desde el ${date}`
      : `Bajamos el precio de ${m.kind === 'plan' ? `tu plan ${m.itemName}` : `«${m.itemName}»`} desde el ${date}`,
    ...render(paragraphs, { label: 'Ver mi suscripción', link: m.link }),
  };
}

/** Aviso de que un cambio de precio ya avisado no se aplicará. */
export function priceChangeCancelledMessage(m: PriceChangeCancelledInput): {
  subject: string;
  html: string;
  text: string;
} {
  const what =
    m.custom ?? (m.kind === 'plan' ? `el plan ${m.itemName}` : `el extra «${m.itemName}»`);
  const date = formatDateLong(m.effectiveDate);
  return {
    subject: `Anulado el cambio de precio del ${date}`,
    ...render(
      [
        'Hola,',
        `Te avisamos de que el cambio de precio de ${what} de ${m.tenantName} previsto para el ${date} queda anulado: sigues con el precio que tienes.`,
        'Disculpa las molestias.',
      ],
      { label: 'Ver mi suscripción', link: m.link },
    ),
  };
}
