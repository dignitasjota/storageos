import { Injectable, Logger } from '@nestjs/common';
import {
  platformLeadName,
  quoteOfferCatalogChanges,
  quoteOfferInvalidLabel,
  renderAdminEmail,
  type QuoteOfferCatalogChange,
  type QuoteOfferSnapshot,
} from '@storageos/shared';

import { formatEur } from '../../common/format';
import { refreshOfferValidity } from '../billing-saas/quote-offers/quote-offer-validity';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';

import { AdminQuoteService } from './admin-quote.service';
import {
  type EmailSenderOverride,
  TenantLifecycleEmailsService,
} from './tenant-lifecycle-emails.service';

const DAY = 86_400_000;
/** Días antes de que caduque en que se le recuerda al cliente (como los comerciales). */
export const OFFER_REMINDER_DAYS = 3;

const day = (d: Date) => d.toLocaleDateString('es-ES', { timeZone: 'Europe/Madrid' });

interface SenderInfo {
  id: string;
  role: string;
  isActive: boolean;
  fullName: string;
  email: string;
  phone: string | null;
}

/**
 * Vigila las propuestas abiertas (mejora 3), cada hora:
 *  - Las que dejan de valer (plan desactivado, cupón caducado, desactivado o
 *    agotado): se marcan y se avisa una vez al tenant (o al lead) y a quien la
 *    envió (y al comercial de la cuenta si es otro).
 *  - Un cambio del catálogo que no la invalida (precio del plan o de un extra,
 *    plan oculto): solo a quien la envió, una vez, por si conviene mandar otra
 *    (al aceptarla se respeta el precio de la foto: decisión 23).
 *  - El recordatorio de que va a caducar también de las que envía el super
 *    admin (las de los comerciales ya las recuerda `SalesAlertsService`).
 */
@Injectable()
export class QuoteOfferWatchService {
  private readonly logger = new Logger(QuoteOfferWatchService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly quotes: AdminQuoteService,
    private readonly lifecycle: TenantLifecycleEmailsService,
    private readonly email: EmailService,
  ) {}

  async run(now = new Date()): Promise<{ invalid: number; changed: number; reminders: number }> {
    await this.quotes.expireStale();
    const invalid = await this.notifyInvalid(now);
    const changed = await this.notifyCatalogChanges(now);
    const reminders = await this.remindExpiring(now);
    return { invalid, changed, reminders };
  }

  // -------------------------------------------------------------------------
  // Dejan de valer
  // -------------------------------------------------------------------------

  async notifyInvalid(now = new Date()): Promise<number> {
    const checked = await refreshOfferValidity(this.admin, {}, now);
    let sent = 0;
    for (const o of checked) {
      if (!o.reason || o.invalidNotifiedAt) continue;
      // Reserva el aviso (una vez por propuesta, también con varias réplicas).
      const { count } = await this.admin.platformQuoteOffer.updateMany({
        where: { id: o.id, status: 'sent', invalidNotifiedAt: null, invalidReason: { not: null } },
        data: { invalidNotifiedAt: now },
      });
      if (count === 0) continue;
      const label = quoteOfferInvalidLabel(o.reason) ?? 'Ya no se puede aceptar';
      const row = await this.load(o.id);
      if (!row) continue;
      const sender = await this.sender(row.superAdminId);
      const name = this.clientName(row);
      const body = [
        'Hola,',
        '',
        `La propuesta de TrasterOS que te enviamos el ${day(row.createdAt)} ya no se puede aceptar: ${lower(label)}.`,
        '',
        'Si te sigue interesando, responde a este correo y te preparamos otra con las condiciones de hoy.',
        '',
        this.signature(sender),
      ].join('\n');
      await this.mailClient(
        row,
        `invalid:${row.id}`,
        {
          subject: 'Tu propuesta de TrasterOS ya no se puede aceptar',
          body,
        },
        sender,
      );
      await this.notifyStaff(row, sender, {
        type: 'quote_offer.invalid',
        title: `La propuesta a ${name} ya no vale`,
        body: `${label}. Se ha avisado al cliente; si sigue interesado, envíale otra.`,
      });
      sent += 1;
    }
    return sent;
  }

  // -------------------------------------------------------------------------
  // Cambios del catálogo
  // -------------------------------------------------------------------------

