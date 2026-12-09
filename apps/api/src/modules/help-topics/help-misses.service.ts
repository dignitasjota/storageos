import { Injectable, NotFoundException } from '@nestjs/common';
import { cleanHelpMissQuery, normalizeHelpText, type HelpMissKind } from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';

import type { AdminHelpMissDto, ReportHelpMissInput } from '@storageos/shared';

const UUID_SEGMENT = /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi;

/** La ruta de una pantalla sin ids ni parámetros (`/contracts/<uuid>` → `/contracts/*`). */
function cleanRoute(raw: string): string | null {
  const path = (raw.split(/[?#]/)[0] ?? '').replace(UUID_SEGMENT, '/*');
  if (!/^\/[a-z0-9/_*-]{0,100}$/i.test(path)) return null;
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

/**
 * Lo que los tenants buscan en las guías y no encuentran: búsquedas de «Cómo
 * funciona» sin resultado, pantallas sin guía donde se pulsa «?» (o se pide
 * una) y preguntas al asistente sin guía. Sin tenant ni usuario: solo un
 * contador por texto, para decidir qué guía escribir después.
 */
@Injectable()
export class HelpMissesService {
  constructor(private readonly admin: PrismaAdminService) {}

  /** Apunta una búsqueda sin resultado. No lanza: nunca debe romper la pantalla. */
  async record(input: ReportHelpMissInput): Promise<void> {
    const query =
      input.kind === 'route' ? cleanRoute(input.query) : cleanHelpMissQuery(input.query);
    if (!query) return;
    const key = normalizeHelpText(query);
    if (!key) return;
    const requested = input.requested ? 1 : 0;
    try {
      await this.admin.$executeRaw`
        INSERT INTO platform_help_misses (kind, "key", query, requested_count)
        VALUES (${input.kind}, ${key}, ${query}, ${requested})
        ON CONFLICT (kind, "key") DO UPDATE SET
          count = platform_help_misses.count + 1,
          requested_count = platform_help_misses.requested_count + ${requested},
          last_seen_at = now(),
          resolved_at = NULL`;
    } catch {
      /* apuntar una búsqueda no debe fallar nunca */
    }
  }

  async list(): Promise<AdminHelpMissDto[]> {
    const rows = await this.admin.platformHelpMiss.findMany({
      orderBy: [{ requestedCount: 'desc' }, { count: 'desc' }, { lastSeenAt: 'desc' }],
      take: 200,
    });
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind as HelpMissKind,
      query: r.query,
      count: r.count,
      requestedCount: r.requestedCount,
      firstSeenAt: r.firstSeenAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
      resolvedAt: r.resolvedAt?.toISOString() ?? null,
    }));
  }

  /** Lo da por atendido; vuelve a salir si se repite. */
  async resolve(id: string): Promise<void> {
    const { count } = await this.admin.platformHelpMiss.updateMany({
      where: { id },
      data: { resolvedAt: new Date() },
    });
    if (count === 0) throw new NotFoundException({ code: 'help_miss_not_found' });
  }

  async remove(id: string): Promise<void> {
    const { count } = await this.admin.platformHelpMiss.deleteMany({ where: { id } });
    if (count === 0) throw new NotFoundException({ code: 'help_miss_not_found' });
  }
}
