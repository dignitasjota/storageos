import { Prisma } from '@storageos/database';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

export interface TicketActivity {
  /** Primer mensaje del negocio sin contestar (null si no hay ninguno pendiente). */
  firstUnanswered: Date | null;
  lastTenantMessage: Date | null;
}

/**
 * Lo que el negocio ha escrito en cada ticket. Lo comparten la bandeja de
 * soporte y «Hoy» para medir la espera igual: desde el primer mensaje suyo que
 * no tiene respuesta del equipo (las notas internas no cuentan).
 */
export async function ticketActivity(
  admin: PrismaAdminService,
  ticketIds: string[],
): Promise<Map<string, TicketActivity>> {
  if (ticketIds.length === 0) return new Map();
  const rows = await admin.$queryRaw<
    { ticket_id: string; first_unanswered: Date | null; last_tenant: Date | null }[]
  >`
    SELECT m.ticket_id,
           min(m.created_at) FILTER (
             WHERE m.author_user_id IS NOT NULL
               AND m.created_at > COALESCE(a.at, '-infinity'::timestamptz)
           ) AS first_unanswered,
           max(m.created_at) FILTER (WHERE m.author_user_id IS NOT NULL) AS last_tenant
    FROM support_ticket_messages m
    LEFT JOIN (
      SELECT ticket_id, max(created_at) AS at
      FROM support_ticket_messages
      WHERE author_admin_id IS NOT NULL AND is_internal = false
        AND ticket_id IN (${Prisma.join(ticketIds.map((id) => Prisma.sql`${id}::uuid`))})
      GROUP BY ticket_id
    ) a ON a.ticket_id = m.ticket_id
    WHERE m.ticket_id IN (${Prisma.join(ticketIds.map((id) => Prisma.sql`${id}::uuid`))})
    GROUP BY m.ticket_id`;
  return new Map(
    rows.map((r) => [
      r.ticket_id,
      { firstUnanswered: r.first_unanswered, lastTenantMessage: r.last_tenant },
    ]),
  );
}

export function waitingSinceOf(createdAt: Date, activity: TicketActivity | undefined): Date {
  return activity?.firstUnanswered ?? activity?.lastTenantMessage ?? createdAt;
}
