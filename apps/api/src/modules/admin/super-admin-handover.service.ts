import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaAdminService } from '../database/prisma-admin.service';

import { alertRecipients } from './platform-alerts.service';
import { SalesTeamService } from './sales/sales-team.service';
import { SuperAdminService } from './super-admin.service';

import type { Prisma, SuperAdmin } from '@storageos/database';
import type { SuperAdminHandoverDto } from '@storageos/shared';

const CLOSED_TICKETS = ['resolved', 'closed'] as const;
const CLOSED_SEO_TASKS = ['done', 'cancelled'];
const CLOSED_SEO_OPPORTUNITIES = ['done', 'dismissed'];

/** Lo que se ha traspasado (o dejado sin asignar) al desactivar una cuenta. */
export interface HandoverResult {
  tickets: number;
  tenantFollowups: number;
  leads: number;
  leadFollowups: number;
  contactMessages: number;
  seoTasks: number;
  appointments: number;
  portfolio: number;
  removedFromAlerts: boolean;
}

/**
 * El trabajo pendiente de una cuenta del panel: qué tiene a su nombre y a quién
 * pasa cuando se desactiva. Sin destinatario queda sin asignar, que es lo que
 * hace que vuelva a salir en «Hoy» y en los avisos de todos.
 *
 * La cartera y las citas de un comercial solo pasan a otro comercial; sin él,
 * la cartera sigue pendiente en «Equipo comercial».
 */
