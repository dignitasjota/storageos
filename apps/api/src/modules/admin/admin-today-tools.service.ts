import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@storageos/database';
import {
  adminTodayUrgentBreakdown,
  adminTodayUrgentCounts,
  adminTodayVisitItems,
  pluralEs,
  TODAY_SNOOZE_KIND_LABELS,
  type AdminTodayDto,
  type AdminTodaySummarySettingsDto,
  type AdminTodayTrendDayDto,
  type AssignTodayInput,
  type TodaySummarySettingsInput,
} from '@storageos/shared';

import { todayInTimezone } from '../../common/format';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';

import { AdminTodayService } from './admin-today.service';

import type { Env } from '../../config/env.schema';

const TIME_ZONE = 'Europe/Madrid';
const TREND_DAYS = 30;

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Hora (0-23) en España. */
export function spainHour(now: Date): number {
  return Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: TIME_ZONE,
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(now),
  );
}

/** Lo que cada persona tiene a su nombre en la bandeja. */
function mineCount(today: AdminTodayDto, superAdminId: string): number {
  const assigned = today.assignments.filter((a) => a.superAdminId === superAdminId).length;
  const own = <T extends { assignedToId: string | null }>(list: T[]) =>
    list.filter((i) => i.assignedToId === superAdminId).length;
  return (
    assigned +
    today.openTickets.filter((t) => t.assignedAdminId === superAdminId).length +
    own(today.followupsDue) +
    own(today.leadFollowupsDue) +
    own(today.assignedLeads)
  );
}

