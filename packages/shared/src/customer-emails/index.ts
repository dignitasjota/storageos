import { z } from 'zod';

import type { MyPlatformNewsDto } from '../admin/platform-news';

/**
 * Correos automáticos que el tenant envía a sus inquilinos. Todos activados
 * por defecto; el tenant puede apagar cada uno en Ajustes → Correo.
 */
export const CUSTOMER_EMAIL_KINDS = [
  'invoice_issued',
  'payment_received',
  'payment_failed',
  'contract_signed',
  'first_payment_pending',
  'contract_ending_soon',
  'contract_renewed',
  'contract_auto_renewal_notice',
  'contract_price_change',
  'deposit_settled',
  'move_out_confirmed',
  'unit_request_resolved',
  'incident_update',
  'reservation_held',
  'reservation_expiring',
  'booking_expired',
  'sepa_prenotification',
  'keypad_number_changed',
  'staff_message',
] as const;
export type CustomerEmailKind = (typeof CUSTOMER_EMAIL_KINDS)[number];

export const CUSTOMER_EMAIL_LABELS: Record<
  CustomerEmailKind,
  { label: string; description: string }
> = {
  invoice_issued: {
    label: 'Factura emitida',
    description:
      'Aviso con el importe y el vencimiento de cada factura nueva. La primera de una reserva online no se envía: al pagarla le llega el justificante con la factura.',
  },
  payment_received: {
    label: 'Pago recibido',
    description: 'Justificante cuando una factura queda pagada.',
  },
  payment_failed: {
    label: 'Cobro rechazado',
    description:
      'Aviso cuando un cobro automático (tarjeta o domiciliación) no se ha podido hacer.',
  },
  contract_signed: {
    label: 'Contrato firmado',
    description:
      'Confirmación del contrato con sus datos y cómo descargarlo. Si se firma por enlace con el primer pago por hacer, la sustituye «Primer pago pendiente».',
  },
  first_payment_pending: {
    label: 'Primer pago pendiente',
    description:
      'Al firmar por enlace (reserva online o contrato enviado desde el panel): el contrato firmado, lo que tiene que pagar con su desglose, el plazo y el botón para pagar. La factura se emite al pagar.',
  },
  contract_ending_soon: {
    label: 'Fin de contrato',
    description: 'Aviso 30 días antes de que termine un contrato sin renovación automática.',
  },
  contract_renewed: {
    label: 'Contrato renovado',
    description: 'Aviso con la nueva fecha de fin cuando un contrato se prorroga o se renueva.',
  },
  contract_auto_renewal_notice: {
    label: 'Aviso de prórroga',
    description:
      'Aviso 30 días antes de que un contrato con renovación automática se prorrogue solo, con la fecha hasta la que puede darse de baja.',
  },
  contract_price_change: {
    label: 'Cambio de cuota',
    description: 'Solo cuando marcas «Avisar al inquilino» al cambiar la cuota de un contrato.',
  },
  deposit_settled: {
    label: 'Liquidación de la fianza',
    description: 'Justificante de lo devuelto y retenido, si lo pides al liquidarla.',
  },
  move_out_confirmed: {
    label: 'Baja solicitada',
    description: 'Confirmación de la fecha de baja que ha pedido el inquilino.',
  },
  unit_request_resolved: {
    label: 'Respuesta a sus peticiones de trastero',
    description: 'Aviso cuando atiendes o rechazas un cambio de trastero o un trastero adicional.',
  },
  incident_update: {
    label: 'Novedades de sus incidencias',
    description:
      'Aviso cuando empiezas, contestas, resuelves o cierras una incidencia que puede ver.',
  },
  reservation_held: {
    label: 'Reserva confirmada',
    description: 'Le decimos qué trastero le guardamos y hasta cuándo, y cómo pagar la señal.',
  },
  reservation_expiring: {
    label: 'Reserva a punto de caducar',
    description: 'Recordatorio dos días antes de que se libere el trastero.',
  },
  booking_expired: {
    label: 'Reserva online sin pagar',
    description:
      'Aviso cuando una reserva hecha desde la web o el área de clientes se cancela por no pagarse a tiempo, con un enlace para volver a reservar.',
  },
  sepa_prenotification: {
    label: 'Preaviso de domiciliación',
    description:
      'Al generar una remesa SEPA: importe, fecha de cargo, cuenta y mandato (lo exige la normativa SEPA).',
  },
  keypad_number_changed: {
    label: 'Cambio de número de usuario',
    description:
      'Cuando un inquilino cambia de trastero en un local con gateway: su número de usuario nuevo (el PIN no cambia). Solo si el número cambia.',
  },
  staff_message: {
    label: 'Mensaje del equipo',
    description:
      'Copia por correo cuando le escribes desde «Mensajes» (como mucho uno cada 15 minutos por inquilino).',
  },
};

