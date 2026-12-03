import { fillDunningTemplate, platformEmailShell } from '@storageos/shared';

import { formatDateLong, formatEurGrouped as formatEur } from '../../common/format';

/**
 * Qué correo es:
 *  - `reminder_1` / `reminder_2`: los dos recordatorios del escalado.
 *  - `suspended`: la cuenta se acaba de suspender por impago.
 *  - `still_suspended`: recordatorio a mano a una cuenta suspendida por impago.
 *  - `manual`: «Enviar recordatorio» desde el panel.
 */
export type DunningMessageKind =
  | 'reminder_1'
  | 'reminder_2'
  | 'suspended'
  | 'still_suspended'
  | 'manual';

/** Cómo puede pagar de verdad (según lo que está activo en la plataforma). */
export interface DunningPaymentOptions {
  /** Puede pagar con tarjeta en el TPV de la plataforma. */
  cardEnabled: boolean;
  /** Además, con Bizum. */
  bizumEnabled: boolean;
  /** IBAN para pagar por transferencia (la cuenta de la plataforma). */
  transferIban: string | null;
  /** Concepto de la transferencia. */
  transferConcept: string;
  /** Dirección a la que escribir si no hay otra forma. */
  contactEmail: string | null;
}

export interface DunningMessageInput {
  kind: DunningMessageKind;
  tenantName: string;
  planName: string | null;
  /** Lo que debe (las cuotas vencidas, con el cupón si le toca). */
  amount: number;
  /** Cuotas vencidas. */
  periods: number;
  /** Meses de cada cuota (12 en la anual). */
  periodMonths: number;
  since: Date;
  daysOverdue: number;
  billingMode: string;
  /** El último adeudo SEPA lo devolvió el banco. */
  sepaBounced: boolean;
  /** Tiene el mandato SEPA firmado. */
  mandateSigned: boolean;
  /** Motivo (en bruto) del último cobro rechazado con la tarjeta guardada. */
  cardError: string | null;
  /** Día previsto de la suspensión (si el escalado está activado). */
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

/** Códigos de denegación de Redsys más habituales, en palabras. */
const REDSYS_CODES: Record<string, string> = {
  '0101': 'la tarjeta ha caducado',
  '0102': 'la tarjeta está bloqueada temporalmente',
  '0104': 'la operación no está permitida con esta tarjeta',
  '0106': 'se ha superado el número de intentos del PIN',
  '0116': 'no hay saldo suficiente',
  '0118': 'la tarjeta no está registrada',
  '0125': 'la tarjeta no está activa',
  '0129': 'el código de seguridad no es correcto',
  '0180': 'la tarjeta no admite este cobro',
  '0184': 'falló la autenticación del titular',
  '0191': 'la fecha de caducidad no es correcta',
  '0195': 'el banco pide autenticar el cobro',
  '0202': 'la tarjeta está bloqueada',
  '0909': 'el banco no ha respondido',
  '9912': 'el banco de la tarjeta no está disponible',
};

/** El motivo del rechazo de la tarjeta, sin códigos («Redsys 0190» → «el banco…»). */
export function readableCardError(raw: string | null): string | null {
  if (!raw) return null;
  const code = /\b(\d{4})\b/.exec(raw)?.[1];
  if (code && REDSYS_CODES[code]) return REDSYS_CODES[code];
  if (/caduc/i.test(raw)) return 'la tarjeta ha caducado';
  if (/saldo|fondos/i.test(raw)) return 'no hay saldo suficiente';
  return 'el banco ha rechazado el cobro';
}

function quotaWord(m: DunningMessageInput): string {
  const yearly = m.periodMonths === 12;
  if (m.periods > 1) return `${m.periods} cuotas${yearly ? ' anuales' : ''}`;
  return yearly ? 'la cuota anual' : 'una cuota';
}

/**
 * Cómo puede pagar, frase a frase (solo lo que de verdad puede hacer). Lo usa
 * también el aviso de renovación a quien paga a mano.
 */
export function howToPay(
  m: Pick<
    DunningMessageInput,
    'billingMode' | 'sepaBounced' | 'mandateSigned' | 'cardError' | 'payment'
  >,
): string[] {
  const p = m.payment;
  const bizum = p.bizumEnabled ? ' o con Bizum' : '';
  const transfer = p.transferIban
    ? `Por transferencia: IBAN ${p.transferIban}, con el concepto «${p.transferConcept}». Cuando la recibamos, la daremos por pagada.`
    : null;
  const contact = p.contactEmail
    ? `Si necesitas otra forma de pago, escríbenos a ${p.contactEmail}.`
    : null;
  const out: (string | null)[] = [];
  switch (m.billingMode) {
    case 'stripe':
      out.push(
        'No hemos podido cobrar la cuota con tu tarjeta. Entra en Ajustes → Suscripción → «Gestionar suscripción» y actualiza el método de pago.',
      );
      out.push(transfer);
      break;
    case 'sepa':
      if (m.sepaBounced) {
        out.push(
          'Tu banco ha devuelto el adeudo de la domiciliación. Revisa con tu banco la cuenta domiciliada; volveremos a presentar el adeudo en la próxima remesa.',
        );
      } else if (!m.mandateSigned) {
        out.push(
          'Tu cuota se paga por domiciliación bancaria, pero falta firmar la orden de domiciliación: fírmala en Ajustes → Suscripción.',
        );
      }
      out.push(transfer ?? contact);
      break;
    case 'redsys': {
      const why = readableCardError(m.cardError);
      out.push(
        why
          ? `No hemos podido cobrar la cuota con tu tarjeta guardada: ${why}.`
          : 'No hemos podido cobrar la cuota con tu tarjeta guardada.',
      );
      if (p.cardEnabled) {
        out.push(`Puedes pagar con otra tarjeta${bizum} en Ajustes → Suscripción.`);
      }
      out.push(transfer ?? (p.cardEnabled ? null : contact));
      break;
    }
    default:
      if (p.cardEnabled) out.push(`Puedes pagar con tarjeta${bizum} en Ajustes → Suscripción.`);
      out.push(transfer);
      if (!p.cardEnabled && !transfer)
        out.push(contact ?? 'Puedes ver cómo pagar en Ajustes → Suscripción.');
  }
  return out.filter((l): l is string => !!l);
}

function shell(lines: string[], button: string, link: string): string {
  return platformEmailShell(
    lines
      .map((l) => `<p style="margin:0 0 12px">${escapeHtml(l).replace(/\n/g, '<br>')}</p>`)
      .join('') +
      `<p style="margin:20px 0 4px"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:600">${escapeHtml(button)}</a></p>`,
  );
}

/** Texto propio de un paso (asunto y cuerpo con variables). */
export interface DunningCustomText {
  subject: string;
  body: string;
}

/** Correo con el texto propio del super admin (variables rellenadas, con la marca). */
function customDunningMessage(
  m: DunningMessageInput,
  custom: DunningCustomText,
): { subject: string; html: string; text: string } {
  const suspended = m.kind === 'suspended' || m.kind === 'still_suspended';
  const vars = {
    empresa: m.tenantName,
    importe: formatEur(m.amount),
    cuotas: quotaWord(m),
    fecha_suspension: !suspended && m.suspendOn ? formatDateLong(m.suspendOn) : '',
    como_pagar: howToPay(m).join('\n\n'),
    enlace: m.link,
  };
  const subject =
    fillDunningTemplate(custom.subject, vars).replace(/\s+/g, ' ').trim() ||
    dunningMessage(m).subject;
  const lines = fillDunningTemplate(custom.body, vars).split(/\n{2,}/);
  const button = suspended ? 'Pagar y reactivar' : 'Pagar ahora';
  return {
    subject,
    html: shell(lines, button, m.link),
    text: `${lines.join('\n\n')}\n\n${button}: ${m.link}`,
  };
}

/**
 * Correo de aviso de impago de la suscripción, con la marca de TrasterOS. Con
 * `custom` (texto propio del paso, guardado en la pantalla) se usa ese texto.
 */
export function dunningMessage(
  m: DunningMessageInput,
  custom?: DunningCustomText | null,
): {
  subject: string;
  html: string;
  text: string;
} {
  if (custom) return customDunningMessage(m, custom);
  const owed = formatEur(m.amount);
  const since = formatDateLong(m.since);
  const suspendDate = m.suspendOn ? formatDateLong(m.suspendOn) : null;
  const plan = m.planName ? ` (plan ${m.planName})` : '';
  const suspended = m.kind === 'suspended' || m.kind === 'still_suspended';

  let subject: string;
  const lines: string[] = ['Hola,'];
  switch (m.kind) {
    case 'reminder_2':
      subject = `Segundo aviso: ${owed} pendientes de tu suscripción a TrasterOS`;
      lines.push(
        `Te escribimos de nuevo porque la suscripción de ${m.tenantName} a TrasterOS${plan} sigue sin pagarse desde el ${since} (${m.daysOverdue} días).`,
      );
      break;
    case 'suspended':
      subject = 'Tu cuenta de TrasterOS ha sido suspendida por impago';
      lines.push(
        `La suscripción de ${m.tenantName} a TrasterOS lleva ${m.daysOverdue} días sin pagarse y hemos suspendido la cuenta: el panel queda en solo lectura, no se cobra a tus inquilinos, los correos a tus inquilinos quedan en espera y su área de clientes está cerrada. El acceso a los trasteros no se corta.`,
      );
      break;
    case 'still_suspended':
      subject = `Tu cuenta de TrasterOS sigue suspendida: ${owed} pendientes`;
      lines.push(
        `La cuenta de ${m.tenantName} sigue suspendida porque la suscripción está sin pagar desde el ${since}.`,
      );
      break;
    case 'manual':
      subject = `Recordatorio: pago pendiente de tu suscripción a TrasterOS (${owed})`;
      lines.push(
        `La suscripción de ${m.tenantName} a TrasterOS${plan} tiene un pago pendiente desde el ${since}.`,
      );
      break;
    default:
      subject = `Pago pendiente de tu suscripción a TrasterOS: ${owed}`;
      lines.push(
        `La suscripción de ${m.tenantName} a TrasterOS${plan} tiene un pago pendiente desde el ${since}.`,
      );
  }
  lines.push(`Importe pendiente: ${owed} (${quotaWord(m)}).`);
  lines.push(...howToPay(m));
  if (suspended) {
    lines.push('En cuanto se registre el pago, la cuenta vuelve a funcionar sola.');
  } else {
    if (suspendDate) {
      lines.push(
        m.kind === 'reminder_2'
          ? `Si no está pagada antes del ${suspendDate}, ese día se suspenderá la cuenta: el panel quedará en solo lectura y no se cobrará a tus inquilinos.`
          : `Si sigue sin pagarse, la cuenta se suspenderá el ${suspendDate}.`,
      );
    }
    lines.push('Si ya lo has pagado, ignora este correo.');
  }
  const button = suspended ? 'Pagar y reactivar' : 'Pagar ahora';
  return {
    subject,
    html: shell(lines, button, m.link),
    text: `${lines.join('\n\n')}\n\n${button}: ${m.link}`,
  };
}

/** Aviso de un adeudo devuelto cuando todavía no hay ninguna cuota vencida. */
export function sepaBounceMessage(m: {
  tenantName: string;
  amount: number;
  payment: DunningPaymentOptions;
  link: string;
}): { subject: string; html: string; text: string } {
  const lines = [
    'Hola,',
    `Tu banco ha devuelto el adeudo de ${formatEur(m.amount)} de la suscripción de ${m.tenantName} a TrasterOS.`,
    'Revisa con tu banco la cuenta domiciliada; volveremos a presentar el adeudo en la próxima remesa.',
    ...(m.payment.transferIban
      ? [
          `Si lo prefieres, puedes pagarla por transferencia: IBAN ${m.payment.transferIban}, con el concepto «${m.payment.transferConcept}».`,
        ]
      : []),
  ];
  return {
    subject: 'Tu banco ha devuelto el adeudo de tu suscripción a TrasterOS',
    html: shell(lines, 'Ver mi suscripción', m.link),
    text: `${lines.join('\n\n')}\n\nVer mi suscripción: ${m.link}`,
  };
}
