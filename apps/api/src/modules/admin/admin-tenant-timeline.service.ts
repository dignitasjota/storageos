import { Injectable, NotFoundException } from '@nestjs/common';
import {
  PLATFORM_ADMIN_MESSAGE_KINDS,
  SUPER_ADMIN_AUDIT_PASSIVE_ACTIONS,
  superAdminAuditLabel,
} from '@storageos/shared';

import { CASH_METHOD_WHERE } from '../analytics/business-metrics';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type {
  AdminTimelineItemDto,
  AdminTimelineKind,
  AdminTimelinePageDto,
} from '@storageos/shared';

const eur = (n: unknown) =>
  Number(n ?? 0).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });

/** Textos de las acciones del super admin sobre un tenant. */
const ACTION_LABELS: Record<string, string> = {
  'admin.tenant.updated': 'Datos del tenant editados',
  'admin.tenant.plan_changed': 'Plan cambiado',
  'admin.tenant.suspended': 'Tenant suspendido',
  'admin.tenant.reactivated': 'Tenant reactivado',
  'admin.tenant.trial_extended': 'Prueba ampliada',
  'admin.tenant.trial_ended': 'Prueba finalizada',
  'admin.tenant.billing_exempted': 'Marcado como exento',
  'admin.tenant.billing_unexempted': 'Exención retirada',
  'admin.tenant.billing_mode_changed': 'Modo de cobro cambiado',
  'admin.tenant.switched_to_manual_billing': 'Pasado a pago manual',
  'admin.tenant.saas_payment_manual_created': 'Pago manual registrado',
  'admin.tenant.sepa_mandate_cancelled': 'Mandato SEPA cancelado',
  'admin.tenant.sepa_mandate_document_downloaded': 'PDF del mandato SEPA descargado',
  'admin.tenant.sepa_mandate_evidence_viewed':
    'Prueba del mandato SEPA descargada (tenant anonimizado)',
  'admin.platform_sepa.item_removed': 'Adeudo SEPA quitado de una remesa',
  'admin.platform_sepa.tenant_reincluded': 'Vuelve a entrar en las remesas SEPA',
  'admin.platform_redsys.charge_resolved_paid': 'Cobro con tarjeta sin respuesta: se cobró',
  'admin.platform_redsys.charge_resolved_failed': 'Cobro con tarjeta sin respuesta: no se cobró',
  'admin.tenant.features_changed': 'Funciones cambiadas',
  'admin.tenant.notes_updated': 'Notas y valor actualizados',
  'admin.tenant.retention_playbook': 'Playbook de retención lanzado',
  'admin.tenant.custom_domain_verified': 'Dominio propio activado',
  'admin.tenant.custom_domain_revoked': 'Dominio propio desactivado',
  'admin.tenant.data_exported': 'Datos exportados',
  'admin.tenant.anonymized': 'Tenant anonimizado',
  'admin.tenant.anonymized_without_export': 'Anonimizado sin exportación reciente',
  'admin.tenant.cancelled': 'Dado de baja',
  'admin.tenant.cancel_scheduled': 'Baja programada',
  'admin.tenant.cancel_undone': 'Baja deshecha',
  'admin.tenant.anonymize_scheduled': 'Anonimización programada',
  'admin.tenant.anonymize_cancelled': 'Anonimización cancelada',
  'admin.tenant.consistency_fixed': 'Incoherencia de la suscripción corregida',
  'admin.tenant.saas_payment_voided': 'Pago manual anulado',
  'admin.saas_addon.updated': 'Extra editado',
  'admin.user.email_changed': 'Email de un usuario cambiado',
  'admin.user.ownership_transferred': 'Propiedad traspasada',
  'admin.tenant.whatsapp_ai_changed': 'IA de WhatsApp cambiada',
  'admin.tenant.ai_limit_changed': 'Asistente IA: límite o clave cambiados',
  'admin.tenant.operational_data_reset': 'Datos de prueba vaciados',
  'admin.tenant.quote_sent': 'Presupuesto enviado',
  'admin.approval.requested': 'Aprobación pedida por soporte',
  'admin.impersonation.revoked': 'Impersonación revocada',
  'admin.platform_sepa.item_bounced': 'Adeudo SEPA devuelto',
  'admin.saas_addon.trial_started': 'Prueba de un extra activada',
  'admin.saas_addon.assigned': 'Extra asignado',
  'admin.saas_addon.removed': 'Extra quitado',
  'admin.saas_addon.suspended': 'Extra suspendido',
  'admin.saas_addon.reactivated': 'Extra reactivado',
  'admin.saas_addon.billing_mode_changed': 'Cobro de un extra cambiado',
  'admin.saas_addon.charged': 'Cobro de un extra registrado',
  'admin.saas_addon.proposed': 'Extra propuesto',
  'admin.tenant.created': 'Alta manual del tenant',
  'admin.tenant.saas_payments_synced': 'Pagos sincronizados con Stripe',
  'admin.tenant.risk_snoozed': 'Ignorado en «En riesgo»',
  'admin.tenant.risk_unsnoozed': 'Vuelve a «En riesgo»',
  'admin.tenant.followup_updated': 'Seguimiento actualizado',
  'admin.tenant.followup_deleted': 'Seguimiento borrado',
  'admin.tenant.ai_usage_changed': 'Asistente IA: límite o modo cambiados',
  'admin.tenant.addon_offer_sent': 'Extra ofrecido',
  'admin.approval.approved': 'Aprobación concedida',
  'admin.approval.rejected': 'Aprobación rechazada',
  'admin.user.verification_resent': 'Verificación reenviada a un usuario',
  'admin.user.email_verified_manually': 'Cuenta de un usuario activada a mano',
  'admin.user.password_reset_sent': 'Enlace de contraseña enviado a un usuario',
  'admin.user.sessions_revoked': 'Sesiones de un usuario cerradas',
  'admin.user.session_revoked': 'Sesión de un usuario cerrada',
  'admin.user.2fa_disabled': 'Verificación en dos pasos quitada a un usuario',
  'admin.user.deactivated': 'Usuario desactivado',
  'admin.user.reactivated': 'Usuario reactivado',
  'admin.sales.addon_claim_created': 'Comercial: extra vendido anotado',
  'admin.sales.addon_claim_approved': 'Comercial: extra vendido aprobado',
  'admin.sales.addon_claim_rejected': 'Comercial: extra vendido rechazado',
  'admin.platform_invoice.issued': 'Factura de suscripción emitida',
  'admin.platform_invoice.rectified': 'Factura de suscripción rectificada',
  'admin.platform_invoice.resent': 'Factura de suscripción reenviada',
  'admin.invoice.aeat_resent': 'Factura reenviada a la AEAT',
  'admin.invoice.aeat_refreshed': 'Estado de una factura consultado en la AEAT',
  'admin.tenant.custom_domain_dns_checked': 'DNS del dominio propio comprobado',
  'admin.tenant.followups_bulk_created': 'Seguimiento creado en lote',
  'admin.tenant.quote_status_changed': 'Estado del presupuesto cambiado',
  'admin.sales.account_assigned': 'Comercial asignado',
  'admin.sales.account_unassigned': 'Comercial quitado',
  'admin.sales.portfolio_reassigned': 'Cartera del comercial reasignada',
  'admin.sales.appointment_created': 'Cita comercial creada',
  'admin.sales.demo_created': 'Demo preparada',
  'admin.sales.demo_portal_opened': 'Demo abierta',
  'admin.sales.commission_item_created': 'Comisión anotada',
  'admin.sales.commission_item_approved': 'Comisión aprobada',
  'admin.sales.commission_item_rejected': 'Comisión rechazada',
};

