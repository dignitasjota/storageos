import { z } from 'zod';

/** Suscripción Web Push tal como la entrega `PushSubscription.toJSON()`. */
/**
 * Servicios de push de los navegadores. El servidor envía a la dirección que le
 * da el navegador: sin esta lista, cualquiera con sesión podría hacerle mandar
 * peticiones a donde quisiera.
 */
const PUSH_HOSTS = [
  'googleapis.com',
  'google.com',
  'push.apple.com',
  'push.services.mozilla.com',
  'notify.windows.com',
  // Dominio reservado (RFC 2606) que usan las pruebas: nunca resuelve.
  'push.example.com',
];

/** ¿Es la dirección https de un servicio de push conocido? */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  const host = /^https:\/\/([a-z0-9.-]+)(?::443)?\//i.exec(endpoint)?.[1]?.toLowerCase();
  if (!host) return false;
  return PUSH_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

export const PushSubscribeSchema = z.object({
  endpoint: z
    .string()
    .url()
    .max(2000)
    .refine(isAllowedPushEndpoint, 'Esa dirección de avisos no es de un navegador conocido'),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});
export type PushSubscribeInput = z.infer<typeof PushSubscribeSchema>;

export const PushUnsubscribeSchema = z.object({
  endpoint: z.string().url(),
});
export type PushUnsubscribeInput = z.infer<typeof PushUnsubscribeSchema>;

export interface PushPublicKeyDto {
  /** Clave pública VAPID (base64url) o null si el push no está configurado. */
  publicKey: string | null;
}

/**
 * Notificaciones del panel que también llegan como push al móvil del equipo:
 * las que piden actuar pronto. El resto se quedan en la campana.
 */
