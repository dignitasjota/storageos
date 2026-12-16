import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import {
  resolveStaffEmailSettings,
  resolveUserEmailNotices,
  STAFF_EMAIL_KINDS,
  type MyEmailNoticesDto,
  type StaffEmailKind,
  type StaffEmailSettingsDto,
  type UpdateStaffEmailSettingsInput,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { customerVisibilityFacilities } from '../../common/customer-scope';
import {
  optInPlatformNews,
  optOutPlatformNews,
  platformNewsOptOutOf,
} from '../../common/marketing/platform-news-opt-out';
import { AuditService } from '../auth/audit.service';
import {
  DOMAIN_EVENTS,
  type BookingCreatedPayload,
  type CustomerMessagePayload,
  type DomainEventPayload,
  type FacilityPreOpeningOpenedPayload,
} from '../automations/domain-events';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import { escapeHtml } from './customer-emails.templates';

import type { Env } from '../../config/env.schema';
import type { Prisma, UserRole } from '@storageos/database';

/** Leads que llegan solos desde fuera (no los que da de alta el staff). */
const PUBLIC_LEAD_SOURCES = new Set(['web', 'widget', 'web_chat', 'landing', 'blog']);

interface StaffMessage {
  subject: string;
  lines: string[];
  /** Ruta del panel (se prefija con WEB_BASE_URL). */
  path: string;
  cta: string;
  /**
   * Local del aviso: solo lo reciben quienes ven todos los locales y quienes
   * tienen ese local asignado. Null = de toda la empresa.
   */
  facilityId: string | null;
  /** Varios locales: lo reciben quienes tienen alguno (manda sobre `facilityId`). */
  facilityIds?: string[];
  /** Solo para estos roles (p. ej. lo que gestiona solo el propietario). */
  roles?: string[];
  /**
   * Inquilino o contacto que nombra el aviso: queda en el historial de
   * correos para vaciarlo si se le anonimiza.
   */
  customerId?: string | null;
  leadId?: string | null;
}

/**
 * Avisos por email al equipo del tenant (propietarios y gestores) de lo que
 * pasa sin que estén delante: contacto desde la web, reserva online, baja o
 * incidencia del inquilino. Hasta ahora solo había aviso dentro de la app; si
 * nadie entraba, no se enteraban. Activados por defecto; se apagan en
 * Ajustes → Correo. Salen con el remitente de la plataforma (es la plataforma
 * avisando al tenant) por la cola `email`.
 */
@Injectable()
export class StaffEmailsService {
  private readonly logger = new Logger(StaffEmailsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
  ) {}

  async getSettings(tenantId: string): Promise<StaffEmailSettingsDto> {
    const t = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { staffEmailSettings: true },
    });
    return resolveStaffEmailSettings(t?.staffEmailSettings);
  }

  async updateSettings(
    tenantId: string,
    userId: string,
    input: UpdateStaffEmailSettingsInput,
  ): Promise<StaffEmailSettingsDto> {
    const next: StaffEmailSettingsDto = { ...(await this.getSettings(tenantId)) };
    for (const [k, v] of Object.entries(input)) {
      if (typeof v === 'boolean') next[k as StaffEmailKind] = v;
    }
    const stored = Object.fromEntries(
      Object.entries(next)
        .filter(([, on]) => !on)
        .map(([k]) => [k, false]),
    );
    await this.admin.tenant.update({
      where: { id: tenantId },
      data: { staffEmailSettings: stored as Prisma.InputJsonValue },
    });
    await this.audit.write({
      tenantId,
      userId,
      action: 'tenant.staff_emails.settings_changed',
      entityType: 'Tenant',
      entityId: tenantId,
      changes: input,
    });
    return next;
  }

  @OnEvent(DOMAIN_EVENTS.lead_created, { async: true, promisify: true })
  async onLeadCreated(p: DomainEventPayload): Promise<void> {
    await this.safe('new_lead', p.tenantId, async () => {
      const lead = await this.admin.lead.findFirst({
        where: { id: p.entityId, tenantId: p.tenantId },
        select: {
          source: true,
          firstName: true,
          lastName: true,
          companyName: true,
          email: true,
          phone: true,
          message: true,
          preferredFacilityId: true,
        },
      });
      if (!lead || !PUBLIC_LEAD_SOURCES.has(lead.source)) return;
      const name =
        lead.companyName ?? ([lead.firstName, lead.lastName].filter(Boolean).join(' ') || '—');
      await this.notify(p.tenantId, 'new_lead', {
        subject: `Nuevo contacto desde tu web: ${name}`,
        lines: [
          `Nombre: ${name}`,
          lead.email ? `Email: ${lead.email}` : '',
          lead.phone ? `Teléfono: ${lead.phone}` : '',
          lead.message ? `Mensaje: ${lead.message}` : '',
        ],
        path: '/leads',
        cta: 'Ver contactos',
        facilityId: lead.preferredFacilityId,
        leadId: p.entityId,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.booking_created, { async: true, promisify: true })
  async onBookingCreated(p: BookingCreatedPayload): Promise<void> {
    await this.safe('new_booking', p.tenantId, async () => {
      const c = await this.contract(p.tenantId, p.contractId);
      if (!c) return;
      await this.notify(p.tenantId, 'new_booking', {
        subject: `${p.channel === 'portal' ? 'Contratación desde el área de clientes' : 'Reserva online'}: trastero ${c.unit.code} (${c.unit.facility.name})`,
        lines: [
          `Cliente: ${customerName(c.customer)}`,
          c.customer.email ? `Email: ${c.customer.email}` : '',
          c.customer.phone ? `Teléfono: ${c.customer.phone}` : '',
          c.preOpening && !c.preOpeningStartedAt
            ? `Reserva antes de la apertura: empieza el día que abra el local${c.preOpeningDateConfirmed ? ` (${day(c.startDate)})` : ' (sin fecha aún)'} · Cuota: ${eur(Number(c.priceMonthly))}/mes`
            : `Inicio: ${day(c.startDate)} · Cuota: ${eur(Number(c.priceMonthly))}/mes`,
          `Queda pendiente de que firme y pague; si no lo hace en ${p.channel === 'portal' ? 'plazo' : '72 h'}, el trastero se libera solo.`,
        ],
        path: `/contracts/${c.id}`,
        cta: 'Ver el contrato',
        facilityId: c.unit.facilityId,
        customerId: c.customerId,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.facility_pre_opening_opened, { async: true, promisify: true })
  async onFacilityOpened(p: FacilityPreOpeningOpenedPayload): Promise<void> {
    await this.safe('facility_opened', p.tenantId, async () => {
      const facility = await this.admin.facility.findFirst({
        where: { id: p.facilityId, tenantId: p.tenantId },
        select: { name: true },
      });
      if (!facility) return;
      const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
      await this.notify(p.tenantId, 'facility_opened', {
        subject: `${facility.name} abre hoy: ${plural(p.started, 'reserva empieza', 'reservas empiezan')}`,
        lines: [
          `Hoy empieza el alquiler de ${plural(p.started, 'reserva anticipada', 'reservas anticipadas')}. Quien la ha pagado recibe su código de acceso.`,
          p.unpaid > 0
            ? `${plural(p.unpaid, 'reserva sigue', 'reservas siguen')} sin la primera mensualidad pagada: no tendrán acceso hasta que paguen.`
            : '',
          p.cashDepositsPending > 0
            ? `${plural(p.cashDepositsPending, 'fianza', 'fianzas')} en efectivo por cobrar en el local.`
            : '',
          p.reassigned > 0
            ? `${plural(p.reassigned, 'trastero estaba', 'trasteros estaban')} fuera de servicio y se ha asignado otro libre del mismo tipo y precio.`
            : '',
          p.unitProblems > 0
            ? `${plural(p.unitProblems, 'reserva tiene', 'reservas tienen')} el trastero fuera de servicio sin otro igual libre: asígnales uno desde el contrato.`
            : '',
          p.unsigned > 0
            ? `${plural(p.unsigned, 'reserva sin firmar pasa', 'reservas sin firmar pasan')} a ser un alta normal desde hoy.`
            : '',
        ],
        path: '/contracts',
        cta: 'Ver los contratos',
        facilityId: p.facilityId,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.contract_move_out_requested, { async: true, promisify: true })
  async onMoveOutRequested(p: DomainEventPayload): Promise<void> {
    await this.safe('move_out_requested', p.tenantId, async () => {
      const c = await this.contract(p.tenantId, p.entityId);
      if (!c) return;
      await this.notify(p.tenantId, 'move_out_requested', {
        subject: `Baja solicitada: trastero ${c.unit.code} (${c.unit.facility.name})`,
        lines: [
          `Inquilino: ${customerName(c.customer)}`,
          `Contrato: ${c.contractNumber}`,
          c.endDate ? `Fecha de baja: ${day(c.endDate)}` : '',
        ],
        path: `/contracts/${c.id}`,
        cta: 'Ver el contrato',
        facilityId: c.unit.facilityId,
        customerId: c.customerId,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.incident_created, { async: true, promisify: true })
  async onIncidentCreated(p: DomainEventPayload): Promise<void> {
    await this.safe('portal_incident', p.tenantId, async () => {
      const inc = await this.admin.incident.findFirst({
        where: { id: p.entityId, tenantId: p.tenantId },
        select: {
          title: true,
          description: true,
          reportedByUserId: true,
          customerId: true,
          customer: {
            select: {
              firstName: true,
              lastName: true,
              companyName: true,
              customerType: true,
              email: true,
              phone: true,
            },
          },
          facilityId: true,
          facility: { select: { name: true } },
        },
      });
      // Solo las que reporta el inquilino desde su área de clientes.
      if (!inc || inc.reportedByUserId || !inc.customer) return;
      await this.notify(p.tenantId, 'portal_incident', {
        subject: `Incidencia de un inquilino: ${inc.title}`,
        lines: [
          `Inquilino: ${customerName(inc.customer)}`,
          inc.facility ? `Local: ${inc.facility.name}` : '',
          inc.description ? `Detalle: ${inc.description}` : '',
        ],
        path: '/incidents',
        cta: 'Ver incidencias',
        facilityId: inc.facilityId,
        customerId: inc.customerId,
      });
    });
  }

  /**
   * Un inquilino escribe en «Mensajes» (portal, WhatsApp o email), o su mensaje
   * sigue sin respuesta. Cada cuánto avisar lo decide quien emite.
   */
  @OnEvent(DOMAIN_EVENTS.customer_message_from_customer, { async: true, promisify: true })
  async onCustomerMessage(p: CustomerMessagePayload): Promise<void> {
    await this.safe('customer_message', p.tenantId, async () => {
      const customer = await this.admin.customer.findFirst({
        where: { id: p.customerId, tenantId: p.tenantId, deletedAt: null },
        select: { firstName: true, lastName: true, companyName: true, customerType: true },
      });
      if (!customer) return;
      const via =
        p.channel === 'whatsapp' ? ' por WhatsApp' : p.channel === 'email' ? ' por email' : '';
      const body = p.body.length > 600 ? `${p.body.slice(0, 600)}…` : p.body;
      await this.notify(p.tenantId, 'customer_message', {
        subject: p.reminder
          ? `Sigue sin respuesta: mensaje de ${customerName(customer)}`
          : `Mensaje de ${customerName(customer)}${via}`,
        lines: [body],
        path: `/customers/${p.customerId}?tab=chat`,
        cta: 'Leer y responder',
        facilityId: null,
        facilityIds: await customerVisibilityFacilities(this.admin, p.tenantId, p.customerId),
        customerId: p.customerId,
      });
    });
  }

  /**
   * Aviso de una cesión de trastero (vence pronto, ha vencido o sigue cedido
   * sin fecha de fin): solo a los propietarios activos y verificados, que son
   * quienes la gestionan. Nunca a la persona a quien se cede.
   */
  async notifyUnitCession(
    tenantId: string,
    msg: { subject: string; lines: string[]; unitId: string; facilityId: string },
  ): Promise<void> {
    await this.safe('unit_cession', tenantId, () =>
      this.notify(tenantId, 'unit_cession', {
        subject: msg.subject,
        lines: msg.lines,
        path: `/units/${msg.unitId}`,
        cta: 'Ver el trastero',
        facilityId: msg.facilityId,
        roles: ['owner'],
      }),
    );
  }

  /** Preferencias del usuario sobre los avisos (su perfil). */
  async getMyNotices(tenantId: string, userId: string): Promise<MyEmailNoticesDto> {
    const [user, settings] = await Promise.all([
      this.admin.user.findFirst({
        where: { id: userId, tenantId },
        select: { role: true, email: true, emailNoticePrefs: true },
      }),
      this.getSettings(tenantId),
    ]);
    // El resumen mensual va con la baja única de las novedades y ofertas de
    // TrasterOS, por dirección (no con una preferencia del usuario).
    const optOut = user ? await platformNewsOptOutOf(this.admin, user.email) : null;
    const notices = resolveUserEmailNotices(user?.emailNoticePrefs, user?.role ?? 'readonly');
    notices.product_updates_digest = !optOut;
    return {
      notices,
      disabledByTenant: STAFF_EMAIL_KINDS.filter((k) => !settings[k]),
      platformNews: {
        subscribed: !optOut,
        optOut,
        digestDisabledByTenant: !settings.product_updates_digest,
      },
    };
  }

  async updateMyNotices(
    tenantId: string,
    userId: string,
    input: UpdateStaffEmailSettingsInput,
  ): Promise<MyEmailNoticesDto> {
    const user = await this.admin.user.findFirst({
      where: { id: userId, tenantId },
      select: { emailNoticePrefs: true },
    });
    const current =
      user?.emailNoticePrefs && typeof user.emailNoticePrefs === 'object'
        ? (user.emailNoticePrefs as Record<string, boolean>)
        : {};
    const next: Record<string, boolean> = { ...current };
    for (const k of STAFF_EMAIL_KINDS) {
      if (k === 'product_updates_digest') continue;
      const v = input[k];
      if (typeof v === 'boolean') next[k] = v;
    }
    await this.admin.user.update({
      where: { id: userId },
      data: { emailNoticePrefs: next as Prisma.InputJsonValue },
    });
    if (typeof input.product_updates_digest === 'boolean') {
      return this.setMyPlatformNews(tenantId, userId, input.product_updates_digest);
    }
    return this.getMyNotices(tenantId, userId);
  }

  /**
   * Baja (o alta) del usuario en las novedades y ofertas de TrasterOS: va por
   * su dirección, así que vale para todas sus cuentas con ese email.
   */
  async setMyPlatformNews(
    tenantId: string,
    userId: string,
    subscribed: boolean,
  ): Promise<MyEmailNoticesDto> {
    const user = await this.admin.user.findFirst({
      where: { id: userId, tenantId },
      select: { email: true },
    });
    if (user) {
      const changed = subscribed
        ? await optInPlatformNews(this.admin, user.email)
        : await optOutPlatformNews(this.admin, {
            email: user.email,
            source: 'profile',
            userId,
          });
      if (changed) {
        await this.audit.write({
          tenantId,
          userId,
          action: subscribed ? 'user.platform_news_opted_in' : 'user.platform_news_opted_out',
          entityType: 'User',
          entityId: userId,
          changes: { channel: 'profile' },
        });
      }
    }
    return this.getMyNotices(tenantId, userId);
  }

  // -------------------------------------------------------------------------

  private async notify(tenantId: string, kind: StaffEmailKind, msg: StaffMessage): Promise<void> {
    const settings = await this.getSettings(tenantId);
    if (!settings[kind]) return;
    const facilities = msg.facilityIds ?? (msg.facilityId ? [msg.facilityId] : []);
    const [tenant, staff] = await Promise.all([
      this.admin.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
      this.admin.user.findMany({
        where: {
          tenantId,
          isActive: true,
          emailVerifiedAt: { not: null },
          ...(msg.roles ? { role: { in: msg.roles as UserRole[] } } : {}),
          // Un usuario restringido a ciertos locales solo recibe los suyos.
          ...(facilities.length > 0
            ? {
                OR: [
                  { facilities: { none: {} } },
                  { facilities: { some: { facilityId: { in: facilities } } } },
                ],
              }
            : {}),
        },
        select: { email: true, role: true, emailNoticePrefs: true },
      }),
    ]);
    // Cada usuario decide qué avisos recibe (por defecto, propietarios y gestores).
    const to = [
      ...new Set(
        staff
          .filter((u) => resolveUserEmailNotices(u.emailNoticePrefs, u.role)[kind])
          .map((u) => u.email.toLowerCase()),
      ),
    ];
    if (!tenant || to.length === 0) return;

    const url = `${this.config.get('WEB_BASE_URL', { infer: true })}${msg.path}`;
    const lines = msg.lines.filter(Boolean);
    const text = [...lines, `${msg.cta}: ${url}`, `— Avisos de ${tenant.name} en TrasterOS`].join(
      '\n\n',
    );
    const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;max-width:560px">
<p style="font-size:13px;color:#64748b">${escapeHtml(tenant.name)}</p>
<h2 style="font-size:18px">${escapeHtml(msg.subject)}</h2>
${lines.map((l) => `<p style="font-size:15px;line-height:22px;margin:6px 0">${escapeHtml(l)}</p>`).join('\n')}
<p style="margin:20px 0"><a href="${escapeHtml(url)}" style="display:inline-block;background:#2563eb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${escapeHtml(msg.cta)}</a></p>
<p style="font-size:12px;color:#94a3b8">Elige qué avisos recibes en tu perfil (Ajustes → Perfil).</p>
</div>`;
    await this.emailQueue.addBulk(
      to.map((address) => ({
        name: JOB_EMAIL_SEND,
        data: {
          to: address,
          kind: 'staff_notice',
          subject: msg.subject,
          html,
          text,
          aboutTenantId: tenantId,
          ...(msg.customerId ? { aboutCustomerId: msg.customerId } : {}),
          ...(msg.leadId ? { aboutLeadId: msg.leadId } : {}),
        },
      })),
    );
  }

  private contract(tenantId: string, contractId: string) {
    return this.admin.contract.findFirst({
      where: { id: contractId, tenantId, deletedAt: null },
      select: {
        id: true,
        contractNumber: true,
        priceMonthly: true,
        startDate: true,
        endDate: true,
        preOpening: true,
        preOpeningDateConfirmed: true,
        preOpeningStartedAt: true,
        customerId: true,
        unit: { select: { code: true, facilityId: true, facility: { select: { name: true } } } },
        customer: {
          select: {
            firstName: true,
            lastName: true,
            companyName: true,
            customerType: true,
            email: true,
            phone: true,
          },
        },
      },
    });
  }

  private async safe(kind: StaffEmailKind, tenantId: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (err) {
      this.logger.warn(
        `[staff-email ${kind}] tenant=${tenantId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
}

function customerName(c: {
  customerType: string;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
}): string {
  if (c.customerType === 'business') return c.companyName ?? 'Empresa';
  return [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Cliente';
}

const eur = (n: number): string =>
  new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(n);

const day = (d: Date): string =>
  new Intl.DateTimeFormat('es-ES', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Europe/Madrid',
  }).format(d);