  async notifyCatalogChanges(now = new Date()): Promise<number> {
    const offers = await this.admin.platformQuoteOffer.findMany({
      where: {
        status: 'sent',
        changedNotifiedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
      },
      select: {
        id: true,
        cycle: true,
        snapshot: true,
        plan: {
          select: { name: true, isPublic: true, priceMonthly: true, priceYearly: true },
        },
      },
      take: 1000,
    });
    const addonIds = new Set<string>();
    for (const o of offers) {
      const snap = o.snapshot as unknown as QuoteOfferSnapshot | null;
      for (const a of snap?.catalog?.addons ?? []) addonIds.add(a.addonId);
    }
    const addons = addonIds.size
      ? await this.admin.subscriptionAddon.findMany({
          where: { id: { in: [...addonIds] } },
          select: { id: true, priceMonthly: true },
        })
      : [];
    const addonPrices = new Map(addons.map((a) => [a.id, Number(a.priceMonthly)]));
    let sent = 0;
    for (const o of offers) {
      const snap = o.snapshot as unknown as QuoteOfferSnapshot | null;
      if (!snap?.catalog) continue;
      const changes = quoteOfferCatalogChanges({
        cycle: o.cycle === 'yearly' ? 'yearly' : 'monthly',
        sent: snap.catalog,
        plan: {
          name: o.plan.name,
          isPublic: o.plan.isPublic,
          priceMonthly: Number(o.plan.priceMonthly),
          priceYearly: o.plan.priceYearly != null ? Number(o.plan.priceYearly) : null,
        },
        addonPrices,
      });
      if (changes.length === 0) continue;
      const { count } = await this.admin.platformQuoteOffer.updateMany({
        where: { id: o.id, changedNotifiedAt: null },
        data: { changedNotifiedAt: now },
      });
      if (count === 0) continue;
      const row = await this.load(o.id);
      if (!row) continue;
      const sender = await this.sender(row.superAdminId);
      const cheaper = changes.some((c) => c.from != null && c.to != null && c.to < c.from);
      await this.notifyStaff(row, sender, {
        type: 'quote_offer.catalog_changed',
        title: `El catálogo ha cambiado: propuesta a ${this.clientName(row)}`,
        body: `${changes.map(describeChange).join(' · ')}. ${
          cheaper
            ? 'Hoy el catálogo es más barato que la propuesta: conviene enviarle otra.'
            : 'Si la acepta, paga lo propuesto (su precio se respeta).'
        }`,
      });
      sent += 1;
    }
    return sent;
  }

  // -------------------------------------------------------------------------
  // Recordatorio antes de caducar (las del super admin)
  // -------------------------------------------------------------------------

  async remindExpiring(now = new Date()): Promise<number> {
    const soon = new Date(now.getTime() + OFFER_REMINDER_DAYS * DAY);
    const sales = await this.admin.superAdmin.findMany({
      where: { role: 'sales' },
      select: { id: true },
    });
    const offers = await this.admin.platformQuoteOffer.findMany({
      where: {
        status: 'sent',
        reminderSentAt: null,
        invalidReason: null,
        expiresAt: { gt: now, lte: soon },
        // Las de los comerciales las recuerda su tarea (a su nombre).
        OR: [{ superAdminId: null }, { superAdminId: { notIn: sales.map((s) => s.id) } }],
        AND: [
          { OR: [{ leadId: null }, { lead: { discardedAt: null, status: { not: 'lost' } } }] },
          {
            OR: [
              { tenantId: null },
              { tenant: { deletedAt: null, status: { in: ['trial', 'active'] } } },
            ],
          },
        ],
      },
      select: { id: true, expiresAt: true },
      take: 200,
    });
    let sent = 0;
    for (const o of offers) {
      const { count } = await this.admin.platformQuoteOffer.updateMany({
        where: { id: o.id, reminderSentAt: null },
        data: { reminderSentAt: now },
      });
      if (count === 0) continue;
      const row = await this.load(o.id);
      if (!row) continue;
      const days = Math.max(1, Math.ceil((o.expiresAt!.getTime() - now.getTime()) / DAY));
      const snap = row.snapshot as unknown as QuoteOfferSnapshot | null;
      const period = row.cycle === 'yearly' ? 'al año' : 'al mes';
      const body = [
        'Hola,',
        '',
        `Te recordamos que la propuesta de TrasterOS que te enviamos (${snap?.planName ?? row.plan.name}, ${formatEur(Number(row.total))} ${period}) vale ${days === 1 ? 'hasta mañana' : `${days} días más`}, hasta el ${day(o.expiresAt!)}.`,
        '',
        `[[boton: Ver la propuesta | ${this.quotes.trackedUrl(row.id)}]]`,
        '',
        'Si tienes cualquier duda, responde a este correo.',
        '',
        'El equipo de TrasterOS',
      ].join('\n');
      const ok = await this.mailClient(
        row,
        `reminder:${row.id}`,
        {
          subject: 'Tu propuesta de TrasterOS caduca pronto',
          body,
        },
        null,
      );
      if (ok) sent += 1;
    }
    return sent;
  }

  // -------------------------------------------------------------------------