/** Acciones que ya salen por su propio origen (no se duplican). */
/** Lo que hace el tenant con sus extras desde su panel (registro del tenant). */
const SELF_ADDON_LABELS: Record<string, string> = {
  'saas_billing.addon_assigned': 'Contrata un extra desde su panel',
  'saas_billing.addon_removed': 'Cancela un extra desde su panel',
  'saas_billing.addon_trial_started': 'Activa la prueba gratis de un extra',
};

const SKIP_ACTIONS = new Set([
  'admin.tenant.impersonate',
  'admin.impersonation.started',
  'admin.tenant.interaction_created',
  'admin.tenant.interaction_deleted',
  'admin.tenant.followup_created',
  'admin.tenant.email_sent',
  // Mirar o intentar no es hacer algo sobre el tenant (sale en el Registro).
  ...SUPER_ADMIN_AUDIT_PASSIVE_ACTIONS,
]);

const NEGATIVE_ACTIONS = new Set([
  'admin.tenant.suspended',
  'admin.tenant.anonymized',
  'admin.tenant.cancelled',
  'admin.tenant.cancel_scheduled',
  'admin.tenant.anonymize_scheduled',
  'admin.tenant.saas_payment_voided',
  'admin.tenant.operational_data_reset',
  'admin.platform_sepa.item_bounced',
]);