/** Lo de «Hoy» que no es la bandeja: encargos, resumen personal y tendencia. */
@Injectable()
export class AdminTodayToolsService {
  private readonly logger = new Logger(AdminTodayToolsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly today: AdminTodayService,
    private readonly email: EmailService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  // ------------------------------------------------------------- encargos

  async assign(input: AssignTodayInput, actorId: string): Promise<void> {
    if (input.kind === 'ticket' || input.kind === 'contact') {
      throw new BadRequestException({
        code: 'has_own_assignment',
        message: 'Los tickets y los leads se asignan desde su propio botón',
      });
    }
    const key = { kind: input.kind, ref: input.ref };
    if (!input.superAdminId) {
      await this.admin.adminTodayAssignment.deleteMany({ where: key });
      this.today.invalidate();
      return;
    }
    const assignee = await this.admin.superAdmin.findFirst({
      where: { id: input.superAdminId, isActive: true, role: { not: 'sales' } },
      select: { id: true },
    });
    if (!assignee) {
      throw new NotFoundException({
        code: 'assignee_not_found',
        message: 'Esa persona no puede llevar avisos de «Hoy»',
      });
    }
    const data = {
      superAdminId: assignee.id,
      label: input.label ?? null,
      assignedById: actorId,
    };
    const previous = await this.admin.adminTodayAssignment.findUnique({
      where: { kind_ref: key },
      select: { superAdminId: true },
    });
    await this.admin.adminTodayAssignment.upsert({
      where: { kind_ref: key },
      create: { ...key, ...data },
      update: data,
    });
    if (assignee.id !== actorId && previous?.superAdminId !== assignee.id) {
      await this.admin.superAdminNotification.create({
        data: {
          type: 'today.assigned',
          recipientId: assignee.id,
          title: `Te han encargado: ${TODAY_SNOOZE_KIND_LABELS[input.kind] ?? input.kind}`,
          ...(input.label ? { body: input.label } : {}),
          link: '/admin/today',
        },
      });
    }
    this.today.invalidate();
  }

  // ------------------------------------------------------- resumen personal

  async summarySettings(superAdminId: string): Promise<AdminTodaySummarySettingsDto> {
    const row = await this.admin.superAdmin.findUniqueOrThrow({
      where: { id: superAdminId },
      select: { todaySummaryHour: true, todaySummaryEmail: true, todaySummaryPush: true },
    });
    return {
      hour: row.todaySummaryHour,
      email: row.todaySummaryEmail,
      push: row.todaySummaryPush,
    };
  }

  async saveSummarySettings(
    superAdminId: string,
    input: TodaySummarySettingsInput,
  ): Promise<AdminTodaySummarySettingsDto> {
    if (input.hour !== null && !input.email && !input.push) {
      throw new BadRequestException({
        code: 'summary_without_channel',
        message: 'Elige por dónde quieres recibirlo',
      });
    }
    await this.admin.superAdmin.update({
      where: { id: superAdminId },
      data: {
        todaySummaryHour: input.hour,
        todaySummaryEmail: input.email,
        todaySummaryPush: input.push,
      },
    });
    return this.summarySettings(superAdminId);
  }

  /** A quien le toca a esta hora y aún no lo ha recibido hoy. */
  async sendDueSummaries(now = new Date()): Promise<number> {
    const hour = spainHour(now);
    const day = todayInTimezone(TIME_ZONE, now);
    const due = await this.admin.superAdmin.findMany({
      where: {
        isActive: true,
        role: { not: 'sales' },
        todaySummaryHour: hour,
        OR: [{ todaySummaryLastDate: null }, { todaySummaryLastDate: { lt: day } }],
      },
      select: { id: true },
    });
    let sent = 0;
    for (const { id } of due) {
      // Reserva: con varias réplicas solo envía una.
      const claimed = await this.admin.superAdmin.updateMany({
        where: {
          id,
          OR: [{ todaySummaryLastDate: null }, { todaySummaryLastDate: { lt: day } }],
        },
        data: { todaySummaryLastDate: day },
      });
      if (claimed.count !== 1) continue;
      try {
        await this.sendSummaryTo(id);
        sent += 1;
      } catch (err) {
        this.logger.warn(`Resumen de «Hoy»: ${(err as Error).message}`);
      }
    }
    return sent;
  }

  async sendSummaryTo(superAdminId: string): Promise<void> {
    const person = await this.admin.superAdmin.findUniqueOrThrow({
      where: { id: superAdminId },
      select: { email: true, todaySummaryEmail: true, todaySummaryPush: true },
    });
    const today = await this.today.getToday();
    const { total } = adminTodayUrgentCounts(today);
    const mine = mineCount(today, superAdminId);
    const title =
      total === 0 ? 'Hoy: nada urgente' : `Hoy: ${pluralEs(total, 'urgente', 'urgentes')}`;
    const lines = [
      ...adminTodayUrgentBreakdown(today).map((l) => pluralEs(l.count, l.singular, l.plural)),
      mine > 0 ? `A tu nombre: ${pluralEs(mine, 'aviso', 'avisos')}` : 'No tienes nada a tu nombre',
    ];
    if (person.todaySummaryPush) {
      await this.admin.superAdminNotification.create({
        data: {
          type: 'today.summary',
          recipientId: superAdminId,
          title,
          body: lines.join('\n'),
          link: '/admin/today',
        },
      });
    }
    if (person.todaySummaryEmail) {
      const base = this.config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
      const url = `${base}/admin/today`;
      await this.email.sendRendered({
        to: person.email,
        kind: 'admin_alert',
        aboutTenantId: null,
        subject: title,
        text: `${lines.join('\n')}\n\n${url}`,
        html: `<ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul><p><a href="${escapeHtml(url)}">Abrir «Hoy»</a></p>`,
      });
    }
  }

  // ------------------------------------------------------------- tendencia

  /** Anota cómo está la bandeja ahora (se llama cada hora). */
  async recordDay(now = new Date()): Promise<void> {
    const today = await this.today.getToday();
    // Con secciones sin cargar parecería que se han cerrado: mejor no anotar.
    if (today.failedSections.length > 0) return;
    const day = todayInTimezone(TIME_ZONE, now);
    const current = adminTodayVisitItems(today).map((i) => i.key);
    const row = await this.admin.adminTodayDaily.findUnique({ where: { day } });
    const before = Array.isArray(row?.seen) ? (row.seen as string[]) : [];
    const data = {
      urgent: adminTodayUrgentCounts(today).total,
      seen: [...new Set([...before, ...current])] as unknown as Prisma.InputJsonValue,
      current: current as unknown as Prisma.InputJsonValue,
    };
    await this.admin.adminTodayDaily.upsert({
      where: { day },
      create: { day, ...data },
      update: data,
    });
  }

  /** Por día: lo que apareció, lo que se cerró y los urgentes del final. */
  async trend(): Promise<AdminTodayTrendDayDto[]> {
    const rows = await this.admin.adminTodayDaily.findMany({
      orderBy: { day: 'desc' },
      take: TREND_DAYS + 1,
    });
    const list = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : []);
    const days = rows.reverse();
    return days
      .map((row, index) => {
        const previous = index > 0 ? list(days[index - 1]!.current) : null;
        const seen = list(row.seen);
        const current = new Set(list(row.current));
        const carried = new Set(previous ?? []);
        return {
          day: row.day.toISOString().slice(0, 10),
          urgent: row.urgent,
          // El primer día no hay con qué comparar.
          opened: previous ? seen.filter((k) => !carried.has(k)).length : 0,
          closed: new Set([...(previous ?? []), ...seen].filter((k) => !current.has(k))).size,
        };
      })
      .slice(-TREND_DAYS);
  }
}
