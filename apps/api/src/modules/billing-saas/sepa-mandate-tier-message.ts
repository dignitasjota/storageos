import { groupThousands, platformEmailShell } from '@storageos/shared';

import { formatDateLong, formatEurGrouped as formatEur } from '../../common/format';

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

const n = groupThousands;

export interface SepaTierNoticeInput {
  tenantName: string;
  /** `addon`: tiene el extra SEPA (Basic/Starter); `included`: va en el plan. */
  group: 'addon' | 'included';
  count: number;
  /** Último número del tramo en el que está (null si ya lo pasó). */
  upTo: number;
  /** Ya ha pasado del último tramo. */
  over: boolean;
  /** Lo que paga ahora por la domiciliación y lo que pagaría al cambiar (null si no hay más tramos). */
  currentPrice: number;
  nextPrice: number | null;
  includeVat: boolean;
  /** Con su volumen le sale mejor el Pro (grupo `addon`). */
  pro: { planName: string; monthly: number; currentMonthly: number } | null;
  link: string;
}

/**
 * Aviso al propietario al llegar al 90 % de un tramo (o al pasar del último):
 * cuántos clientes domiciliados tiene, qué cambia y desde cuántos, y, en Basic
 * y Starter, si con su volumen le sale mejor el Pro.
 */
export function sepaTierNoticeMessage(m: SepaTierNoticeInput): {
  subject: string;
  html: string;
  text: string;
} {
  const vat = m.includeVat ? 'IVA incluido' : 'más IVA';
  const paragraphs = ['Hola,'];
  if (m.over && m.group === 'addon') {
    paragraphs.push(
      `${m.tenantName} tiene ya ${n(m.count)} clientes domiciliados por SEPA, más de los ${n(m.upTo)} que cubre el extra «Domiciliación SEPA». No cortamos nada: sigues pagando ${formatEur(m.currentPrice)} al mes (${vat}) por la domiciliación.`,
      'Con este volumen te recomendamos el plan Pro, que lleva la domiciliación SEPA incluida (y muchas más funciones).',
    );
  } else if (m.over) {
    paragraphs.push(
      `${m.tenantName} tiene ya ${n(m.count)} clientes domiciliados por SEPA, más de los ${n(m.upTo)} del último tramo. Sigues con el precio de ese tramo; te escribiremos para darte un precio a medida.`,
    );
  } else {
    const change =
      m.nextPrice != null
        ? m.group === 'addon'
          ? `a partir del cliente domiciliado número ${n(m.upTo + 1)}, la domiciliación pasará de ${formatEur(m.currentPrice)} a ${formatEur(m.nextPrice)} al mes (${vat}).`
          : `a partir del cliente domiciliado número ${n(m.upTo + 1)}, se añadirán ${formatEur(m.nextPrice)} al mes (${vat}) por la domiciliación.`
        : m.group === 'addon'
          ? `es el último tramo del extra: a partir de ${n(m.upTo + 1)} te recomendaremos el plan Pro, con la domiciliación incluida.`
          : `es el último tramo: a partir de ${n(m.upTo + 1)} el precio de la domiciliación será a medida.`;
    paragraphs.push(
      `${m.tenantName} tiene ${n(m.count)} clientes domiciliados por SEPA y se acerca al final de su tramo (hasta ${n(m.upTo)}): ${change}`,
    );
  }
  if (m.pro) {
    paragraphs.push(
      `Con tu volumen te sale mejor el plan ${m.pro.planName}: ${formatEur(m.pro.monthly)} al mes con la domiciliación incluida, frente a los ${formatEur(m.pro.currentMonthly)} de tu plan y la domiciliación.`,
    );
  }
  paragraphs.push(
    'Recuerda que no cobramos nada por remesa ni por recibo: solo cuenta cuántos clientes tienes domiciliados (mandatos activos), y se cuenta antes de cada cuota.',
    'Si tienes cualquier duda, responde a este correo o escríbenos desde Soporte.',
  );
  const subject = m.over
    ? m.group === 'addon'
      ? `Más de ${n(m.upTo)} clientes domiciliados: te recomendamos el plan Pro`
      : `Más de ${n(m.upTo)} clientes domiciliados: precio a medida`
    : `Te acercas a ${n(m.upTo)} clientes domiciliados por SEPA`;
  return { subject, ...render(paragraphs, { label: 'Ver mi suscripción', link: m.link }) };
}

/** Aviso a las cuentas que ya tenían SEPA de que empezarán a aplicarse los tramos. */
export function sepaTiersStartMessage(m: {
  tenantName: string;
  effectiveDate: Date;
  count: number;
  /** Lo que pagaría por la domiciliación con sus clientes de hoy (suplemento). */
  supplement: number;
  note: string;
  includeVat: boolean;
  link: string;
}): { subject: string; html: string; text: string } {
  const date = formatDateLong(m.effectiveDate);
  const paragraphs = [
    'Hola,',
    `Te escribimos para avisarte con tiempo: desde el ${date}, la domiciliación SEPA de ${m.tenantName} en TrasterOS se cobrará por tramos de clientes domiciliados (mandatos SEPA activos). Nunca cobramos nada por remesa ni por recibo.`,
    m.note.replace(/^\* /, ''),
    m.supplement > 0
      ? `Con los ${n(m.count)} clientes que tienes hoy domiciliados, se añadirían ${formatEur(m.supplement)} al mes (${m.includeVat ? 'IVA incluido' : 'más IVA'}).`
      : `Con los ${n(m.count)} clientes que tienes hoy domiciliados no cambia nada: sigues en el primer tramo.`,
    'Si no estás de acuerdo, puedes darte de baja antes de esa fecha sin ninguna penalización, desde Ajustes → Suscripción, o escribirnos para buscar juntos otra opción.',
  ];
  return {
    subject: `Domiciliación SEPA por tramos desde el ${date}`,
    ...render(paragraphs, { label: 'Ver mi suscripción', link: m.link }),
  };
}