/** Una acción sin texto propio: la última parte, legible («plan_changed» → «Plan changed»). */
/** El mismo nombre que en el Registro de acciones. */
function fallbackLabel(action: string): string {
  return superAdminAuditLabel(action);
}

const INTERACTION_LABELS: Record<string, string> = {
  note: 'Nota',
  call: 'Llamada',
  email: 'Email',
  meeting: 'Reunión',
  whatsapp: 'WhatsApp',
  support: 'Ticket de soporte',
  other: 'Conversación',
};

/** Texto comparable: minúsculas y sin tildes. */
function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

const LIFECYCLE_LABELS: Record<string, string> = {
  welcome: 'Correo de bienvenida',
  trial_t7: 'Aviso: la prueba termina en 7 días',
  trial_t3: 'Aviso: la prueba termina en 3 días',
  trial_t1: 'Aviso: la prueba termina mañana',
  trial_ended: 'Aviso: la prueba ha terminado',
  past_due: 'Aviso de pago pendiente',
  free_plan_notice: 'Aviso: el plan gratuito pasa a Basic',
  free_plan_ended: 'Aviso: la cuenta ha pasado a Basic',
  activation_facility: 'Ayuda para arrancar: crear el primer local',
  activation_customer: 'Ayuda para arrancar: traer a los inquilinos',
  activation_invoice: 'Ayuda para arrancar: la primera factura',
  suspension_d0: 'Aviso: cuenta suspendida',
  suspension_d7: 'Aviso: cuenta suspendida desde hace 7 días',
  suspension_d14: 'Aviso: mañana la web deja de verse',
  verify_reminder_1: 'Recordatorio: activa tu cuenta',
  verify_reminder_2: 'Último recordatorio: activa tu cuenta',
};

/** Etiqueta de un tipo de correo automático (las claves llevan «:<fecha>» tras el tipo). */
function lifecycleLabel(type: string): string {
  const base = type.split(':')[0] ?? type;
  if (LIFECYCLE_LABELS[base]) return LIFECYCLE_LABELS[base];
  if (base.startsWith('addon_offer')) return 'Propuesta de un extra';
  if (base.startsWith('quote_offer_notice')) return 'Aviso sobre una propuesta';
  if (base.startsWith('quote_offer')) return 'Propuesta de cuota';
  if (base.startsWith('feature_trial')) return 'Aviso de la prueba de un extra';
  return `Correo automático (${base})`;
}

/**
 * Historial unificado de un tenant para el panel admin: conversaciones,
 * acciones del super admin, impersonaciones, pagos y facturas de la
 * suscripción, tickets, correos de la plataforma y seguimientos. Cada origen
 * aporta como mucho `limit` eventos anteriores a `before`; se mezclan,
 * ordenan y se corta (paginación por fecha).
 */
@Injectable()
export class AdminTenantTimelineService {
  constructor(private readonly admin: PrismaAdminService) {}

