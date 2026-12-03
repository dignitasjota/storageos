import { z } from 'zod';

/**
 * Herramientas de los recordatorios de impago de la suscripción (panel del
 * super admin): promesa de pago por tenant, vista previa e historial del
 * escalado y textos propios de cada paso.
 */

// ------------------------------------------------------------- promesa de pago

/** Por qué se cerró una promesa de pago. */
export type PaymentPromiseEndReason = 'paid' | 'expired' | 'removed' | 'replaced';

export const PAYMENT_PROMISE_END_LABELS: Record<PaymentPromiseEndReason, string> = {
  paid: 'Pagó',
  expired: 'Venció sin pagar',
  removed: 'Quitada',
  replaced: 'Sustituida por otra',
};

/** Una promesa de pago: no se le reclama la cuota hasta el día `until` (incluido). */
export interface AdminPaymentPromiseDto {
  id: string;
  tenantId: string;
  /** Último día sin reclamar (YYYY-MM-DD, hora de Madrid). */
  until: string;
  reason: string;
  createdAt: string;
  createdByName: string | null;
  /** Ya pasó el día y no se ha cerrado aún (la tarea diaria la cierra). */
  expired: boolean;
  endedAt: string | null;
  endedReason: PaymentPromiseEndReason | null;
}

/** La promesa vigente de un tenant y las anteriores. */
export interface AdminPaymentPromisesDto {
  active: AdminPaymentPromiseDto | null;
  history: AdminPaymentPromiseDto[];
}

/** Tope de días de una promesa (desde hoy). */
export const PAYMENT_PROMISE_MAX_DAYS = 120;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Crear (o sustituir) la promesa de pago de un tenant. */
export const CreatePaymentPromiseSchema = z.object({
  until: z
    .string({ required_error: 'Indica hasta qué día no se le reclama' })
    .regex(ISO_DAY, 'La fecha tiene que tener el formato AAAA-MM-DD'),
  reason: z
    .string({ required_error: 'Indica el motivo' })
    .trim()
    .min(3, 'Indica el motivo (al menos 3 caracteres)')
    .max(500, 'El motivo no puede pasar de 500 caracteres'),
});
export type CreatePaymentPromiseInput = z.infer<typeof CreatePaymentPromiseSchema>;

// ------------------------------------------------------------- vista previa

/** Un tenant al que hoy le tocaría algo (o al que la promesa de pago se lo impide). */
export interface DunningPreviewTenantDto {
  tenantId: string;
  tenantName: string;
  /** Lo que se le reclama (sin lo que está en el banco ni lo que se está cobrando). */
  amount: number;
  since: string;
  days: number;
  method: string;
  /** Motivo, en palabras («Debe 79,00 € desde el 3 de noviembre (30 días)…»). */
  reason: string;
  /** Direcciones a las que se le escribiría (0 = no le llegaría). */
  recipients: number;
  /** Aún no está en «pago pendiente»: la tarea lo marcará antes de avisar. */
  willMarkPastDue: boolean;
  /** Día previsto de la suspensión (si no es el paso de hoy). */
  suspendOn: string | null;
}

/** Lo que haría hoy el escalado, sin enviar ni suspender nada. */
export interface DunningPreviewDto {
  /** El escalado está activado. Si no, es lo que pasaría si se activara hoy. */
  enabled: boolean;
  /** Día de Madrid de la simulación (YYYY-MM-DD). */
  date: string;
  reminder1: DunningPreviewTenantDto[];
  reminder2: DunningPreviewTenantDto[];
  suspend: DunningPreviewTenantDto[];
  /** Con promesa de pago vigente: hoy no se les reclama. */
  paused: (DunningPreviewTenantDto & { promiseUntil: string })[];
  /** Con un impago que se reclama y nada que hacer hoy (esperan al siguiente paso). */
  waiting: number;
  /** Extras de pago a mano que se suspenderían hoy. */
  addonsToSuspend: number;
}

// ------------------------------------------------------------- historial

export type DunningHistoryStep = 'reminder_1' | 'reminder_2' | 'suspend' | 'manual_reminder';

export const DUNNING_HISTORY_STEP_LABELS: Record<DunningHistoryStep, string> = {
  reminder_1: 'Primer recordatorio',
  reminder_2: 'Segundo recordatorio',
  suspend: 'Suspensión',
  manual_reminder: 'Recordatorio a mano',
};

