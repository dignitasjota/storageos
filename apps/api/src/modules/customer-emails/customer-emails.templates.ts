import {
  fillRentIncreaseNotice,
  RENT_INCREASE_NOTICE_DEFAULTS,
  type RentIncreaseNoticeTemplate,
} from '@storageos/shared';

import { formatEur } from '../../common/format';
import { brandButton, tenantEmailShell } from '../../common/tenant-email-layout';

import type { InvoicePaymentHint } from '../../common/invoice-payment-hint';

export type { InvoicePaymentHint } from '../../common/invoice-payment-hint';

/** Datos comunes a todos los correos al inquilino. */
export interface CustomerEmailBase {
  tenantName: string;
  /** Nombre del inquilino (puede venir vacío). */
  customerName: string;
  /** Login del área de clientes del tenant. */
  portalUrl: string;
  /** Idioma del inquilino (`customers.locale`): `es` por defecto o `en`. */
  locale?: string | null;
  /** Marca del tenant (Ajustes → Marca del portal). */
  logoUrl?: string | null;
  brandColor?: string | null;
}

export type CustomerEmailData =
  | {
      kind: 'invoice_issued';
      invoiceNumber: string;
      total: number;
      dueDate: Date | null;
      payment: InvoicePaymentHint;
      /** Descarga del PDF sin iniciar sesión. */
      pdfUrl?: string | null;
    }
  | {
      kind: 'payment_received';
      invoiceNumber: string;
      amount: number;
      paidAt: Date;
      /** Justificante de fianza (FZ-…) cobrado aparte: no es una factura. */
      depositReceipt?: boolean;
      /** Descarga del PDF (ya con el sello de pagada). */
      pdfUrl?: string | null;
    }
  | { kind: 'payment_failed'; invoiceNumber: string; amount: number; reason: string | null }
  | {
      /** Copia que el equipo envía a mano desde la factura. */
      kind: 'invoice_copy';
      invoiceNumber: string;
      total: number;
      dueDate: Date | null;
      paidAt: Date | null;
      /** Cómo pagarla (solo si está pendiente). */
      payment: InvoicePaymentHint | null;
      pdfUrl: string | null;
      /** Fianza pendiente que se paga con ella, en el mismo pago. */
      deposit?: { number: string; amount: number } | null;
    }
  | {
      /**
       * Saldo de una factura del sistema anterior que el equipo envía a mano: no
       * es una factura nuestra, es un recibo de lo que queda por pagar.
       */
      kind: 'legacy_balance_copy';
      /** Número de la factura original (null en un total sin número). */
      legacyNumber: string | null;
      /** Programa de origen («SpaceManager»…). */
      source: string | null;
      legacyIssueDate: Date | null;
      /** Lo que queda por pagar (0 si ya está pagado). */
      pending: number;
      dueDate: Date | null;
      paidAt: Date | null;
      payment: InvoicePaymentHint | null;
      pdfUrl: string | null;
    }
  | {
      kind: 'contract_signed';
      contractNumber: string;
      unitCode: string;
      facilityName: string;
      priceMonthly: number;
      startDate: Date;
      /** Reserva antes de la apertura (null si no lo es o ya empezó). */
      preOpening?: { openingDate: Date | null } | null;
      /** Cómo llegar al local (indicaciones del negocio). */
      directions?: string | null;
    }
  | {
      kind: 'contract_ending_soon';
      contractNumber: string;
      unitCode: string;
      facilityName: string;
      endDate: Date;
    }
  | {
      kind: 'contract_renewed';
      contractNumber: string;
      unitCode: string;
      facilityName: string;
      endDate: Date;
      /** Cuota del nuevo periodo, si cambia. */
      newPrice?: { monthlyWithVat: number; from: Date } | null;
    }
  | {
      /** Aviso antes de que un contrato con renovación automática se prorrogue solo. */
      kind: 'contract_auto_renewal_notice';
      contractNumber: string;
      unitCode: string;
      facilityName: string;
      endDate: Date;
      newEndDate: Date;
      months: number;
      /** Último día para pedir la baja con el preaviso del contrato. */
      lastDayToCancel: Date;
    }
  | {
      kind: 'contract_price_change';
      contractNumber: string;
      unitCode: string;
      facilityName: string;
      monthlyWithVat: number;
      effectiveDate: Date;
      canLeaveWithoutNotice?: boolean;
    }
  | {
      /** Preaviso de una tanda de Subidas de precio (condición 4 del contrato). */
      kind: 'rent_increase_notice';
      contractNumber: string;
      unitCode: string;
      facilityName: string;
      oldMonthlyWithVat: number;
      newMonthlyWithVat: number;
      effectiveDate: Date;
      /** Paga por adelantado: la cuota nueva vale desde su siguiente periodo. */
      prepaid: boolean;
      /** Texto propio del negocio (null = el de serie). */
      template?: RentIncreaseNoticeTemplate | null;
    }
  | {
      kind: 'rent_increase_cancelled';
      contractNumber: string;
      unitCode: string;
      facilityName: string;
      monthlyWithVat: number;
      effectiveDate: Date;
    }
  | {
      kind: 'deposit_settled';
      contractNumber: string;
      unitCode: string;
      deposit: number;
      returned: number;
      retained: number;
      applied: number;
      reason: string | null;
      service?: { number: string; amount: number; description: string } | null;
    }
  | {
      kind: 'sepa_prenotification';
      invoiceNumber: string;
      /** El total de los cargos de ese día. */
      amount: number;
      collectionDate: Date;
      ibanLast4: string;
      mandateReference: string;
      creditorName: string;
      creditorId: string;
      /** Varias facturas del inquilino en la remesa: un cargo por factura. */
      invoices?: { number: string; amount: number }[];
    }
  | {
      kind: 'move_out_confirmed';
      contractNumber: string;
      unitCode: string;
      facilityName: string;
      endDate: Date;
    }
  | {
      /** Firmado por enlace: el contrato entra en vigor con este pago. */
      kind: 'first_payment_pending';
      contractNumber: string;
      unitCode: string;
      facilityName: string;
      startDate: Date;
      preOpening?: { openingDate: Date | null } | null;
      /** Lo que se paga ahora, con IVA (la fianza aparte, sin IVA). */
      lines: { description: string; amount: number }[];
      deposit: number;
      total: number;
      deadline: Date;
      /** Enlace de la firma, que enseña «Completar el pago». */
      payUrl: string;
      /** Descarga del detalle del pago en PDF (sin número). */
      pdfUrl?: string | null;
      /** Reenviado desde el panel. */
      resent?: boolean;
    }
  | {
      kind: 'reservation_held' | 'reservation_expiring';
      unitCode: string;
      facilityName: string;
      validUntil: Date;
      /** Señal pendiente de pagar (0 si no hay o ya está pagada). */
      signalDue: number;
    }
  | {
      /** Reserva online cancelada por no pagarse a tiempo. */
      kind: 'booking_expired';
      unitCode: string;
      facilityName: string;
      /** Había firmado (solo faltaba pagar). */
      signed: boolean;
      /** Tenía factura y se ha anulado. */
      invoiceCancelled: boolean;
      /** Reserva online del negocio, con el local y el tamaño ya elegidos. */
      bookingUrl: string;
    }
  | {
      kind: 'unit_request_resolved';
      request: 'change' | 'additional';
      outcome: 'moved' | 'handled' | 'rejected' | 'proposed';
      note: string | null;
    }
  | {
      kind: 'incident_update';
      title: string;
      outcome: 'in_progress' | 'reply' | 'resolved' | 'dismissed';
      resolution: string | null;
      expectedDate?: string | null;
    }
  | {
      /** Traslado de trastero: el número de usuario de la puerta ha cambiado (el PIN no). */
      kind: 'keypad_number_changed';
      unitCode: string;
      /** Su número en cada local con gateway; `changed` marca los que cambian. */
      numbers: { facilityName: string; number: number; changed: boolean }[];
    }
  | { kind: 'staff_message'; tenantName: string; body: string; viaEmail?: boolean };

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