  private load(id: string) {
    return this.admin.platformQuoteOffer.findUnique({
      where: { id },
      select: {
        id: true,
        tenantId: true,
        leadId: true,
        superAdminId: true,
        cycle: true,
        total: true,
        snapshot: true,
        createdAt: true,
        plan: { select: { name: true } },
        tenant: { select: { name: true, salesRepId: true, deletedAt: true } },
        lead: {
          select: {
            email: true,
            contactName: true,
            companyName: true,
            salesRepId: true,
            assignedToId: true,
          },
        },
      },
    });
  }

  private clientName(row: NonNullable<Awaited<ReturnType<QuoteOfferWatchService['load']>>>) {
    return row.tenant?.name ?? (row.lead ? platformLeadName(row.lead) : 'un cliente');
  }

  private async sender(id: string | null): Promise<SenderInfo | null> {
    if (!id) return null;
    return this.admin.superAdmin.findUnique({
      where: { id },
      select: { id: true, role: true, isActive: true, fullName: true, email: true, phone: true },
    });
  }

  private signature(sender: SenderInfo | null): string {
    return sender?.role === 'sales' && sender.isActive
      ? [sender.fullName, 'TrasterOS', sender.phone].filter(Boolean).join('  \n')
      : 'El equipo de TrasterOS';
  }

  /** El correo sale a nombre del comercial si la envió él (y sigue activo). */
  private senderOverride(sender: SenderInfo | null): EmailSenderOverride | null {
    if (sender?.role !== 'sales' || !sender.isActive) return null;
    return {
      fromName: `${sender.fullName} · TrasterOS`,
      replyTo: { email: sender.email, name: sender.fullName },
    };
  }

  /** Correo al tenant (propietarios) o, si es de un lead sin cuenta, a su email. */
  private async mailClient(
    row: NonNullable<Awaited<ReturnType<QuoteOfferWatchService['load']>>>,
    key: string,
    mail: { subject: string; body: string },
    sender: SenderInfo | null,
  ): Promise<boolean> {
    const override = this.senderOverride(sender);
    try {
      if (row.tenantId) {
        if (row.tenant?.deletedAt) return false;
        return await this.lifecycle.sendQuoteOfferNotice(
          row.tenantId,
          key,
          mail,
          override ?? undefined,
        );
      }
      if (!row.lead?.email) return false;
      const rendered = renderAdminEmail(mail.body);
      await this.email.sendRendered({
        to: row.lead.email,
        subject: mail.subject,
        html: rendered.html,
        text: rendered.text,
        kind: 'proposal',
        // Propuesta a un lead sin cuenta: no es de ningún tenant.
        aboutTenantId: null,
        ...(override ? { fromName: override.fromName, replyTo: override.replyTo } : {}),
      });
      return true;
    } catch (err) {
      this.logger.warn(`[propuestas] correo ${key}: ${String(err)}`);
      return false;
    }
  }

  /**
   * Aviso a quien la envió (personal) y al comercial de la cuenta si es otro.
   * Sin remitente activo, al feed del panel de administración.
   */
  private async notifyStaff(
    row: NonNullable<Awaited<ReturnType<QuoteOfferWatchService['load']>>>,
    sender: SenderInfo | null,
    input: { type: string; title: string; body: string },
  ): Promise<void> {
    const recipients = new Set<string | null>();
    if (sender?.isActive) recipients.add(sender.id);
    const rep = row.tenant?.salesRepId ?? row.lead?.salesRepId ?? null;
    if (rep) recipients.add(rep);
    if (recipients.size === 0) recipients.add(null);
    const salesIds = new Set(
      (
        await this.admin.superAdmin.findMany({
          where: { id: { in: [...recipients].filter((r): r is string => !!r) }, role: 'sales' },
          select: { id: true },
        })
      ).map((r) => r.id),
    );
    for (const recipientId of recipients) {
      const link =
        recipientId && salesIds.has(recipientId)
          ? row.leadId
            ? `/admin/sales/accounts/${row.leadId}`
            : '/admin/sales/offers'
          : row.tenantId
            ? `/admin/quote?tenantId=${row.tenantId}`
            : row.leadId
              ? `/admin/leads?lead=${row.leadId}`
              : '/admin/quote';
      await this.admin.superAdminNotification
        .create({
          data: {
            type: input.type,
            title: input.title.slice(0, 200),
            body: input.body.slice(0, 1000),
            link,
            recipientId,
          },
        })
        .catch((err: unknown) => this.logger.warn(`[propuestas] aviso: ${String(err)}`));
    }
  }
}

function lower(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

function describeChange(c: QuoteOfferCatalogChange): string {
  if (c.from == null || c.to == null) return c.label;
  return `${c.label}: ${formatEur(c.from)} → ${formatEur(c.to)}`;
}