export type CustomerEmailSettingsDto = Record<CustomerEmailKind, boolean>;

export const UpdateCustomerEmailSettingsSchema = z
  .object(
    Object.fromEntries(CUSTOMER_EMAIL_KINDS.map((k) => [k, z.boolean().optional()])) as Record<
      CustomerEmailKind,
      z.ZodOptional<z.ZodBoolean>
    >,
  )
  .strict();
export type UpdateCustomerEmailSettingsInput = z.infer<typeof UpdateCustomerEmailSettingsSchema>;

/** Del jsonb guardado (solo los apagados) a la configuración completa. */
export function resolveCustomerEmailSettings(raw: unknown): CustomerEmailSettingsDto {
  const stored = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return Object.fromEntries(
    CUSTOMER_EMAIL_KINDS.map((k) => [k, stored[k] !== false]),
  ) as CustomerEmailSettingsDto;
}

/** Avisos por email al equipo del tenant (propietarios y gestores). */
export const STAFF_EMAIL_KINDS = [
  'new_lead',
  'new_booking',
  'move_out_requested',
  'portal_incident',
  'customer_message',
  'daily_summary',
  'facility_opened',
  'product_updates_digest',
  'unit_cession',
] as const;
export type StaffEmailKind = (typeof STAFF_EMAIL_KINDS)[number];

export const STAFF_EMAIL_LABELS: Record<StaffEmailKind, { label: string; description: string }> = {
  new_lead: {
    label: 'Contacto nuevo desde la web',
    description: 'Alguien deja sus datos en tu web o en el formulario embebido.',
  },
  new_booking: {
    label: 'Reserva online',
    description: 'Un cliente reserva un trastero desde tu web (queda pendiente de firma y pago).',
  },
  move_out_requested: {
    label: 'Baja solicitada',
    description: 'Un inquilino pide la baja desde su área de clientes.',
  },
  portal_incident: {
    label: 'Incidencia de un inquilino',
    description: 'Un inquilino reporta una incidencia desde su área de clientes.',
  },
  customer_message: {
    label: 'Mensaje de un inquilino',
    description:
      'Un inquilino escribe en «Mensajes» (portal, WhatsApp o email). Uno por inquilino mientras no se lea.',
  },
  facility_opened: {
    label: 'Apertura de un local',
    description:
      'El día que abre un local con reservas anticipadas: cuántas empiezan, cuántas siguen sin pagar y las fianzas por cobrar en el local.',
  },
  daily_summary: {
    label: 'Resumen del día',
    description:
      'A las 8:00, lo que toca hoy: entradas, salidas, cobros, firmas y tareas. Solo si hay algo. Lo activa cada usuario.',
  },
  unit_cession: {
    label: 'Trasteros cedidos',
    description:
      'Cuando vence pronto o ha vencido la cesión de un trastero, y el recordatorio de las cesiones sin fecha de fin. Por defecto solo al propietario.',
  },
  product_updates_digest: {
    label: 'Resumen mensual de novedades',
    description:
      'El día 2 de cada mes, lo que hemos añadido y mejorado en TrasterOS el mes anterior. Solo si hubo alguna novedad.',
  },
};

export type StaffEmailSettingsDto = Record<StaffEmailKind, boolean>;

export const UpdateStaffEmailSettingsSchema = z
  .object(
    Object.fromEntries(STAFF_EMAIL_KINDS.map((k) => [k, z.boolean().optional()])) as Record<
      StaffEmailKind,
      z.ZodOptional<z.ZodBoolean>
    >,
  )
  .strict();
export type UpdateStaffEmailSettingsInput = z.infer<typeof UpdateStaffEmailSettingsSchema>;