type Locale = 'es' | 'en';

const eur = (n: number, l: Locale): string => formatEur(n, l);

const day = (d: Date, l: Locale): string =>
  new Intl.DateTimeFormat(l === 'en' ? 'en-GB' : 'es-ES', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Europe/Madrid',
  }).format(d);

export function escapeHtml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface Content {
  subject: string;
  /** Párrafos en texto plano (se escapan al pasar a HTML). */
  paragraphs: string[];
  cta: string;
  /** A dónde lleva el botón (por defecto, el área de clientes). */
  ctaUrl?: string;
  /** Enlace secundario bajo el botón (p. ej. la factura en PDF). */
  link?: { label: string; url: string } | null;
}

/** «Descargar la factura en PDF», si hay enlace. */
function pdfLink(url: string | null | undefined, l: Locale): { label: string; url: string } | null {
  if (!url) return null;
  return { label: l === 'en' ? 'Download the invoice (PDF)' : 'Descargar la factura en PDF', url };
}

/** «ES9121000418450200051332» → «ES91 2100 0418 4502 0005 1332». */
export function formatIban(iban: string): string {
  return iban
    .replace(/\s+/g, '')
    .replace(/(.{4})/g, '$1 ')
    .trim();
}

const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

function paymentParagraphs(p: InvoicePaymentHint, invoiceNumber: string, l: Locale): string[] {
  const en = l === 'en';
  switch (p.via) {
    case 'auto_card': {
      const brand = p.brand ? capitalize(p.brand) : en ? 'card' : 'tarjeta';
      const ending = p.last4 ? (en ? ` ending in ${p.last4}` : ` terminada en ${p.last4}`) : '';
      return [
        en
          ? `We will charge it automatically to your ${brand}${ending}. You don't need to do anything.`
          : `Te la cobraremos automáticamente en tu ${brand}${ending}. No tienes que hacer nada.`,
      ];
    }
    case 'auto_debit': {
      const ending = p.last4 ? (en ? ` ending in ${p.last4}` : ` terminada en ${p.last4}`) : '';
      return [
        en
          ? `It will be collected by direct debit from your account${ending} in the coming days. You don't need to do anything.`
          : `Se cargará por domiciliación en tu cuenta${ending} en los próximos días. No tienes que hacer nada.`,
      ];
    }
    case 'sepa_remittance':
      return [
        en
          ? `It will be collected by direct debit from your account ending in ${p.last4}. We will let you know the date before the charge. You don't need to do anything.`
          : `Se cobrará por domiciliación en tu cuenta terminada en ${p.last4}. Antes del cargo te avisaremos de la fecha. No tienes que hacer nada.`,
      ];
    case 'manual':
      return p.transferIban
        ? [
            en
              ? 'You can pay it by card from your customer area or by bank transfer:'
              : 'Puedes pagarla con tarjeta desde tu área de clientes o por transferencia bancaria:',
            `IBAN: ${formatIban(p.transferIban)} · ${en ? 'Reference' : 'Concepto'}: ${invoiceNumber}`,
          ]
        : [
            en
              ? 'You can view and pay it from your customer area.'
              : 'Puedes verla y pagarla desde tu área de clientes.',
          ];
  }
}