export const STAFF_PUSH_TYPES: Record<string, string> = {
  'today.daily_summary': 'Resumen del día',
  'lead.created': 'Contacto nuevo desde la web',
  'booking.created': 'Reserva online nueva',
  'lead.unattended': 'Un contacto lleva tiempo sin atender',
  'lead.assigned': 'Te han asignado un contacto',
  'lead.reply': 'Un contacto ha respondido',
  'waitlist.match': 'Hay trastero libre para alguien de la lista de espera',
  'waitlist.no_reply': 'Alguien de la lista de espera no responde: llámale',
  'contract.withdrawn': 'Un inquilino desiste del contrato: hay que devolverle',
  'customer.message': 'Mensaje de un inquilino',
  'customer.message_unanswered': 'Un inquilino lleva un día sin respuesta',
  'customer.conversation_assigned': 'Te han asignado una conversación',
  'support.reply': 'Soporte de TrasterOS te ha respondido',
  'whatsapp.message': 'Mensaje de WhatsApp',
  'whatsapp.handoff': 'El asistente de WhatsApp pide una persona',
  'whatsapp.booking': 'Reserva desde WhatsApp',
  'whatsapp.intent': 'Un contacto de WhatsApp escribe por algo importante',
  'whatsapp.ai_unavailable': 'El asistente de WhatsApp ha dejado de responder',
  'whatsapp.ai_limit_near': 'Al asistente de WhatsApp le quedan pocas respuestas',
  'web_chat.handoff': 'Un visitante de tu web quiere hablar con una persona',
  'web_chat.message': 'Mensaje en el chat de tu web',
  'incident.created': 'Incidencia nueva',
  'incident.customer_reply': 'Respuesta en una incidencia',
  'incident.assigned': 'Te han asignado una incidencia',
  'task.assigned': 'Te han asignado una tarea',
  'contract.move_out_requested': 'Un inquilino pide la baja',
  'unit_request.created': 'Un inquilino quiere otro trastero',
  'unit_change.requested': 'Un inquilino pide cambiar de trastero',
  'contract.renewal_requested': 'Un inquilino quiere renovar',
  'customer.offer_interested': 'A un inquilino le interesa una oferta',
  'review.low_score': 'Un inquilino os ha puesto una nota baja',
  'payment_plan.broken': 'Un plan de pagos se ha incumplido',
  'collections.long_overdue': 'Un impago lleva tiempo sin resolverse',
  'collections.case_opened': 'Se ha abierto un expediente de impago',
  'collections.surplus_to_return': 'Hay que devolver dinero tras un impago',
  'collections.case_closed_paid': 'Un impago se ha pagado: retira el candado',
  'collections.deadline_soon': 'Vence pronto el plazo de un requerimiento de pago',
  'collections.abandonment_possible': 'Ya se puede dar por abandonados unos bienes',
  'collections.stalled': 'Un expediente de impago lleva tiempo parado',
  'collections.pickup_requested': 'Un inquilino pide cita para retirar sus bienes',
  'collections.plan_broken': 'Un plan de pagos se ha roto: el expediente sigue',
  'camera.alarm': 'Alarma de una cámara',
  'access.device_locked': 'Una puerta se ha bloqueado por intentos fallidos',
  'access.cut_attempt': 'Un inquilino con el acceso cortado intenta entrar',
  'access.night_attempt': 'Alguien intenta entrar fuera de horario',
  'access.device_offline': 'Una puerta se ha quedado sin conexión',
  'access.gateway_offline': 'El gateway de un local se ha quedado sin conexión',
  'access.unknown_codes': 'Una controladora tiene fichas que TrasterOS no conoce',
  'access.code_reappeared': 'Ha vuelto a una controladora un código ya retirado',
  'access.controller_clock': 'Una controladora tiene la hora desajustada',
  'access.controller_found': 'Una controladora ha cambiado de dirección',
  'access.controller_cert_changed': 'Una controladora presenta un certificado nuevo',
  'access.door_forced': 'Puerta forzada',
  'access.door_held_open': 'Una puerta lleva demasiado tiempo abierta',
  'access.door_tamper': 'Alarma antisabotaje en una controladora',
  'access.door_duress': 'Se ha tecleado un código de coacción',
  'access.improper_entry': 'Ha entrado alguien con un código que ya no valía',
  'access.door_bruteforce': 'Muchos códigos rechazados en una puerta',
  'business_reminder.due': 'Se acerca un vencimiento del negocio',
  'unit.cession_expiring': 'Vence pronto la cesión de un trastero',
  'unit.cession_expired': 'Ha vencido la cesión de un trastero',
  'unit.cession_review': 'Sigue cedido un trastero sin fecha de fin',
  'invoice.offline_payment_chosen':
    'Un inquilino pagará por transferencia, en el local o domiciliando',
  // Los de abajo no llegan si el usuario no los elige (ver `NOTICE_GROUP_INFO`).
  'contract.signed': 'Contrato firmado',
  'invoice.paid': 'Pago recibido',
  'invoice.overdue': 'Factura vencida',
  'invoice.first_invoice_failed': 'No se pudo emitir la primera factura',
  'invoice.recurring_failed': 'Contratos sin su factura mensual',
  'invoice.recurring_not_issued': 'Facturas mensuales sin emitir',
  'invoice.unbilled_period': 'Periodos anteriores sin facturar',
  'invoice.first_invoice_missing_series': 'Falta la serie para emitir la primera factura',
  'invoice.issue_after_payment_failed': 'Cobro recibido sin factura emitida',
  'invoice.refund_credit_note_failed': 'Falta la rectificativa de un reembolso',
  'payment.overpaid': 'Cobro duplicado',
  'payment.stuck': 'Un cobro lleva demasiado tiempo sin confirmarse',
  'redsys.notice_mismatch': 'Un cobro de Redsys no coincide con lo que se pidió',
  'redsys.overpayment_needs_review': 'Cobro de Redsys sin aplicar',
  'redsys.approved_after_denial': 'Cobro de Redsys aprobado después de denegarse',
  'payment.dispute_won_unapplied': 'Disputa ganada sin aplicar',
  'reservation.signal_not_issued': 'No se pudo emitir la señal de una reserva',
  'reservation.signal_credit_pending': 'Señal por devolver',
  'reservation.signal_partially_paid': 'Señal cobrada en parte',
  'sepa.item_unapplied': 'Un adeudo SEPA no se pudo aplicar',
  'sepa.remittance_incomplete': 'Remesa SEPA registrada a medias',
  'sepa.mandate_live_debit': 'Mandato retirado con un adeudo SEPA en el banco',
  'sepa.mandates_expiring': 'Mandatos SEPA a punto de caducar',
  'sepa.remittance_auto_failed': 'La remesa automática no se pudo preparar',
  'sepa.remittance_prepared': 'Remesa SEPA preparada',
  'sepa.remittance_unconfirmed': 'Remesa SEPA sin confirmar',
  'aeat.certificate_expiring': 'Tu certificado de la AEAT caduca',
  'verifactu.renuncia_not_sent': 'La baja de Veri*Factu no se comunicó',
  'invoicing_mode.holded_not_ready': 'No se pudo pasar a emitir en Holded',
};

