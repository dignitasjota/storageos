import { Injectable, NotFoundException } from '@nestjs/common';
import {
  DEFAULT_SUPPORT_RESPONSE_HOURS,
  medianHours,
  responseMedianHours,
  SUPPORT_RESPONSE_MIN_SAMPLE,
  type SupportResponseTimesDto,
} from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';

import type {
  AdminSupportStatsDto,
  SupportCannedResponseDto,
  UpsertSupportCannedResponseInput,
} from '@storageos/shared';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Periodo con el que se calcula el plazo orientativo de respuesta. */
const RESPONSE_TIMES_DAYS = 90;

/**
 * Soporte más ágil: respuestas guardadas para las preguntas frecuentes y
 * tiempos de primera respuesta de los tickets.
 */
@Injectable()
export class SupportAgilityService {
  constructor(private readonly admin: PrismaAdminService) {}

  async listCanned(): Promise<SupportCannedResponseDto[]> {
    const rows = await this.admin.supportCannedResponse.findMany({
      orderBy: [{ useCount: 'desc' }, { title: 'asc' }],
      include: { createdBy: { select: { fullName: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      body: r.body,
      theme: r.theme,
      useCount: r.useCount,
      authorName: r.createdBy?.fullName ?? null,
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  async createCanned(
    input: UpsertSupportCannedResponseInput,
    superAdminId: string,
  ): Promise<SupportCannedResponseDto> {
    const row = await this.admin.supportCannedResponse.create({
      data: {
        title: input.title,
        body: input.body,
        theme: input.theme || null,
        createdById: superAdminId,
      },
    });
    return (await this.listCanned()).find((r) => r.id === row.id)!;
  }

  async updateCanned(
    id: string,
    input: UpsertSupportCannedResponseInput,
  ): Promise<SupportCannedResponseDto> {
    const updated = await this.admin.supportCannedResponse.updateMany({
      where: { id },
      data: { title: input.title, body: input.body, theme: input.theme || null },
    });
    if (updated.count === 0) throw new NotFoundException({ code: 'canned_response_not_found' });
    return (await this.listCanned()).find((r) => r.id === id)!;
  }

  /** Cuenta cada vez que se inserta, para ofrecer primero las que más se usan. */
  async markUsed(id: string): Promise<void> {
    await this.admin.supportCannedResponse.updateMany({
      where: { id },
      data: { useCount: { increment: 1 }, lastUsedAt: new Date() },
    });
  }

  async removeCanned(id: string): Promise<void> {
    const deleted = await this.admin.supportCannedResponse.deleteMany({ where: { id } });
    if (deleted.count === 0) throw new NotFoundException({ code: 'canned_response_not_found' });
  }

  /**
   * Plazo orientativo de primera respuesta por prioridad: la mediana real de
   * los últimos 90 días (contando lo que llevan los que siguen sin respuesta,
   * si ya la superan) o, con pocos tickets, un valor por defecto.
   */
  async responseTimes(now = new Date()): Promise<SupportResponseTimesDto> {
    const since = new Date(now.getTime() - RESPONSE_TIMES_DAYS * DAY_MS);
    const rows = await this.admin.supportTicket.findMany({
      where: {
        openedByAdmin: false,
        OR: [
          { createdAt: { gte: since }, firstResponseAt: { not: null } },
          // Los que esperan cuentan aunque se abrieran antes del periodo.
          { firstResponseAt: null, status: { notIn: ['resolved', 'closed'] } },
        ],
      },
      select: { priority: true, createdAt: true, firstResponseAt: true },
    });
    const empty = (): Record<keyof typeof DEFAULT_SUPPORT_RESPONSE_HOURS, number[]> => ({
      low: [],
      normal: [],
      high: [],
      urgent: [],
    });
    const minutes = empty();
    const waiting = empty();
    for (const r of rows) {
      const until = r.firstResponseAt ?? now;
      (r.firstResponseAt ? minutes : waiting)[r.priority].push(
        (until.getTime() - r.createdAt.getTime()) / 60_000,
      );
    }
    const entry = (p: keyof typeof DEFAULT_SUPPORT_RESPONSE_HOURS) => {
      const sample = minutes[p].length;
      const enough = sample >= SUPPORT_RESPONSE_MIN_SAMPLE;
      // Con pocos respondidos vale el plazo por defecto, salvo que haya una
      // cola que ya lo ha superado.
      const overdue = waiting[p].filter((m) => m / 60 > DEFAULT_SUPPORT_RESPONSE_HOURS[p]);
      const median = enough
        ? responseMedianHours(minutes[p], waiting[p])
        : overdue.length >= SUPPORT_RESPONSE_MIN_SAMPLE
          ? medianHours(overdue)
          : null;
      return median === null
        ? { hours: DEFAULT_SUPPORT_RESPONSE_HOURS[p], sample, fromData: false }
        : { hours: median, sample, fromData: true };
    };
    return {
      days: RESPONSE_TIMES_DAYS,
      byPriority: {
        urgent: entry('urgent'),
        high: entry('high'),
        normal: entry('normal'),
        low: entry('low'),
      },
    };
  }

  async stats(days = 30, now = new Date()): Promise<AdminSupportStatsDto> {
    const period = Math.min(Math.max(Math.trunc(days) || 30, 1), 365);
    const since = new Date(now.getTime() - period * DAY_MS);
    const [opened, awaiting, ratings] = await Promise.all([
      this.admin.supportTicket.findMany({
        // Los mensajes que abre el admin no son consultas: no cuentan.
        where: { createdAt: { gte: since }, openedByAdmin: false },
        select: {
          createdAt: true,
          firstResponseAt: true,
          resolvedAt: true,
          category: true,
          rating: true,
          reopenCount: true,
          assignedAdmin: { select: { fullName: true } },
        },
      }),
      this.admin.supportTicket.findMany({
        where: {
          firstResponseAt: null,
          openedByAdmin: false,
          status: { notIn: ['resolved', 'closed'] },
          // Los de negocios de baja no esperan a nadie (igual que el menú y «Hoy»).
          tenant: { deletedAt: null, status: { not: 'cancelled' } },
        },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.admin.supportTicket.aggregate({
        where: { ratedAt: { gte: since } },
        _avg: { rating: true },
        _count: { rating: true },
      }),
    ]);
    const minutes = opened
      .filter((t) => t.firstResponseAt)
      .map((t) => (t.firstResponseAt!.getTime() - t.createdAt.getTime()) / 60_000)
      .sort((a, b) => a - b);
    const avg = minutes.length ? minutes.reduce((a, b) => a + b, 0) / minutes.length : null;
    const median = minutes.length
      ? minutes.length % 2
        ? minutes[(minutes.length - 1) / 2]!
        : (minutes[minutes.length / 2 - 1]! + minutes[minutes.length / 2]!) / 2
      : null;
    const withinDay = minutes.filter((m) => m <= 24 * 60).length;
    const firstMinutes = (t: { createdAt: Date; firstResponseAt: Date | null }) =>
      t.firstResponseAt ? (t.firstResponseAt.getTime() - t.createdAt.getTime()) / 60_000 : null;
    const medianOf = (values: number[]) => {
      const hours = medianHours(values);
      return hours === null ? null : Math.round(hours * 60);
    };
    const group = (keyOf: (t: (typeof opened)[number]) => string | null) => {
      const map = new Map<string | null, (typeof opened)[number][]>();
      for (const t of opened) map.set(keyOf(t), [...(map.get(keyOf(t)) ?? []), t]);
      return [...map.entries()];
    };
    const byCategory = group((t) => t.category)
      .map(([category, list]) => ({
        category,
        opened: list.length,
        medianFirstResponseMinutes: medianOf(
          list.map(firstMinutes).filter((m): m is number => m !== null),
        ),
      }))
      .sort((a, b) => b.opened - a.opened);
    const byAdmin = group((t) => t.assignedAdmin?.fullName ?? null)
      .filter(([name]) => name !== null)
      .map(([name, list]) => {
        const rated = list.filter((t) => t.rating !== null);
        const responded = list.map(firstMinutes).filter((m): m is number => m !== null);
        return {
          adminName: name!,
          answered: responded.length,
          medianFirstResponseMinutes: medianOf(responded),
          avgRating: rated.length
            ? Math.round((rated.reduce((a, t) => a + t.rating!, 0) / rated.length) * 10) / 10
            : null,
        };
      })
      .sort((a, b) => b.answered - a.answered);
    const resolution = medianOf(
      opened
        .filter((t) => t.resolvedAt)
        .map((t) => (t.resolvedAt!.getTime() - t.createdAt.getTime()) / 60_000),
    );
    const oldest = awaiting[0];
    return {
      days: period,
      ticketsOpened: opened.length,
      ticketsAnswered: minutes.length,
      avgFirstResponseMinutes: avg === null ? null : Math.round(avg),
      medianFirstResponseMinutes: median === null ? null : Math.round(median),
      avgRating: ratings._avg.rating === null ? null : Math.round(ratings._avg.rating * 10) / 10,
      ratedTickets: ratings._count.rating,
      answeredWithinDayPct: minutes.length ? Math.round((withinDay / minutes.length) * 100) : null,
      medianResolutionMinutes: resolution,
      reopenedTickets: opened.filter((t) => t.reopenCount > 0).length,
      byCategory,
      byAdmin,
      awaitingFirstResponse: awaiting.length,
      oldestAwaitingHours: oldest
        ? Math.round((now.getTime() - oldest.createdAt.getTime()) / 3_600_000)
        : null,
    };
  }
}