function content(data: CustomerEmailData, l: Locale, base?: CustomerEmailBase): Content {
  const en = l === 'en';
  switch (data.kind) {
    case 'invoice_issued':
      return {
        subject: en ? `New invoice ${data.invoiceNumber}` : `Nueva factura ${data.invoiceNumber}`,
        paragraphs: [
          en
            ? `We have issued invoice ${data.invoiceNumber} for ${eur(data.total, l)}.`
            : `Te hemos emitido la factura ${data.invoiceNumber} por ${eur(data.total, l)}.`,
          data.dueDate
            ? en
              ? `Due date: ${day(data.dueDate, l)}.`
              : `Vencimiento: ${day(data.dueDate, l)}.`
            : '',
          ...paymentParagraphs(data.payment, data.invoiceNumber, l),
        ],
        link: pdfLink(data.pdfUrl, l),
        cta:
          data.payment.via === 'manual'
            ? en
              ? 'Pay now'
              : 'Pagar ahora'
            : en
              ? 'View my invoices'
              : 'Ver mis facturas',
      };
    case 'payment_received':
      if (data.depositReceipt) {
        return {
          subject: en
            ? `Deposit received — receipt ${data.invoiceNumber}`
            : `Fianza recibida — justificante ${data.invoiceNumber}`,
          paragraphs: en
            ? [
                `We have received your deposit of ${eur(data.amount, l)} (${day(data.paidAt, l)}). Receipt: ${data.invoiceNumber}.`,
                'The deposit is returned at the end of the contract, minus any damage or amounts owed. You have the receipt in your customer area.',
              ]
            : [
                `Hemos recibido tu fianza de ${eur(data.amount, l)} (${day(data.paidAt, l)}). Justificante: ${data.invoiceNumber}.`,
                'La fianza se devuelve al terminar el contrato, descontando los daños o las cantidades pendientes. Tienes el justificante en tu área de clientes.',
              ],
          cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
        };
      }
      return {
        subject: en
          ? `Payment received — invoice ${data.invoiceNumber}`
          : `Pago recibido — factura ${data.invoiceNumber}`,
        paragraphs: en
          ? [
              `We have received the payment of ${eur(data.amount, l)} for invoice ${data.invoiceNumber} (${day(data.paidAt, l)}). Thank you!`,
              'This email serves as your receipt. The invoice is in your customer area.',
            ]
          : [
              `Hemos recibido el pago de ${eur(data.amount, l)} de la factura ${data.invoiceNumber} (${day(data.paidAt, l)}). ¡Gracias!`,
              'Este correo te sirve de justificante. Tienes la factura en tu área de clientes.',
            ],
        link: pdfLink(data.pdfUrl, l),
        cta: en ? 'View my invoices' : 'Ver mis facturas',
      };
    case 'invoice_copy':
      return {
        subject: en ? `Invoice ${data.invoiceNumber}` : `Factura ${data.invoiceNumber}`,
        paragraphs: [
          en
            ? `Here is invoice ${data.invoiceNumber} for ${eur(data.total, l)}.`
            : `Te enviamos la factura ${data.invoiceNumber} por ${eur(data.total, l)}.`,
          data.paidAt
            ? en
              ? `It is paid (${day(data.paidAt, l)}). Thank you!`
              : `Está pagada (${day(data.paidAt, l)}). ¡Gracias!`
            : data.dueDate
              ? en
                ? `Due date: ${day(data.dueDate, l)}.`
                : `Vencimiento: ${day(data.dueDate, l)}.`
              : '',
          data.deposit && !data.paidAt
            ? en
              ? `Together with the deposit (${data.deposit.number}) of ${eur(data.deposit.amount, l)}: you pay ${eur(data.total + data.deposit.amount, l)} in total, in a single payment.`
              : `Junto con la fianza (${data.deposit.number}) de ${eur(data.deposit.amount, l)}: pagas ${eur(data.total + data.deposit.amount, l)} en total, en un solo pago.`
            : '',
          ...(data.payment && !data.paidAt
            ? paymentParagraphs(data.payment, data.invoiceNumber, l)
            : []),
        ].filter(Boolean),
        link: pdfLink(data.pdfUrl, l),
        cta: en ? 'View my invoices' : 'Ver mis facturas',
      };
    case 'legacy_balance_copy': {
      const ref = data.legacyNumber
        ? en
          ? `invoice ${data.legacyNumber}`
          : `la factura ${data.legacyNumber}`
        : en
          ? 'your previous invoices'
          : 'tus facturas anteriores';
      const from = data.source
        ? en
          ? ` (from ${data.source}, the software we used before)`
          : ` (de ${data.source}, el programa que usábamos antes)`
        : en
          ? ' (from the software we used before)'
          : ' (del programa que usábamos antes)';
      const issued = data.legacyIssueDate
        ? en
          ? ` dated ${day(data.legacyIssueDate, l)}`
          : ` del ${day(data.legacyIssueDate, l)}`
        : '';
      return {
        subject: data.legacyNumber
          ? en
            ? `Outstanding payment — invoice ${data.legacyNumber} from our previous system`
            : `Recibo pendiente — factura ${data.legacyNumber} del sistema anterior`
          : en
            ? 'Outstanding payment from our previous system'
            : 'Recibo pendiente del sistema anterior',
        paragraphs: [
          data.paidAt
            ? en
              ? `The amount outstanding on ${ref}${issued}${from} is paid (${day(data.paidAt, l)}). Thank you!`
              : `Lo que quedaba por pagar de ${ref}${issued}${from} está pagado (${day(data.paidAt, l)}). ¡Gracias!`
            : en
              ? `${eur(data.pending, l)} (VAT included) is still outstanding on ${ref}${issued}${from}.`
              : `De ${ref}${issued}${from} quedan por pagar ${eur(data.pending, l)} (IVA incluido).`,
          !data.paidAt && data.dueDate
            ? en
              ? `It was due on ${day(data.dueDate, l)}.`
              : `Vencía el ${day(data.dueDate, l)}.`
            : '',
          en
            ? 'This is not a new invoice: the valid invoice is the original one. The attached document is just a receipt of what is still outstanding.'
            : 'No es una factura nueva: la factura que vale es la original. El documento adjunto solo es un recibo de lo que queda por pagar.',
          ...(data.payment && !data.paidAt
            ? paymentParagraphs(data.payment, data.legacyNumber ?? '', l)
            : []),
        ].filter(Boolean),
        link: pdfLink(data.pdfUrl, l),
        cta: data.paidAt
          ? en
            ? 'View my invoices'
            : 'Ver mis facturas'
          : en
            ? 'Pay now'
            : 'Pagar ahora',
      };
    }
    case 'payment_failed':
      return {
        subject: en
          ? `We could not collect invoice ${data.invoiceNumber}`
          : `No hemos podido cobrar la factura ${data.invoiceNumber}`,
        paragraphs: en
          ? [
              `We could not collect ${eur(data.amount, l)} for invoice ${data.invoiceNumber}${data.reason ? ` (${data.reason})` : ''}.`,
              'Please check your payment method or pay the invoice from your customer area to avoid late fees or access being suspended.',
            ]
          : [
              `No hemos podido cobrar ${eur(data.amount, l)} de la factura ${data.invoiceNumber}${data.reason ? ` (${data.reason})` : ''}.`,
              'Revisa tu método de pago o paga la factura desde tu área de clientes para evitar recargos o cortes de acceso.',
            ],
        cta: en ? 'Pay now' : 'Pagar ahora',
      };
    case 'contract_signed':
      return {
        subject: en
          ? `Your contract ${data.contractNumber} is signed`
          : `Tu contrato ${data.contractNumber} está firmado`,
        paragraphs: en
          ? [
              `Your contract ${data.contractNumber} for storage unit ${data.unitCode} at ${data.facilityName} has been signed.`,
              data.preOpening
                ? `Your rental starts the day the facility opens${data.preOpening.openingDate ? ` (expected on ${day(data.preOpening.openingDate, l)})` : ' (date to be confirmed; we will let you know)'}. Monthly fee: ${eur(data.priceMonthly, l)}.`
                : `Start date: ${day(data.startDate, l)}. Monthly fee: ${eur(data.priceMonthly, l)}.`,
              ...(data.directions ? [`How to get there: ${data.directions}`] : []),
              'You can download a copy of the signed contract from your customer area.',
            ]
          : [
              `Tu contrato ${data.contractNumber} del trastero ${data.unitCode} en ${data.facilityName} ha quedado firmado.`,
              data.preOpening
                ? `Tu alquiler empieza el día de apertura del local${data.preOpening.openingDate ? ` (prevista para el ${day(data.preOpening.openingDate, l)})` : ' (fecha por confirmar; te avisaremos)'}. Cuota mensual: ${eur(data.priceMonthly, l)}.`
                : `Fecha de inicio: ${day(data.startDate, l)}. Cuota mensual: ${eur(data.priceMonthly, l)}.`,
              ...(data.directions ? [`Cómo llegar: ${data.directions}`] : []),
              'Puedes descargar una copia del contrato firmado en tu área de clientes.',
            ],
        cta: en ? 'View my contract' : 'Ver mi contrato',
      };
    case 'first_payment_pending': {
      const at = new Intl.DateTimeFormat(l === 'en' ? 'en-GB' : 'es-ES', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Europe/Madrid',
      }).format(data.deadline);
      const start = data.preOpening
        ? en
          ? `Your rental starts the day the facility opens${data.preOpening.openingDate ? ` (expected on ${day(data.preOpening.openingDate, l)})` : ' (date to be confirmed; we will let you know)'}.`
          : `Tu alquiler empieza el día de apertura del local${data.preOpening.openingDate ? ` (prevista para el ${day(data.preOpening.openingDate, l)})` : ' (fecha por confirmar; te avisaremos)'}.`
        : en
          ? `Start date: ${day(data.startDate, l)}.`
          : `Fecha de inicio: ${day(data.startDate, l)}.`;
      const items = [
        ...data.lines.map((x) => `• ${x.description}: ${eur(x.amount, l)}`),
        ...(data.deposit > 0
          ? [en ? `• Deposit: ${eur(data.deposit, l)}` : `• Fianza: ${eur(data.deposit, l)}`]
          : []),
      ];
      return {
        subject: data.resent
          ? en
            ? `Reminder: first payment pending for contract ${data.contractNumber}`
            : `Recordatorio: falta el primer pago de tu contrato ${data.contractNumber}`
          : en
            ? `Your contract ${data.contractNumber} is signed: complete your first payment`
            : `Tu contrato ${data.contractNumber} está firmado: falta el primer pago`,
        paragraphs: en
          ? [
              `Your contract ${data.contractNumber} for storage unit ${data.unitCode} at ${data.facilityName} has been signed. ${start}`,
              `To activate it and get your access, pay ${eur(data.total, l)} before ${day(data.deadline, l)} at ${at}. Otherwise the contract is void and the unit is released.`,
              'What you pay now:',
              ...items,
              `Total: ${eur(data.total, l)} (VAT included).`,
              'The invoice is issued when you pay and you will receive it with the receipt. You can download the signed contract from your customer area.',
            ]
          : [
              `Tu contrato ${data.contractNumber} del trastero ${data.unitCode} en ${data.facilityName} ha quedado firmado. ${start}`,
              `Para que entre en vigor y tengas tu acceso, paga ${eur(data.total, l)} antes del ${day(data.deadline, l)} a las ${at}. Si no, el contrato queda sin efecto y el trastero se libera.`,
              'Lo que pagas ahora:',
              ...items,
              `Total: ${eur(data.total, l)} (IVA incluido).`,
              'La factura se emite cuando pagas y te llega con el justificante. Tienes el contrato firmado en tu área de clientes.',
            ],
        link: data.pdfUrl
          ? {
              label: en
                ? 'Download the payment details (PDF)'
                : 'Descargar el detalle del pago en PDF',
              url: data.pdfUrl,
            }
          : null,
        cta: en ? 'Pay now' : 'Pagar ahora',
        ctaUrl: data.payUrl,
      };
    }
    case 'contract_ending_soon':
      return {
        subject: en
          ? `Your contract ${data.contractNumber} ends on ${day(data.endDate, l)}`
          : `Tu contrato ${data.contractNumber} termina el ${day(data.endDate, l)}`,
        paragraphs: en
          ? [
              `This is a reminder that your contract for storage unit ${data.unitCode} at ${data.facilityName} ends on ${day(data.endDate, l)}.`,
              'If you want to stay, get in touch to renew it. Otherwise, please leave the unit empty before that date.',
            ]
          : [
              `Te recordamos que tu contrato del trastero ${data.unitCode} en ${data.facilityName} termina el ${day(data.endDate, l)}.`,
              'Si quieres seguir, contacta con nosotros para renovarlo. Si no, recuerda dejar el trastero vacío antes de esa fecha.',
            ],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    case 'contract_renewed':
      return {
        subject: en
          ? `Your contract ${data.contractNumber} has been renewed`
          : `Tu contrato ${data.contractNumber} se ha renovado`,
        paragraphs: en
          ? [
              `Your contract for storage unit ${data.unitCode} at ${data.facilityName} has been renewed until ${day(data.endDate, l)}.`,
              data.newPrice
                ? `From ${day(data.newPrice.from, l)}, the monthly fee will be ${eur(data.newPrice.monthlyWithVat, l)} (VAT included).`
                : 'Nothing else changes: you can keep using your unit as usual.',
              data.newPrice ? 'If you have any questions, get in touch with us.' : '',
            ]
          : [
              `Tu contrato del trastero ${data.unitCode} en ${data.facilityName} se ha renovado hasta el ${day(data.endDate, l)}.`,
              data.newPrice
                ? `Desde el ${day(data.newPrice.from, l)}, la cuota mensual será de ${eur(data.newPrice.monthlyWithVat, l)} (IVA incluido).`
                : 'No tienes que hacer nada: sigues usando tu trastero como hasta ahora.',
              data.newPrice ? 'Si tienes cualquier duda, contacta con nosotros.' : '',
            ],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    case 'contract_auto_renewal_notice':
      return {
        subject: en
          ? `Your contract ${data.contractNumber} renews on ${day(data.endDate, l)}`
          : `Tu contrato ${data.contractNumber} se prorroga el ${day(data.endDate, l)}`,
        paragraphs: en
          ? [
              `Your contract for storage unit ${data.unitCode} at ${data.facilityName} ends on ${day(data.endDate, l)} and renews automatically for ${data.months} more months, until ${day(data.newEndDate, l)}. You do not need to do anything to keep your unit.`,
              `If you do not want to continue, let us know before ${day(data.lastDayToCancel, l)}, from your customer area or by replying to this email.`,
            ]
          : [
              `Tu contrato del trastero ${data.unitCode} en ${data.facilityName} vence el ${day(data.endDate, l)} y se prorroga solo ${data.months} ${data.months === 1 ? 'mes' : 'meses'} más, hasta el ${day(data.newEndDate, l)}. No tienes que hacer nada para seguir.`,
              `Si no quieres seguir, avísanos antes del ${day(data.lastDayToCancel, l)}, desde tu área de clientes o contestando a este correo.`,
            ],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    case 'contract_price_change':
      return {
        subject: en
          ? `New monthly fee for contract ${data.contractNumber}`
          : `Nueva cuota de tu contrato ${data.contractNumber}`,
        paragraphs: en
          ? [
              `From ${day(data.effectiveDate, l)}, the monthly fee for storage unit ${data.unitCode} at ${data.facilityName} will be ${eur(data.monthlyWithVat, l)} (VAT included).`,
              data.canLeaveWithoutNotice
                ? 'If you do not agree, you can cancel your contract before that date without notice or penalty, from your customer area or by replying to this email.'
                : '',
              'If you have any questions, get in touch with us.',
            ]
          : [
              `Desde el ${day(data.effectiveDate, l)}, la cuota mensual del trastero ${data.unitCode} en ${data.facilityName} será de ${eur(data.monthlyWithVat, l)} (IVA incluido).`,
              data.canLeaveWithoutNotice
                ? 'Si no estás de acuerdo, puedes darte de baja antes de esa fecha sin preaviso ni penalización, desde tu área de clientes o contestando a este correo.'
                : '',
              'Si tienes cualquier duda, contacta con nosotros.',
            ],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    case 'rent_increase_notice': {
      const text = data.template?.[l] ?? RENT_INCREASE_NOTICE_DEFAULTS[l];
      const values: Record<string, string> = {
        nombre: base?.customerName ?? '',
        negocio: base?.tenantName ?? '',
        trastero: data.unitCode,
        local: data.facilityName,
        contrato: data.contractNumber,
        cuota_actual: eur(data.oldMonthlyWithVat, l),
        cuota_nueva: eur(data.newMonthlyWithVat, l),
        fecha: day(data.effectiveDate, l),
      };
      return {
        subject: fillRentIncreaseNotice(text.subject, values),
        paragraphs: [
          ...fillRentIncreaseNotice(text.body, values)
            .split(/\n\s*\n/)
            .map((p) => p.trim()),
          data.prepaid
            ? en
              ? 'As you pay in advance, the new fee applies from your next period, which starts on that date.'
              : 'Como pagas por adelantado, la cuota nueva se aplica desde tu siguiente periodo, que empieza ese día.'
            : '',
          // Condición 4 del contrato: siempre, aunque el texto sea propio.
          en
            ? 'If you do not agree, you can cancel your contract before that date without notice or penalty, from your customer area or by replying to this email.'
            : 'Si no estás de acuerdo, puedes darte de baja antes de esa fecha sin preaviso ni penalización, desde tu área de clientes o contestando a este correo.',
        ],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    }
    case 'rent_increase_cancelled':
      return {
        subject: en
          ? `The fee review for your storage unit ${data.unitCode} is cancelled`
          : `Anulada la revisión de la cuota de tu trastero ${data.unitCode}`,
        paragraphs: en
          ? [
              `The new monthly fee we announced for ${day(data.effectiveDate, l)} for storage unit ${data.unitCode} at ${data.facilityName} will not apply.`,
              `Your fee stays at ${eur(data.monthlyWithVat, l)} a month (VAT included).`,
            ]
          : [
              `La nueva cuota que te anunciamos para el ${day(data.effectiveDate, l)} del trastero ${data.unitCode} en ${data.facilityName} queda anulada.`,
              `Tu cuota sigue siendo de ${eur(data.monthlyWithVat, l)} al mes (IVA incluido).`,
            ],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    case 'deposit_settled':
      return {
        subject: en
          ? `Deposit settlement — contract ${data.contractNumber}`
          : `Liquidación de la fianza — contrato ${data.contractNumber}`,
        paragraphs: [
          en
            ? `This is the settlement of the ${eur(data.deposit, l)} deposit for storage unit ${data.unitCode}.`
            : `Esta es la liquidación de la fianza de ${eur(data.deposit, l)} del trastero ${data.unitCode}.`,
          en ? `Returned: ${eur(data.returned, l)}.` : `Devuelto: ${eur(data.returned, l)}.`,
          ...(data.retained > 0
            ? [
                en
                  ? `Retained: ${eur(data.retained, l)}${data.reason ? ` (${data.reason})` : ''}.`
                  : `Retenido: ${eur(data.retained, l)}${data.reason ? ` (${data.reason})` : ''}.`,
              ]
            : []),
          ...(data.service
            ? [
                en
                  ? `${eur(data.service.amount, l)} of it pays invoice ${data.service.number} (${data.service.description}, VAT included).`
                  : `De ello, ${eur(data.service.amount, l)} pagan la factura ${data.service.number} (${data.service.description}, IVA incluido).`,
              ]
            : []),
          ...(data.applied > 0
            ? [
                en
                  ? `${eur(data.applied, l)} of it has been applied to your pending invoices.`
                  : `De ello, ${eur(data.applied, l)} se han aplicado a tus facturas pendientes.`,
              ]
            : []),
        ],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    case 'sepa_prenotification': {
      const several = data.invoices && data.invoices.length > 1 ? data.invoices : null;
      const charges = several
        ? several
            .map((i) =>
              en
                ? `invoice ${i.number} (${eur(i.amount, l)})`
                : `factura ${i.number} (${eur(i.amount, l)})`,
            )
            .join(', ')
        : null;
      return {
        subject: en
          ? `Upcoming debit: ${eur(data.amount, l)} on ${day(data.collectionDate, l)}`
          : `Aviso de cargo en tu cuenta: ${eur(data.amount, l)} el ${day(data.collectionDate, l)}`,
        paragraphs: en
          ? [
              several
                ? `On ${day(data.collectionDate, l)} we will debit ${eur(data.amount, l)} from your account ending in ${data.ibanLast4}, in ${several.length} charges: ${charges}.`
                : `On ${day(data.collectionDate, l)} we will debit ${eur(data.amount, l)} from your account ending in ${data.ibanLast4}, for invoice ${data.invoiceNumber}.`,
              `Creditor: ${data.creditorName} (identifier ${data.creditorId}). Mandate reference: ${data.mandateReference}.`,
              "You don't need to do anything. If you spot a mistake, please contact us before that date.",
            ]
          : [
              several
                ? `El ${day(data.collectionDate, l)} cargaremos ${eur(data.amount, l)} en tu cuenta terminada en ${data.ibanLast4}, en ${several.length} cargos: ${charges}.`
                : `El ${day(data.collectionDate, l)} cargaremos ${eur(data.amount, l)} en tu cuenta terminada en ${data.ibanLast4}, correspondiente a la factura ${data.invoiceNumber}.`,
              `Acreedor: ${data.creditorName} (identificador ${data.creditorId}). Referencia del mandato: ${data.mandateReference}.`,
              'No tienes que hacer nada. Si ves algún error, contacta con nosotros antes de esa fecha.',
            ],
        cta: en ? 'View my invoices' : 'Ver mis facturas',
      };
    }
    case 'move_out_confirmed':
      return {
        subject: en
          ? 'We have received your move-out request'
          : 'Hemos recibido tu solicitud de baja',
        paragraphs: en
          ? [
              `We have registered the move-out of storage unit ${data.unitCode} at ${data.facilityName} (contract ${data.contractNumber}) on ${day(data.endDate, l)}.`,
              'Please leave the unit empty before that date. If this was a mistake, you can cancel it from your customer area.',
            ]
          : [
              `Hemos registrado la baja de tu trastero ${data.unitCode} en ${data.facilityName} (contrato ${data.contractNumber}) con fecha ${day(data.endDate, l)}.`,
              'Recuerda dejar el trastero vacío antes de esa fecha. Si ha sido un error, puedes cancelar la baja desde tu área de clientes.',
            ],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    case 'reservation_held':
    case 'reservation_expiring': {
      const held = data.kind === 'reservation_held';
      const until = day(data.validUntil, l);
      return {
        subject: held
          ? en
            ? `We are holding storage unit ${data.unitCode} for you`
            : `Te guardamos el trastero ${data.unitCode}`
          : en
            ? `Your reservation of unit ${data.unitCode} ends soon`
            : `Tu reserva del trastero ${data.unitCode} está a punto de caducar`,
        paragraphs: [
          held
            ? en
              ? `We are holding storage unit ${data.unitCode} at ${data.facilityName} for you until ${until}.`
              : `Te guardamos el trastero ${data.unitCode} en ${data.facilityName} hasta el ${until}.`
            : en
              ? `Your reservation of storage unit ${data.unitCode} at ${data.facilityName} ends on ${until}. After that date it will be available to others.`
              : `Tu reserva del trastero ${data.unitCode} en ${data.facilityName} termina el ${until}. A partir de esa fecha quedará libre para otras personas.`,
          data.signalDue > 0
            ? en
              ? `To keep it, pay the deposit of ${eur(data.signalDue, l)} from your customer area.`
              : `Para mantenerla, paga la señal de ${eur(data.signalDue, l)} desde tu área de clientes.`
            : en
              ? 'If you have any questions, just reply to this email.'
              : 'Si tienes cualquier duda, responde a este correo.',
        ],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    }
    case 'booking_expired':
      return {
        subject: en
          ? `Your booking of storage unit ${data.unitCode} has been cancelled`
          : `Tu reserva del trastero ${data.unitCode} se ha cancelado`,
        paragraphs: en
          ? [
              data.signed
                ? `We haven't received the payment for your booking of storage unit ${data.unitCode} at ${data.facilityName}, so it has been cancelled and the unit is available again.`
                : `Your booking of storage unit ${data.unitCode} at ${data.facilityName} wasn't completed in time (the contract was not signed and paid), so it has been cancelled and the unit is available again.`,
              data.invoiceCancelled
                ? "You don't need to pay anything: the booking and its invoice have been cancelled."
                : "You don't need to pay anything.",
              'If you still need it, you can book again whenever you like.',
            ]
          : [
              data.signed
                ? `No hemos recibido el pago de tu reserva del trastero ${data.unitCode} en ${data.facilityName}, así que se ha cancelado y el trastero ha vuelto a quedar libre.`
                : `Tu reserva del trastero ${data.unitCode} en ${data.facilityName} no se terminó a tiempo (faltaba firmar el contrato y pagar), así que se ha cancelado y el trastero ha vuelto a quedar libre.`,
              data.invoiceCancelled
                ? 'No tienes que pagar nada: la reserva y su factura quedan anuladas.'
                : 'No tienes que pagar nada.',
              'Si todavía lo necesitas, puedes volver a reservarlo cuando quieras.',
            ],
        cta: en ? 'Book again' : 'Volver a reservar',
        ctaUrl: data.bookingUrl,
      };
    case 'unit_request_resolved': {
      const change = data.request === 'change';
      const what = en
        ? change
          ? 'storage unit change'
          : 'storage unit'
        : change
          ? 'cambio de trastero'
          : 'trastero';
      if (data.outcome === 'proposed') {
        return {
          subject: en
            ? 'Your storage unit change: confirm the price'
            : 'Tu cambio de trastero: confirma la cuota',
          paragraphs: [
            en
              ? 'We have a proposal for your storage unit change. Accept it or decline it in your customer area.'
              : 'Tenemos una propuesta para tu cambio de trastero. Acéptala o recházala en tu área de clientes.',
            data.note ?? '',
          ],
          cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
        };
      }
      const lead =
        data.outcome === 'moved'
          ? en
            ? 'Your storage unit change is arranged.'
            : 'Tu cambio de trastero ya está gestionado.'
          : data.outcome === 'handled'
            ? en
              ? `We have dealt with your ${what} request.`
              : `Hemos atendido tu solicitud de ${what}.`
            : en
              ? `We have not been able to accept your ${what} request.`
              : `No hemos podido atender tu solicitud de ${what}.`;
      return {
        subject: en ? `About your ${what} request` : `Sobre tu solicitud de ${what}`,
        paragraphs: [lead, data.note ?? ''],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    }
    case 'incident_update': {
      const cta = en ? 'Go to my customer area' : 'Ir a mi área de clientes';
      if (data.outcome === 'in_progress') {
        const when = data.expectedDate ? day(new Date(`${data.expectedDate}T12:00:00Z`), l) : null;
        return {
          subject: en ? 'We are working on your issue' : 'Estamos con tu incidencia',
          paragraphs: [
            en
              ? `We are working on your issue “${data.title}”.`
              : `Estamos con tu incidencia «${data.title}».`,
            when
              ? en
                ? `We expect to solve it by ${when}.`
                : `La esperamos resolver el ${when}.`
              : '',
          ],
          cta,
        };
      }
      if (data.outcome === 'reply') {
        return {
          subject: en ? 'We replied to your issue' : 'Te hemos contestado en tu incidencia',
          paragraphs: [
            en ? `About your issue “${data.title}”:` : `Sobre tu incidencia «${data.title}»:`,
            data.resolution ?? '',
          ],
          cta,
        };
      }
      const resolved = data.outcome === 'resolved';
      return {
        subject: en
          ? `Your issue has been ${resolved ? 'resolved' : 'closed'}`
          : `Tu incidencia se ha ${resolved ? 'resuelto' : 'cerrado'}`,
        paragraphs: [
          en
            ? `We have ${resolved ? 'resolved' : 'closed'} your issue “${data.title}”.`
            : `Hemos ${resolved ? 'resuelto' : 'cerrado'} tu incidencia «${data.title}».`,
          data.resolution ?? '',
        ],
        cta: en ? 'Go to my customer area' : 'Ir a mi área de clientes',
      };
    }
    case 'keypad_number_changed': {
      const many = data.numbers.length > 1;
      const lines = data.numbers.map((n) => `${n.facilityName}: ${n.number}`).join('\n');
      const first = data.numbers.find((n) => n.changed) ?? data.numbers[0];
      return {
        subject: en
          ? 'Your door user number has changed'
          : 'Tu número de usuario de la puerta ha cambiado',
        paragraphs: [
          en
            ? `Since you moved to storage unit ${data.unitCode}, your user number at the door has changed.`
            : `Al trasladarte al trastero ${data.unitCode}, tu número de usuario en la puerta ha cambiado.`,
          many
            ? en
              ? `Your numbers by facility:\n${lines}`
              : `Tus números en cada local:\n${lines}`
            : en
              ? `Your new user number is ${first?.number}.`
              : `Tu nuevo número de usuario es el ${first?.number}.`,
          en
            ? `To enter, type your user number, #, your PIN and # again${first ? ` (for example ${first.number}#<your PIN>#)` : ''}. Your PIN does not change. The old number stops working.`
            : `Para entrar, teclea tu número de usuario, #, tu PIN y # otra vez${first ? ` (por ejemplo ${first.number}#<tu PIN>#)` : ''}. Tu PIN no cambia. El número anterior deja de funcionar.`,
        ],
        cta: en ? 'See my access' : 'Ver mi acceso',
      };
    }
    case 'staff_message':
      return {
        subject: en
          ? `New message from ${data.tenantName}`
          : `Tienes un mensaje de ${data.tenantName}`,
        paragraphs: [
          en
            ? 'We have written to you in your customer area:'
            : 'Te hemos escrito en tu área de clientes:',
          data.body,
          data.viaEmail
            ? en
              ? 'You can reply to this email or from the Messages tab of your customer area.'
              : 'Puedes responder a este correo o desde la pestaña «Mensajes» de tu área de clientes.'
            : en
              ? 'Reply from the Messages tab of your customer area: an answer to this email does not reach the conversation.'
              : 'Responde desde la pestaña «Mensajes» de tu área de clientes: una respuesta a este correo no llega a la conversación.',
        ],
        cta: en ? 'Read and reply' : 'Leer y responder',
      };
  }
}

/** Correo al inquilino con la marca del tenant (nunca la de la plataforma). */
export function renderCustomerEmail(
  base: CustomerEmailBase,
  data: CustomerEmailData,
): RenderedEmail {
  const l: Locale = base.locale === 'en' ? 'en' : 'es';
  const c = content(data, l, base);
  const hello = l === 'en' ? 'Hello' : 'Hola';
  const greeting = base.customerName ? `${hello} ${base.customerName},` : `${hello},`;
  const regards = l === 'en' ? 'Kind regards,' : 'Un saludo,';
  const paragraphs = c.paragraphs.filter(Boolean);
  const ctaUrl = c.ctaUrl ?? base.portalUrl;
  const text = [
    greeting,
    ...paragraphs,
    `${c.cta}: ${ctaUrl}`,
    ...(c.link ? [`${c.link.label}: ${c.link.url}`] : []),
    `${regards}\n${base.tenantName}`,
  ].join('\n\n');
  const brand = {
    name: base.tenantName,
    logoUrl: base.logoUrl ?? null,
    brandColor: base.brandColor ?? null,
  };
  const html = tenantEmailShell(
    brand,
    `<p style="font-size:15px;line-height:24px">${escapeHtml(greeting)}</p>
${paragraphs.map((p) => `<p style="font-size:15px;line-height:24px">${escapeHtml(p)}</p>`).join('\n')}
${brandButton(brand, ctaUrl, c.cta)}
${
  c.link
    ? `<p style="font-size:14px;line-height:22px"><a href="${escapeHtml(c.link.url)}">${escapeHtml(c.link.label)}</a></p>`
    : ''
}
<p style="font-size:15px;line-height:24px">${regards}<br>${escapeHtml(base.tenantName)}</p>`,
  );
  return { subject: c.subject, text, html };
}