/**
 * Lo que recibe cada usuario: por defecto propietarios y gestores todos los
 * avisos y el resto ninguno; cada uno puede cambiarlo en su perfil. Solo se
 * envían los tipos que la empresa tiene activados.
 */
export function defaultStaffNoticeForRole(role: string, kind?: StaffEmailKind): boolean {
  // El resumen del día lo activa cada uno: un correo diario que no se ha pedido molesta.
  if (kind === 'daily_summary') return false;
  // Las novedades de TrasterOS interesan a todo el equipo; cada uno puede quitarlas.
  if (kind === 'product_updates_digest') return true;
  // Las cesiones las gestiona solo el propietario.
  if (kind === 'unit_cession') return role === 'owner';
  return role === 'owner' || role === 'manager';
}

export function resolveUserEmailNotices(raw: unknown, role: string): StaffEmailSettingsDto {
  const stored = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return Object.fromEntries(
    STAFF_EMAIL_KINDS.map((k) => [
      k,
      typeof stored[k] === 'boolean' ? stored[k] : defaultStaffNoticeForRole(role, k),
    ]),
  ) as StaffEmailSettingsDto;
}

/** Preferencias del usuario + qué tipos tiene activados la empresa. */
export interface MyEmailNoticesDto {
  notices: StaffEmailSettingsDto;
  /** Tipos que la empresa ha apagado: no llegan aunque el usuario los quiera. */
  disabledByTenant: StaffEmailKind[];
  /**
   * Novedades y ofertas de TrasterOS (resumen mensual, anuncios comerciales,
   * retención): baja única por dirección. `notices.product_updates_digest`
   * refleja lo mismo.
   */
  platformNews: MyPlatformNewsDto;
}

export function resolveStaffEmailSettings(raw: unknown): StaffEmailSettingsDto {
  const stored = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return Object.fromEntries(
    STAFF_EMAIL_KINDS.map((k) => [k, stored[k] !== false]),
  ) as StaffEmailSettingsDto;
}

// --- Vista previa y prueba de los correos al inquilino -----------------------

export const CUSTOMER_EMAIL_PREVIEW_LOCALES = ['es', 'en'] as const;
export type CustomerEmailPreviewLocale = (typeof CUSTOMER_EMAIL_PREVIEW_LOCALES)[number];

export const CustomerEmailPreviewQuerySchema = z.object({
  locale: z.enum(CUSTOMER_EMAIL_PREVIEW_LOCALES).default('es'),
});

/** El correo tal como lo recibe el inquilino, con datos de ejemplo. */
export interface CustomerEmailPreviewDto {
  kind: CustomerEmailKind;
  locale: CustomerEmailPreviewLocale;
  subject: string;
  html: string;
}

export const SendCustomerEmailTestSchema = z.object({
  locale: z.enum(CUSTOMER_EMAIL_PREVIEW_LOCALES).default('es'),
});
export type SendCustomerEmailTestInput = z.infer<typeof SendCustomerEmailTestSchema>;

export interface CustomerEmailTestResultDto {
  /** Email de quien lo ha pedido. */
  sentTo: string;
  subject: string;
}

/** Pruebas por persona y hora (para no usar el envío de prueba como envío masivo). */
export const CUSTOMER_EMAIL_TESTS_PER_HOUR = 5;

// --- A dónde llegan las respuestas de los inquilinos ------------------------

export const UpdateEmailReplyToSchema = z.object({
  /** Email al que llegan las respuestas; `''` = el de por defecto. */
  emailReplyTo: z
    .string()
    .trim()
    .toLowerCase()
    .max(254, 'Máximo 254 caracteres')
    .email('Email no válido')
    .or(z.literal('')),
});
export type UpdateEmailReplyToInput = z.infer<typeof UpdateEmailReplyToSchema>;

export interface EmailReplyToDto {
  /** La dirección elegida (null = la de por defecto). */
  emailReplyTo: string | null;
  /** Si no eliges ninguna: el email de facturación del negocio o el del propietario. */
  fallback: string | null;
  /**
   * Respuesta configurada en el dominio de correo propio (verificado y en el
   * plan): manda sobre esta mientras lo tengas.
   */
  customDomainReplyTo: string | null;
  /** Donde llegan de verdad ahora mismo. */
  effective: string | null;
}