/** Estado de un correo del historial, cruzado con «Correos enviados». */
export type DunningDeliveryStatus =
  | 'delivered'
  | 'sent'
  | 'bounced'
  | 'failed'
  | 'suppressed'
  | 'unknown';

export interface DunningHistoryRecipientDto {
  email: string;
  status: DunningDeliveryStatus;
  /** Motivo si no llegó. */
  error: string | null;
}

export interface DunningHistoryItemDto {
  id: string;
  tenantId: string;
  tenantName: string;
  step: DunningHistoryStep;
  sentAt: string;
  /** Lo que se reclamaba (null en los avisos anteriores a que se guardara). */
  amount: number | null;
  recipients: DunningHistoryRecipientDto[];
  /** Resumen: llegó a alguno, a ninguno, o no se sabe. */
  delivery: 'delivered' | 'partial' | 'not_delivered' | 'unknown';
}

export interface DunningHistoryDto {
  items: DunningHistoryItemDto[];
  nextCursor: string | null;
}

export const DunningHistoryQuerySchema = z.object({
  step: z.enum(['reminder_1', 'reminder_2', 'suspend', 'manual_reminder']).optional(),
  tenantId: z.string().uuid().optional(),
  search: z.string().trim().max(100).optional(),
  from: z.string().regex(ISO_DAY).optional(),
  to: z.string().regex(ISO_DAY).optional(),
  delivery: z.enum(['delivered', 'not_delivered']).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type DunningHistoryQuery = z.infer<typeof DunningHistoryQuerySchema>;

// ------------------------------------------------------------- textos propios

/** Correos del escalado con texto editable. */
export const DUNNING_TEMPLATE_KINDS = ['reminder_1', 'reminder_2', 'suspended', 'manual'] as const;
export type DunningTemplateKind = (typeof DUNNING_TEMPLATE_KINDS)[number];

export const DUNNING_TEMPLATE_LABELS: Record<DunningTemplateKind, string> = {
  reminder_1: 'Primer recordatorio',
  reminder_2: 'Segundo recordatorio',
  suspended: 'Cuenta suspendida',
  manual: 'Recordatorio a mano («Enviar recordatorio»)',
};

/** Variables que admiten los textos del escalado. */
export const DUNNING_TEMPLATE_VARIABLES = [
  { key: 'empresa', label: 'Nombre del negocio' },
  { key: 'importe', label: 'Lo que debe (con el €)' },
  { key: 'cuotas', label: 'Cuotas que debe («una cuota», «2 cuotas», «la cuota anual»)' },
  { key: 'fecha_suspension', label: 'Día en que se suspenderá (vacío si no aplica)' },
  { key: 'como_pagar', label: 'Cómo puede pagar (según su forma de cobro)' },
  { key: 'enlace', label: 'Enlace a su suscripción' },
] as const;
export type DunningTemplateVariable = (typeof DUNNING_TEMPLATE_VARIABLES)[number]['key'];

/** Texto de partida de cada correo (con variables), para editar o restaurar. */
export const DUNNING_TEMPLATE_STARTERS: Record<
  DunningTemplateKind,
  { subject: string; body: string }
> = {
  reminder_1: {
    subject: 'Pago pendiente de tu suscripción a TrasterOS: {importe}',
    body: 'Hola,\n\nLa suscripción de {empresa} a TrasterOS tiene un pago pendiente de {importe} ({cuotas}).\n\n{como_pagar}\n\nSi sigue sin pagarse, la cuenta se suspenderá el {fecha_suspension}.\n\nSi ya lo has pagado, ignora este correo.',
  },
  reminder_2: {
    subject: 'Segundo aviso: {importe} pendientes de tu suscripción a TrasterOS',
    body: 'Hola,\n\nTe escribimos de nuevo porque la suscripción de {empresa} a TrasterOS sigue sin pagarse: {importe} ({cuotas}).\n\n{como_pagar}\n\nSi no está pagada antes del {fecha_suspension}, ese día se suspenderá la cuenta: el panel quedará en solo lectura y no se cobrará a tus inquilinos.\n\nSi ya lo has pagado, ignora este correo.',
  },
  suspended: {
    subject: 'Tu cuenta de TrasterOS ha sido suspendida por impago',
    body: 'Hola,\n\nLa suscripción de {empresa} a TrasterOS sigue sin pagarse ({importe}, {cuotas}) y hemos suspendido la cuenta: el panel queda en solo lectura, no se cobra a tus inquilinos, los correos a tus inquilinos quedan en espera y su área de clientes está cerrada. El acceso a los trasteros no se corta.\n\n{como_pagar}\n\nEn cuanto se registre el pago, la cuenta vuelve a funcionar sola.',
  },
  manual: {
    subject: 'Recordatorio: pago pendiente de tu suscripción a TrasterOS ({importe})',
    body: 'Hola,\n\nLa suscripción de {empresa} a TrasterOS tiene un pago pendiente de {importe} ({cuotas}).\n\n{como_pagar}\n\nSi ya lo has pagado, ignora este correo.',
  },
};

const VARIABLE_RE = /\{([a-z_]+)\}/g;

/** Variables desconocidas de un texto (para avisar antes de guardar). */
export function dunningTemplateUnknownVariables(text: string): string[] {
  const allowed = new Set<string>(DUNNING_TEMPLATE_VARIABLES.map((v) => v.key));
  const out = new Set<string>();
  for (const m of text.matchAll(VARIABLE_RE)) {
    if (!allowed.has(m[1]!)) out.add(m[1]!);
  }
  return [...out];
}

/**
 * Rellena un texto con sus variables. Los párrafos van separados por una línea
 * en blanco; el que menciona `{fecha_suspension}` desaparece si no hay fecha
 * (escalado apagado o cuenta ya suspendida).
 */
export function fillDunningTemplate(
  text: string,
  vars: Partial<Record<DunningTemplateVariable, string>>,
): string {
  const paragraphs = text.replace(/\r\n/g, '\n').split(/\n{2,}/);
  const out: string[] = [];
  for (const p of paragraphs) {
    // Un párrafo que habla de la suspensión no se envía si no hay fecha.
    if (p.includes('{fecha_suspension}') && !vars.fecha_suspension) continue;
    const filled = p.replace(VARIABLE_RE, (whole, key: string) =>
      key in vars ? (vars[key as DunningTemplateVariable] ?? '') : whole,
    );
    if (filled.trim() === '') continue;
    out.push(filled.trim());
  }
  return out.join('\n\n');
}

export const DunningTemplateSchema = z
  .object({
    subject: z
      .string({ required_error: 'Escribe el asunto' })
      .trim()
      .min(3, 'El asunto es demasiado corto')
      .max(200, 'El asunto no puede pasar de 200 caracteres'),
    body: z
      .string({ required_error: 'Escribe el texto' })
      .trim()
      .min(10, 'El texto es demasiado corto')
      .max(5000, 'El texto no puede pasar de 5.000 caracteres'),
  })
  .superRefine((v, ctx) => {
    for (const field of ['subject', 'body'] as const) {
      const unknown = dunningTemplateUnknownVariables(v[field]);
      if (unknown.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `Variable desconocida: ${unknown.map((u) => `{${u}}`).join(', ')}`,
        });
      }
    }
  });
