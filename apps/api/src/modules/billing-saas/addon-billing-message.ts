import { platformEmailShell } from '@storageos/shared';

import { formatDateLong, formatEurGrouped as formatEur } from '../../common/format';

import type { DunningPaymentOptions } from './platform-dunning-message';

/**
 * Correos de un extra que se cobra aparte de la cuota (mejora 6):
 *  - `contracted`: acaba de contratarlo (o le empieza a contar) y paga a mano:
 *    cuánto es y cómo pagarlo;
 *  - `reminder_1` / `reminder_2`: los recordatorios del escalado de impagos,
 *    antes de suspender el extra.
 */
export type AddonBillingMessageKind = 'contracted' | 'reminder_1' | 'reminder_2';

export interface AddonBillingLine {
  name: string;
  /** Meses que debe (1 al contratar). */
  months: number;
  amount: number;
}

export interface AddonBillingMessageInput {
  kind: AddonBillingMessageKind;
  tenantName: string;
  /** Importes con el IVA que se cobra. */
  addons: AddonBillingLine[];
  /** Desde cuándo lo debe (el primero, en los recordatorios). */
  since: Date | null;
  /** Día previsto de la suspensión del extra (null = sin escalado). */
  suspendOn: Date | null;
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

/** Cómo puede pagar un extra: tarjeta o Bizum en Suscripción, transferencia o escribirnos. */
export function howToPayAddon(p: DunningPaymentOptions): string[] {
  const out: string[] = [];
  if (p.cardEnabled) {
    out.push(
      `Puedes pagarlo con tarjeta${p.bizumEnabled ? ' o con Bizum' : ''} en Ajustes → Suscripción → «Extras de tu cuenta».`,
    );
  }
  if (p.transferIban) {
    out.push(
      `Por transferencia: IBAN ${p.transferIban}, con el concepto «${p.transferConcept}». Cuando la recibamos, la daremos por pagada.`,
    );
  }
  if (out.length === 0) {
    out.push(
      p.contactEmail
        ? `Escríbenos a ${p.contactEmail} y te diremos cómo pagarlo.`
        : 'Puedes ver cómo pagarlo en Ajustes → Suscripción.',
    );
  }
  return out;
}

function lineText(a: AddonBillingLine): string {
  return a.months > 1
    ? `${a.name}: ${formatEur(a.amount)} (${a.months} meses)`
    : `${a.name}: ${formatEur(a.amount)}`;
}

export function addonBillingMessage(m: AddonBillingMessageInput): {
  subject: string;
  html: string;
  text: string;
} {
  const total = m.addons.reduce((s, a) => s + a.amount, 0);
  const owed = formatEur(total);
  const names = m.addons.map((a) => a.name).join(', ');
  const several = m.addons.length > 1;
  const lines: string[] = ['Hola,'];
  let subject: string;
  switch (m.kind) {
    case 'contracted':
      subject = `Pago de ${names}: ${owed}`;
      lines.push(
        `${m.tenantName} ha contratado ${names} en TrasterOS. Ya está activo. Se cobra aparte de la cuota, mes a mes, y el primer mes es ahora.`,
      );
      break;
    case 'reminder_2':
      subject = `Segundo aviso: ${owed} pendientes de ${several ? 'tus extras' : names}`;
      lines.push(
        `Te escribimos de nuevo porque ${several ? 'estos extras siguen' : 'este extra sigue'} sin pagarse${m.since ? ` desde el ${formatDateLong(m.since)}` : ''}.`,
      );
      break;
    default:
      subject = `Pago pendiente de ${several ? 'tus extras' : names} en TrasterOS: ${owed}`;
      lines.push(
        `${several ? 'Estos extras de' : 'Un extra de'} ${m.tenantName} ${several ? 'tienen' : 'tiene'} un pago pendiente${m.since ? ` desde el ${formatDateLong(m.since)}` : ''}.`,
      );
  }
  lines.push(...m.addons.map(lineText));
  if (several) lines.push(`Total: ${owed}.`);
  lines.push(...howToPayAddon(m.payment));
  if (m.kind !== 'contracted') {
    if (m.suspendOn) {
      lines.push(
        `Si sigue sin pagarse, el ${formatDateLong(m.suspendOn)} se desactivará ${several ? 'su función' : 'el extra'} hasta que se pague. El resto de tu cuenta no cambia.`,
      );
    }
    lines.push('Si ya lo has pagado, ignora este correo.');
  } else {
    lines.push(
      'Si quieres darlo de baja, cancélalo en Ajustes → Suscripción: sigue activo hasta el final del mes pagado.',
    );
  }
  const button = 'Pagar ahora';
  const body =
    lines
      .map((l) => `<p style="margin:0 0 12px">${escapeHtml(l).replace(/\n/g, '<br>')}</p>`)
      .join('') +
    `<p style="margin:20px 0 4px"><a href="${escapeHtml(m.link)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:600">${button}</a></p>`;
  return {
    subject,
    html: platformEmailShell(body),
    text: `${lines.join('\n\n')}\n\n${button}: ${m.link}`,
  };
}