export function isStaffPushType(type: string): boolean {
  return Object.prototype.hasOwnProperty.call(STAFF_PUSH_TYPES, type);
}

/** Un dispositivo del usuario con los avisos activados. */
export interface StaffPushDeviceDto {
  id: string;
  /** «Chrome en Android», según lo que dijo el navegador al activarlo. */
  label: string;
  createdAt: string;
  /** Es el dispositivo desde el que se está mirando. */
  current: boolean;
}

export interface StaffPushTestResultDto {
  sent: number;
  failed: number;
}

/** Nombre legible de un navegador a partir de su `User-Agent`. */
export function describePushDevice(userAgent: string | null | undefined): string {
  const ua = userAgent ?? '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /SamsungBrowser/.test(ua)
      ? 'Samsung Internet'
      : /Firefox|FxiOS/.test(ua)
        ? 'Firefox'
        : /Chrome|CriOS/.test(ua)
          ? 'Chrome'
          : /Safari/.test(ua)
            ? 'Safari'
            : null;
  const system = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Mac OS X|Macintosh/.test(ua)
            ? 'Mac'
            : /Linux/.test(ua)
              ? 'Linux'
              : null;
  if (browser && system) return `${browser} en ${system}`;
  return browser ?? system ?? 'Dispositivo';
}

export interface StaffPushStatusDto {
  /** Clave pública VAPID o null si el push no está configurado en la plataforma. */
  publicKey: string | null;
  /** Este dispositivo ya tiene el push activado para el usuario. */
  subscribed: boolean;
}

/**
 * Avisos del panel del super admin que también llegan como push a su móvil u
 * ordenador: los que piden actuar. El resto se quedan en la campana.
 */