  /**
   * Página del historial. Con `q` (texto), `from`/`to` (fechas) o `actorId`
   * (super admin) filtra: las fechas y el autor en la consulta de cada origen y
   * el texto sobre lo cargado, pidiendo más hasta llenar la página. La primera
   * página trae además la nota fijada.
   */
  async page(
    tenantId: string,
    args: {
      before?: Date;
      beforeId?: string;
      limit?: number;
      kinds?: AdminTimelineKind[];
      q?: string;
      from?: Date;
      to?: Date;
      actorId?: string;
    },
  ): Promise<AdminTimelinePageDto> {
    const exists = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!exists) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    const limit = Math.min(Math.max(args.limit ?? 40, 1), 100);
    const pinnedRow =
      args.before || args.beforeId
        ? null
        : await this.admin.tenantInteraction.findFirst({
            where: { tenantId, pinnedAt: { not: null } },
            orderBy: { pinnedAt: 'desc' },
            include: { superAdmin: { select: { fullName: true } } },
          });
    const pinned = pinnedRow
      ? {
          id: `interaction:${pinnedRow.id}`,
          kind: 'interaction' as const,
          at: pinnedRow.occurredAt.toISOString(),
          title: INTERACTION_LABELS[pinnedRow.type] ?? 'Conversación',
          detail: pinnedRow.content,
          actor: pinnedRow.superAdmin?.fullName ?? null,
          link: pinnedRow.link,
          tone: 'neutral' as const,
          pinned: true,
        }
      : null;
    // «Hasta» incluye todo ese día.
    const to = args.to ? new Date(args.to.getTime() + 86_400_000) : undefined;
    let before = args.before ?? new Date(Date.now() + 60_000);
    if (to && to < before) before = to;
    const needle = normalizeText(args.q ?? '');
    if (!needle) {
      const res = await this.rawPage(tenantId, { ...args, before, limit });
      return { ...res, pinned: res.items.length || pinned ? pinned : null };
    }
    // Con texto: se cargan páginas hasta reunir `limit` coincidencias.
    const found: AdminTimelineItemDto[] = [];
    let cursor: { before: Date; beforeId?: string } = {
      before,
      ...(args.beforeId ? { beforeId: args.beforeId } : {}),
    };
    let next: string | null = null;
    for (let round = 0; round < 10; round++) {
      const res = await this.rawPage(tenantId, { ...args, ...cursor, limit: 100 });
      for (const item of res.items) {
        const hay = normalizeText(`${item.title} ${item.detail ?? ''} ${item.actor ?? ''}`);
        if (hay.includes(needle)) found.push(item);
        if (found.length >= limit) {
          next = `${item.at}|${item.id}`;
          break;
        }
      }
      if (found.length >= limit || !res.nextBefore) {
        if (found.length < limit) next = null;
        break;
      }
      const [at, id] = res.nextBefore.split('|');
      cursor = { before: new Date(at!), ...(id ? { beforeId: id } : {}) };
      next = res.nextBefore;
    }
    return { items: found, nextBefore: next, pinned };
  }

  private async rawPage(
    tenantId: string,
    args: {
      before: Date;
      beforeId?: string;
      limit: number;
      kinds?: AdminTimelineKind[];
      from?: Date;
      actorId?: string;
    },
  ): Promise<AdminTimelinePageDto> {
    const limit = args.limit;
    const before = args.before;
    const actorId = args.actorId;
    // Con un autor, solo lo que hace un super admin.
    const authored = new Set<AdminTimelineKind>([
      'interaction',
      'admin_action',
      'impersonation',
      'followup',
    ]);
    const want = (k: AdminTimelineKind) =>
      (!args.kinds?.length || args.kinds.includes(k)) && (!actorId || authored.has(k));
    // Con el id del último visto, los empatados a la misma hora se separan por
    // id (no se pierde ni se repite ninguno al cargar más).
    const lt = {
      ...(args.beforeId ? { lte: before } : { lt: before }),
      ...(args.from ? { gte: args.from } : {}),
    };
    const by = actorId ? { superAdminId: actorId } : {};
    const fromSql = args.from ?? new Date(0);
    const take = limit;
    const none = Promise.resolve([] as AdminTimelineItemDto[]);

    const sources: Promise<AdminTimelineItemDto[]>[] = [
      want('interaction')
        ? this.admin.tenantInteraction
            .findMany({
              where: {
                tenantId,
                occurredAt: lt,
                ...by,
                // El ticket ya sale con su propio evento.
                ...(want('ticket') ? { NOT: { type: 'support' } } : {}),
              },
              orderBy: { occurredAt: 'desc' },
              take,
              include: { superAdmin: { select: { fullName: true } } },
            })
            .then((rows) =>
              rows.map((r) => ({
                id: `interaction:${r.id}`,
                kind: 'interaction' as const,
                at: r.occurredAt.toISOString(),
                title: INTERACTION_LABELS[r.type] ?? 'Conversación',
                detail: r.content,
                actor: r.superAdmin?.fullName ?? null,
                link: r.link,
                tone: 'neutral' as const,
                ...(r.pinnedAt ? { pinned: true } : {}),
              })),
            )
        : none,
      want('admin_action')
        ? this.admin.superAdminAuditLog
            .findMany({
              where: {
                targetTenantId: tenantId,
                occurredAt: lt,
                ...by,
                action: { notIn: [...SKIP_ACTIONS] },
              },
              orderBy: { occurredAt: 'desc' },
              take,
              include: { superAdmin: { select: { fullName: true } } },
            })
            .then((rows) =>
              rows.map((r) => {
                const changes = (r.changes ?? {}) as Record<string, unknown>;
                const reason = typeof changes.reason === 'string' ? changes.reason : null;
                return {
                  id: `admin_action:${r.id}`,
                  kind: 'admin_action' as const,
                  at: r.occurredAt.toISOString(),
                  title: ACTION_LABELS[r.action] ?? fallbackLabel(r.action),
                  detail: reason,
                  actor: r.superAdmin?.fullName ?? null,
                  link: null,
                  tone: NEGATIVE_ACTIONS.has(r.action)
                    ? ('negative' as const)
                    : ('neutral' as const),
                };
              }),
            )
        : none,
      // Lo que el propio tenant contrata, prueba o cancela desde su panel.
      want('admin_action') && !actorId
        ? this.admin.auditLog
            .findMany({
              where: {
                tenantId,
                occurredAt: lt,
                action: { in: Object.keys(SELF_ADDON_LABELS) },
              },
              orderBy: { occurredAt: 'desc' },
              take,
              include: { user: { select: { fullName: true } } },
            })
            .then((rows) =>
              rows.map((r) => {
                const changes = (r.changes ?? {}) as Record<string, unknown>;
                const name = typeof changes.addonName === 'string' ? changes.addonName : null;
                return {
                  id: `self_addon:${r.id}`,
                  kind: 'admin_action' as const,
                  at: r.occurredAt.toISOString(),
                  title: SELF_ADDON_LABELS[r.action] ?? fallbackLabel(r.action),
                  detail: name,
                  actor: r.user?.fullName ?? null,
                  link: null,
                  tone: 'neutral' as const,
                };
              }),
            )
        : none,
      want('impersonation')
        ? this.admin.impersonationLog
            .findMany({
              where: { tenantId, createdAt: lt, ...by },
              orderBy: { createdAt: 'desc' },
              take,
              include: { superAdmin: { select: { fullName: true } } },
            })
            .then((rows) =>
              rows.map((r) => ({
                id: `impersonation:${r.id}`,
                kind: 'impersonation' as const,
                at: r.createdAt.toISOString(),
                title: r.revokedAt ? 'Impersonación (revocada)' : 'Impersonación',
                detail: r.reason,
                actor: r.superAdmin.fullName,
                link: '/admin/impersonation',
                tone: 'warning' as const,
              })),
            )
        : none,
      want('payment')
        ? // Se pagina por la misma fecha que se enseña (la del pago o, si no se
          // cobró, la del alta): un pago manual con fecha anterior no se pierde
          // ni se repite al cargar más.
          this.admin.$queryRaw<{ id: string }[]>`
            SELECT id FROM tenant_subscription_payments
            WHERE tenant_id = ${tenantId}::uuid AND COALESCE(paid_at, created_at) <= ${before}
              AND COALESCE(paid_at, created_at) >= ${fromSql}
            ORDER BY COALESCE(paid_at, created_at) DESC
            LIMIT ${take}`
            .then((ids) =>
              ids.length
                ? this.admin.tenantSubscriptionPayment.findMany({
                    where: { id: { in: ids.map((r) => r.id) } },
                  })
                : [],
            )
            .then((rows) =>
              rows.map((r) => {
                const failed = r.status === 'failed';
                const refunded = Number(r.refundedAmount) > 0;
                return {
                  id: `payment:${r.id}`,
                  kind: 'payment' as const,
                  at: (r.paidAt ?? r.createdAt).toISOString(),
                  title: failed
                    ? `Cobro fallido · ${eur(r.amount)}`
                    : refunded
                      ? `Pago de ${eur(r.amount)} (devuelto ${eur(r.refundedAmount)})`
                      : `Pago de ${eur(r.amount)}`,
                  detail:
                    [r.description ?? r.planName, r.provider].filter(Boolean).join(' · ') || null,
                  actor: null,
                  link: null,
                  tone: failed || refunded ? ('negative' as const) : ('positive' as const),
                };
              }),
            )
        : none,
      want('invoice')
        ? this.admin.platformInvoice
            .findMany({
              where: { tenantId, issuedAt: lt },
              orderBy: { issuedAt: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((r) => ({
                id: `invoice:${r.id}`,
                kind: 'invoice' as const,
                at: r.issuedAt.toISOString(),
                title: `${r.invoiceType.startsWith('R') ? 'Rectificativa' : 'Factura'} ${r.fullNumber} · ${eur(r.total)}`,
                detail: r.concept ?? (r.planName ? `Suscripción ${r.planName}` : null),
                actor: null,
                link: null,
                tone: 'neutral' as const,
              })),
            )
        : none,
      want('ticket')
        ? this.admin.supportTicket
            .findMany({
              where: { tenantId, createdAt: lt },
              orderBy: { createdAt: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((r) => ({
                id: `ticket:${r.id}`,
                kind: 'ticket' as const,
                at: r.createdAt.toISOString(),
                title: `Ticket: ${r.subject}`,
                detail: r.status === 'resolved' || r.status === 'closed' ? 'Resuelto' : 'Abierto',
                actor: null,
                link: `/admin/support/${r.id}`,
                tone:
                  r.status === 'resolved' || r.status === 'closed'
                    ? ('neutral' as const)
                    : ('warning' as const),
              })),
            )
        : none,
      want('email')
        ? Promise.all([
            this.admin.platformEmailLog.findMany({
              // Los emails del admin ya salen como conversación.
              // (anuncios, retención, encuestas y propuestas incluidos, que antes
              // compartían tipo con ellos). Los correos sin tipo sí salen.
              where: {
                tenantId,
                createdAt: lt,
                OR: [{ kind: null }, { kind: { notIn: [...PLATFORM_ADMIN_MESSAGE_KINDS] } }],
              },
              orderBy: { createdAt: 'desc' },
              take,
            }),
            this.admin.tenantLifecycleEmail.findMany({
              where: { tenantId, sentAt: lt },
              orderBy: { sentAt: 'desc' },
              take,
            }),
          ]).then(([logs, lifecycle]) => [
            ...logs.map((r) => ({
              id: `email:${r.id}`,
              kind: 'email' as const,
              at: r.createdAt.toISOString(),
              title: `Correo: ${r.subject}`,
              detail:
                r.status === 'bounced' || r.status === 'failed' || r.status === 'suppressed'
                  ? `No entregado a ${r.recipient}`
                  : r.recipient,
              actor: null,
              link: null,
              tone:
                r.status === 'bounced' || r.status === 'failed' || r.status === 'suppressed'
                  ? ('negative' as const)
                  : ('neutral' as const),
            })),
            // El envío ya sale arriba como «Correo: …»: la fila de «ya enviado» solo
            // se enseña si no hay envío registrado cerca (así no sale dos veces).
            ...lifecycle
              .filter(
                (r) =>
                  !logs.some(
                    (l) =>
                      l.kind != null &&
                      Math.abs(l.createdAt.getTime() - r.sentAt.getTime()) < 30 * 60_000,
                  ),
              )
              .map((r) => ({
                id: `lifecycle:${r.id}`,
                kind: 'email' as const,
                at: r.sentAt.toISOString(),
                title: lifecycleLabel(r.type),
                detail: null,
                actor: null,
                link: null,
                tone: 'neutral' as const,
              })),
          ])
        : none,
      want('followup')
        ? this.admin.tenantFollowup
            .findMany({
              where: { tenantId, createdAt: lt, ...by },
              orderBy: { createdAt: 'desc' },
              take,
              include: { superAdmin: { select: { fullName: true } } },
            })
            .then((rows) =>
              rows.map((r) => ({
                id: `followup:${r.id}`,
                kind: 'followup' as const,
                at: r.createdAt.toISOString(),
                title: `Seguimiento: ${r.title}`,
                detail:
                  r.status === 'done'
                    ? 'Hecho'
                    : `Para el ${r.dueDate.toISOString().slice(0, 10).split('-').reverse().join('/')}`,
                actor: r.superAdmin?.fullName ?? null,
                link: null,
                tone: 'neutral' as const,
              })),
            )
        : none,
    ];

    if (want('milestone')) {
      sources.push(
        this.milestones(tenantId, before).then((items) =>
          args.from ? items.filter((i) => i.at >= args.from!.toISOString()) : items,
        ),
      );
    }

    const results = await Promise.all(sources);
    const beforeIso = before.toISOString();
    const all = results
      .flat()
      // Lo anterior al cursor: antes de esa hora o, a la misma, con id menor.
      .filter((i) =>
        args.beforeId ? i.at < beforeIso || (i.at === beforeIso && i.id < args.beforeId) : true,
      )
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1));
    const items = all.slice(0, limit);
    // Hay más si se ha cortado o si algún origen llegó a su tope de filas.
    const more = all.length > limit || results.some((r) => r.length >= take);
    const last = items[items.length - 1];
    const nextBefore = more && last ? `${last.at}|${last.id}` : null;
    return { items, nextBefore };
  }

  /**
   * Hitos del propio tenant (alta, primer local, primer trastero, primer
   * inquilino, primer contrato firmado, primera factura, primer cobro a un
   * inquilino, certificado de la AEAT, dominio propio): su recorrido completo.
   */
  private async milestones(tenantId: string, before: Date): Promise<AdminTimelineItemDto[]> {
    const signup = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { createdAt: true },
    });
    const since = signup?.createdAt ?? new Date(0);
    const [tenant, facility, unit, customer, contract, invoice, payment, cert, owner] =
      await Promise.all([
        this.admin.tenant.findUnique({
          where: { id: tenantId },
          select: { createdAt: true, customDomain: true, customDomainVerifiedAt: true },
        }),
        this.admin.facility.aggregate({ where: { tenantId }, _min: { createdAt: true } }),
        this.admin.unit.aggregate({ where: { tenantId }, _min: { createdAt: true } }),
        // Sin el inquilino de prueba de la puesta en marcha.
        this.admin.customer.aggregate({
          where: { tenantId, isTest: false },
          _min: { createdAt: true },
        }),
        // Un contrato importado lleva la firma original (anterior al alta): no
        // es su primer contrato en TrasterOS.
        this.admin.contract.aggregate({
          where: {
            tenantId,
            deletedAt: null,
            customer: { isTest: false },
            signedAt: { gte: since },
          },
          _min: { signedAt: true },
        }),
        // La hora real de emisión (la fecha de la factura es un día sin hora).
        this.admin.invoice.aggregate({
          where: { tenantId, kind: 'invoice', status: { notIn: ['draft', 'cancelled'] } },
          _min: { createdAt: true },
        }),
        // Un cobro real: sin fianzas aplicadas ni compensaciones ni el de prueba.
        this.admin.payment.aggregate({
          where: {
            tenantId,
            status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
            methodType: CASH_METHOD_WHERE,
            invoice: { kind: 'invoice' },
            customer: { isTest: false },
          },
          _min: { paidAt: true },
        }),
        this.admin.tenantAeatCredential.aggregate({
          where: { tenantId, ownerId: null },
          _min: { uploadedAt: true },
        }),
        this.admin.user.findFirst({
          where: { tenantId, role: 'owner', emailVerifiedAt: { not: null } },
          orderBy: { emailVerifiedAt: 'asc' },
          select: { emailVerifiedAt: true },
        }),
      ]);
    const raw: [string, string, Date | null | undefined][] = [
      ['signup', 'Alta en TrasterOS', tenant?.createdAt],
      [
        'verified',
        'Se activó la cuenta',
        // Nunca antes del alta (una cuenta creada a mano nace ya activada).
        owner?.emailVerifiedAt && tenant?.createdAt && owner.emailVerifiedAt < tenant.createdAt
          ? tenant.createdAt
          : owner?.emailVerifiedAt,
      ],
      ['facility', 'Primer local creado', facility._min.createdAt],
      ['unit', 'Primer trastero creado', unit._min.createdAt],
      ['customer', 'Primer inquilino', customer._min.createdAt],
      ['contract', 'Primer contrato firmado', contract._min.signedAt],
      ['invoice', 'Primera factura emitida', invoice._min.createdAt],
      ['payment', 'Primer cobro a un inquilino', payment._min.paidAt],
      ['aeat', 'Certificado de la AEAT subido', cert._min?.uploadedAt],
      [
        'domain',
        `Dominio propio activo (${tenant?.customDomain ?? ''})`,
        tenant?.customDomainVerifiedAt,
      ],
    ];
    return raw
      .filter((r): r is [string, string, Date] => !!r[2] && r[2] <= before)
      .map(([key, title, at]) => ({
        id: `milestone:${key}`,
        kind: 'milestone' as const,
        at: at.toISOString(),
        title,
        detail: null,
        actor: null,
        link: null,
        tone: 'positive' as const,
      }));
  }
}