export type DunningTemplateInput = z.infer<typeof DunningTemplateSchema>;

export const DunningTemplatePreviewSchema = z.object({
  kind: z.enum(DUNNING_TEMPLATE_KINDS),
  /** Texto a probar (sin él, el guardado o el de por defecto). */
  subject: z.string().max(200).optional(),
  body: z.string().max(5000).optional(),
});
export type DunningTemplatePreviewInput = z.infer<typeof DunningTemplatePreviewSchema>;

export interface DunningTemplateDto {
  kind: DunningTemplateKind;
  label: string;
  /** Texto propio guardado (null = el de por defecto). */
  custom: { subject: string; body: string } | null;
  updatedAt: string | null;
}

export interface DunningTemplatesDto {
  templates: DunningTemplateDto[];
}

export interface DunningTemplatePreviewDto {
  subject: string;
  html: string;
  text: string;
  /** Se ha usado el texto de por defecto (no hay propio ni se ha mandado uno). */
  usingDefault: boolean;
}

// ------------------------------------------------------------- datos fiscales

/** Días que han de pasar entre dos «Pedir datos» al mismo tenant. */
export const FISCAL_DATA_REQUEST_COOLDOWN_DAYS = 3;

export interface FiscalDataRequestResultDto {
  /** Direcciones a las que se ha enviado. */
  recipients: number;
  /** Lo que le falta (en palabras). */
  missing: string[];
}