export const SUPER_ADMIN_PUSH_TYPES: Record<string, string> = {
  // Seguridad de tu cuenta: personales, no se pueden silenciar.
  'account.new_login': 'Entrada a tu cuenta desde un dispositivo o una IP nuevos',
  'account.password_changed': 'Ha cambiado la contraseña de tu cuenta',
  'account.two_factor_changed': 'Ha cambiado la verificación en dos pasos de tu cuenta',
  'account.recovery_code_used': 'Se ha usado un código de recuperación de tu cuenta',
  'account.access_changed': 'Otra persona ha cambiado el acceso de tu cuenta',
  'team.delicate_action': 'Otra persona del panel ha hecho una acción delicada',
  support_ticket: 'Ticket de soporte nuevo o con respuesta',
  'support_ticket.assigned': 'Te han asignado un ticket de soporte',
  'today.assigned': 'Te han encargado un aviso de «Hoy»',
  'today.summary': 'Tu resumen diario de «Hoy»',
  'approval.requested': 'Soporte pide aprobar una acción',
  'platform_contact.received': 'Mensaje desde el formulario de la web',
  'email.spam_complaint': 'Alguien marcó un correo de TrasterOS como spam',
  'saas_payment.disputed': 'Contracargo de una suscripción',
  'saas_billing.subscription_ended': 'Una suscripción de Stripe ha terminado',
  'saas_billing.duplicate_subscription': 'Un tenant paga dos suscripciones en Stripe',
  'saas_billing.unresolved_webhook': 'Pago de Stripe sin tenant',
  'saas_cancel.requested': 'Un tenant de pago manual pide darse de baja',
  'saas_billing.self_plan_changed': 'Un tenant ha cambiado de plan o lo ha programado',
  'platform_billing.past_due': 'Un tenant tiene la cuota pendiente de pago',
  'platform_dunning.suspended': 'Un tenant se ha suspendido por impago',
  'platform_dunning.no_recipient': 'No hay a quién avisar de un impago',
  'platform_dunning.undelivered': 'Un aviso de impago no ha llegado',
  'platform_dunning.promise_expired': 'Una promesa de pago ha vencido sin pagar',
  'platform_sepa.remittance_prepared': 'Remesa SEPA preparada: súbela al banco',
  'platform_sepa.remittance_unconfirmed': 'Una remesa SEPA sigue sin confirmar',
  'platform_sepa.auto_prepare_failed': 'La remesa SEPA automática no se ha podido preparar',
  'platform_sepa.awaiting_remittance': 'Cuotas domiciliadas esperan remesa',
  'platform_sepa.item_removed': 'Se ha quitado un adeudo de una remesa SEPA',
  'platform_sepa.excluded': 'Un tenant sale de las remesas tras dos devoluciones',
  'platform_sepa.mandate_signed': 'Un tenant ha firmado la domiciliación SEPA',
  'platform_sepa.mandate_cancelled': 'Un tenant ha cancelado su domiciliación SEPA',
  'platform_sepa.cancel_voided': 'Un cobro SEPA anula una baja programada',
  'platform_sepa.creditor_changed': 'Ha cambiado la cuenta de cobro SEPA de la plataforma',
  'platform_sepa.upload_reminder': 'Último día para subir una remesa SEPA al banco',
  'platform_sepa.mandate_expiring': 'Un mandato SEPA sin cobros caduca pronto',
  'platform_redsys.charge_unanswered': 'Un cobro con tarjeta lleva 48 h sin respuesta del banco',
  'platform_redsys.payment_unapplied': 'Un pago con tarjeta cobrado no se ha podido registrar',
  'platform_redsys.notification_review': 'Un aviso del TPV necesita revisión',
  'email.provider_rejected': 'El proveedor de correo rechaza envíos',
  'email.watch': 'Algo del correo saliente necesita arreglo',
  'alerts.channel_failed': 'Un aviso para ti no está llegando por correo o por chat',
  'ai.spend_alert': 'El gasto de IA del mes llega a tu aviso',
  'ai.assistant_failing': 'La IA del asistente ha dejado de responder',
  'alerts.resolved': 'Un problema del que te avisamos se ha resuelto',
  'business.alert': 'Algo importante del negocio',
  'nps.low_score': 'Un propietario ha puesto una nota baja en la encuesta NPS',
  feature_interest: 'Un tenant insiste en una función de pago',
  'security.brute_force': 'Posible ataque de fuerza bruta o IP bloqueada sola',
  'system.attention': 'Una tarea programada o el worker no responden',
  'webhooks.cleanup_failed': 'La limpieza nocturna de webhooks ha fallado',
  'today.attention': 'Algo urgente nuevo en «Hoy»',
  'platform_lead.unattended': 'Un lead nuevo lleva horas sin atender',
  'platform_lead.signed_up': 'Un lead se ha registrado',
  'telegram.bot_rejected': 'Telegram rechaza el bot: no salen los avisos',
  'whatsapp_ai.failing': 'La IA de WhatsApp de la plataforma está fallando',
  'whatsapp_ai.tenant_limit': 'Un negocio llega a su límite de respuestas de WhatsApp',
  'sales.addon_claim': 'Un cliente de un comercial contrata un extra (aprobar comisión)',
  'sales.concept_request': 'Un comercial pide una comisión por un concepto',
  // Avisos personales de cada comercial (solo le llegan a él).
  'sales.signup': 'Alta nueva con tu código',
  'sales.sale': 'Tu cliente ha pagado: venta cerrada',
  'sales.trial_ending': 'A un cliente tuyo le quedan pocos días de prueba',
  'sales.past_due': 'Un cliente tuyo tiene un pago pendiente',
  'sales.offer_opened': 'Han abierto tu propuesta',
  'sales.offer_accepted': 'Han aceptado tu propuesta',
  'sales.feature_interest': 'Un cliente tuyo se interesa por una función',
  'sales.limit_near': 'Un cliente tuyo se acerca al límite de su plan',
  'sales.claim_decided': 'Decisión sobre la comisión de un extra',
  'sales.approval_decided': 'Decisión sobre tu solicitud',
  'sales.lead_released': 'Un prospecto tuyo queda libre por inactividad',
  'sales.assigned': 'Te asignan una cuenta',
  'sales.appointment': 'Te ponen una cita con un cliente',
  'sales.appointment_reminder': 'Recordatorio de una cita',
  'sales.month_closed': 'Tramo o bonus por objetivo del mes',
  'gateway.offline': 'Un gateway de accesos se ha quedado sin conexión',
  'gateway.update_failed': 'Un gateway ha vuelto a la versión anterior',
  'gateway.disk_low': 'A un gateway le queda poco espacio',
  'gateway.maintenance_not_ready': 'Un gateway no levanta el túnel de mantenimiento',
};

export function isSuperAdminPushType(type: string): boolean {
  return Object.prototype.hasOwnProperty.call(SUPER_ADMIN_PUSH_TYPES, type);
}

/** Igual que el del equipo: clave pública y si este dispositivo lo tiene activado. */
export type SuperAdminPushStatusDto = StaffPushStatusDto;