@Injectable()
export class SuperAdminHandoverService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly accounts: SuperAdminService,
    private readonly sales: SalesTeamService,
  ) {}

  async preview(id: string): Promise<SuperAdminHandoverDto> {
    const target = await this.accounts.findOrThrow(id);
    const isSales = target.role === 'sales';
    const now = new Date();
    const work = this.work(id, isSales, now);
    const [
      tickets,
      tenantFollowups,
      leads,
      leadFollowups,
      contactMessages,
      seoTasks,
      seoOpportunities,
      appointments,
      salesProspects,
      salesClients,
      pendingApprovals,
      scheduledAnnouncements,
      scheduledTenantActions,
      openSessions,
      supportSessions,
      alerts,
      candidates,
    ] = await Promise.all([
      this.admin.supportTicket.count({ where: work.tickets }),
      this.admin.tenantFollowup.count({ where: work.tenantFollowups }),
      this.admin.platformLead.count({ where: work.leads }),
      this.admin.platformLeadFollowup.count({ where: work.leadFollowups }),
      this.admin.platformContactMessage.count({ where: work.contactMessages }),
      this.admin.seoTask.count({ where: work.seoTasks }),
      this.admin.seoOpportunity.count({ where: work.seoOpportunities }),
      this.admin.salesAppointment.count({ where: work.appointments }),
      this.admin.platformLead.count({
        where: { salesRepId: id, tenantId: null, discardedAt: null },
      }),
      this.admin.tenant.count({ where: { salesRepId: id, deletedAt: null } }),
      this.admin.adminApprovalRequest.count({ where: { requestedById: id, status: 'pending' } }),
      this.admin.platformAnnouncement.count({ where: { scheduledById: id, status: 'scheduled' } }),
      this.admin.tenant.count({
        where: {
          deletedAt: null,
          OR: [
            { cancelScheduledBy: id, cancelScheduledAt: { not: null } },
            { anonymizeScheduledBy: id, anonymizeScheduledAt: { not: null } },
          ],
        },
      }),
      this.admin.superAdminSession.count({
        where: { superAdminId: id, revokedAt: null, rotatedAt: null, expiresAt: { gt: now } },
      }),
      this.admin.impersonationLog.count({
        where: { superAdminId: id, revokedAt: null, expiresAt: { gt: now } },
      }),
      this.admin.platformAlertSettings.findFirst({ select: { alertEmail: true } }),
      this.admin.superAdmin.findMany({
        where: {
          id: { not: id },
          isActive: true,
          role: isSales ? 'sales' : { in: ['superadmin', 'support'] },
        },
        select: { id: true, fullName: true, role: true },
        orderBy: { fullName: 'asc' },
      }),
    ]);
    return {
      tickets,
      tenantFollowups,
      leads,
      leadFollowups,
      contactMessages,
      seoTasks: seoTasks + seoOpportunities,
      appointments,
      salesProspects,
      salesClients,
      pendingApprovals,
      scheduledAnnouncements,
      scheduledTenantActions,
      openSessions,
      supportSessions,
      inAlertEmails: alertRecipients(alerts?.alertEmail ?? '').includes(target.email.toLowerCase()),
      candidates,
    };
  }

  /** Antes de desactivar: el destinatario tiene que poder recibirlo. */
  async assertSuccessor(targetId: string, toId: string | null): Promise<void> {
    if (!toId) return;
    const target = await this.accounts.findOrThrow(targetId);
    const to = await this.admin.superAdmin.findUnique({
      where: { id: toId },
      select: { isActive: true, role: true },
    });
    const sales = target.role === 'sales';
    if (toId === targetId || !to?.isActive || (to.role === 'sales') !== sales) {
      throw new BadRequestException({
        code: 'invalid_successor',
        message: sales
          ? 'El trabajo de un comercial solo puede pasar a otro comercial activo'
          : 'El trabajo solo puede pasar a otra cuenta activa que no sea de un comercial',
      });
    }
  }

  async apply(args: {
    target: Pick<SuperAdmin, 'id' | 'email' | 'role' | 'fullName'>;
    toId: string | null;
    byId: string;
    removeFromAlerts: boolean;
  }): Promise<HandoverResult> {
    const { target, toId } = args;
    const isSales = target.role === 'sales';
    const now = new Date();

    // Primero la cartera: al moverla, sus leads cambian también de responsable.
    let portfolio = 0;
    if (isSales && toId) {
      portfolio = (
        await this.sales.reassignPortfolio(target.id, { toRepId: toId, scope: 'all' }, args.byId)
      ).moved;
    }
    const work = this.work(target.id, isSales, now);
    const [
      tickets,
      tenantFollowups,
      leads,
      leadFollowups,
      contactMessages,
      seoTasks,
      seoOpportunities,
    ] = await this.admin.$transaction([
      this.admin.supportTicket.updateMany({
        where: work.tickets,
        data: { assignedAdminId: toId },
      }),
      this.admin.tenantFollowup.updateMany({
        where: work.tenantFollowups,
        data: { assignedToId: toId },
      }),
      this.admin.platformLead.updateMany({ where: work.leads, data: { assignedToId: toId } }),
      this.admin.platformLeadFollowup.updateMany({
        where: work.leadFollowups,
        data: { assignedToId: toId },
      }),
      this.admin.platformContactMessage.updateMany({
        where: work.contactMessages,
        data: { assignedToId: toId },
      }),
      this.admin.seoTask.updateMany({
        where: work.seoTasks,
        data: { assignedToSuperAdminId: toId },
      }),
      this.admin.seoOpportunity.updateMany({
        where: work.seoOpportunities,
        data: { assignedToSuperAdminId: toId },
      }),
    ]);
    // Las citas no pueden quedarse sin comercial: sin destinatario siguen a su
    // nombre y los recordatorios van a la dirección.
    const appointments = toId
      ? (
          await this.admin.salesAppointment.updateMany({
            where: work.appointments,
            data: { repId: toId, dayReminderSentAt: null, hourReminderSentAt: null },
          })
        ).count
      : 0;
    const result: HandoverResult = {
      tickets: tickets.count,
      tenantFollowups: tenantFollowups.count,
      leads: leads.count,
      leadFollowups: leadFollowups.count,
      contactMessages: contactMessages.count,
      seoTasks: seoTasks.count + seoOpportunities.count,
      appointments,
      portfolio,
      removedFromAlerts: args.removeFromAlerts && (await this.removeFromAlerts(target.email)),
    };
    const moved =
      result.tickets +
      result.tenantFollowups +
      result.leads +
      result.leadFollowups +
      result.contactMessages +
      result.seoTasks +
      result.appointments +
      result.portfolio;
    if (toId && moved > 0) {
      await this.admin.superAdminNotification.create({
        data: {
          type: 'account.work_received',
          title: `Te han pasado el trabajo pendiente de ${target.fullName}`.slice(0, 200),
          body:
            moved === 1
              ? 'Es 1 asunto que ahora está a tu nombre.'
              : `Son ${moved} asuntos que ahora están a tu nombre.`,
          link: isSales ? '/admin/sales' : '/admin/today',
          recipientId: toId,
        },
      });
    }
    return result;
  }

  /** Qué cuenta como «pendiente» de cada cosa (lo mismo al contar y al mover). */
  private work(id: string, isSales: boolean, now: Date) {
    return {
      tickets: {
        assignedAdminId: id,
        status: { notIn: [...CLOSED_TICKETS] },
      } satisfies Prisma.SupportTicketWhereInput,
      tenantFollowups: {
        assignedToId: id,
        status: 'pending',
      } satisfies Prisma.TenantFollowupWhereInput,
      leads: {
        assignedToId: id,
        discardedAt: null,
        status: { not: 'lost' },
        // La cartera de un comercial va aparte.
        ...(isSales ? { OR: [{ salesRepId: null }, { salesRepId: { not: id } }] } : {}),
      } satisfies Prisma.PlatformLeadWhereInput,
      leadFollowups: {
        assignedToId: id,
        status: 'pending',
        lead: { discardedAt: null },
      } satisfies Prisma.PlatformLeadFollowupWhereInput,
      contactMessages: {
        assignedToId: id,
        handledAt: null,
      } satisfies Prisma.PlatformContactMessageWhereInput,
      seoTasks: {
        assignedToSuperAdminId: id,
        status: { notIn: CLOSED_SEO_TASKS },
      } satisfies Prisma.SeoTaskWhereInput,
      seoOpportunities: {
        assignedToSuperAdminId: id,
        status: { notIn: CLOSED_SEO_OPPORTUNITIES },
      } satisfies Prisma.SeoOpportunityWhereInput,
      appointments: {
        repId: id,
        status: 'scheduled',
        startsAt: { gt: now },
      } satisfies Prisma.SalesAppointmentWhereInput,
    };
  }

  private async removeFromAlerts(email: string): Promise<boolean> {
    const row = await this.admin.platformAlertSettings.findFirst({
      select: { id: true, alertEmail: true },
    });
    const all = alertRecipients(row?.alertEmail ?? '');
    const rest = all.filter((e) => e !== email.toLowerCase());
    if (!row || rest.length === all.length) return false;
    await this.admin.platformAlertSettings.update({
      where: { id: row.id },
      data: { alertEmail: rest.join(', ') || null },
    });
    return true;
  }
}
