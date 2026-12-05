import { BadRequestException, Injectable } from '@nestjs/common';

import { zonedDayStart, zonedNextDayStart } from '../../common/format';
import { insensitiveContains } from '../../common/insensitive-match';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { DUNNING_MARK_MANUAL, DUNNING_STEPS } from './platform-dunning-schedule';

import type { Prisma } from '@storageos/database';
import type {
  DunningDeliveryStatus,
  DunningHistoryDto,
  DunningHistoryItemDto,
  DunningHistoryQuery,
  DunningHistoryRecipientDto,
  DunningHistoryStep,
} from '@storageos/shared';

const HISTORY_STEPS: string[] = [...DUNNING_STEPS, DUNNING_MARK_MANUAL];
/** Margen para casar un aviso con sus correos en «Correos enviados». */
const BEFORE_MS = 10 * 60 * 1000;
const AFTER_MS = 15 * 60 * 1000;
const MAX_LIMIT = 100;

interface LogRow {
  tenantId: string | null;
  recipient: string;
  status: string;
  errorMessage: string | null;
  createdAt: Date;
}

/** Estado de un correo, con los de «Correos enviados». */
function statusOf(log: LogRow | undefined): DunningDeliveryStatus {
  if (!log) return 'unknown';
  if (['delivered', 'sent', 'bounced', 'failed', 'suppressed'].includes(log.status)) {
    return log.status as DunningDeliveryStatus;
  }
  return 'unknown';
}

const OK: DunningDeliveryStatus[] = ['delivered', 'sent'];

/**
 * Historial del escalado de impagos: cada recordatorio, suspensión y
 * recordatorio a mano, con lo que se reclamaba, a quién se envió y si le
 * llegó (cruzado con «Correos enviados»).
 */
@Injectable()
export class PlatformDunningHistoryService {
  constructor(private readonly admin: PrismaAdminService) {}

  async list(q: DunningHistoryQuery): Promise<DunningHistoryDto> {
    const limit = Math.min(q.limit ?? 30, MAX_LIMIT);
    const where: Prisma.PlatformDunningEventWhereInput = {
      step: q.step ? q.step : { in: HISTORY_STEPS },
      ...(q.tenantId ? { tenantId: q.tenantId } : {}),
      ...(q.search ? { tenant: { name: insensitiveContains(q.search) } } : {}),
    };
    const sentAt: Prisma.DateTimeFilter = {};
    if (q.from) sentAt.gte = zonedDayStart(q.from);
    if (q.to) sentAt.lt = zonedNextDayStart(q.to);
    if (sentAt.gte || sentAt.lt) where.sentAt = sentAt;
    if (q.cursor) {
      const [at, id] = q.cursor.split('|');
      const date = at ? new Date(at) : null;
      if (!date || Number.isNaN(date.getTime()) || !id) {
        throw new BadRequestException({ code: 'invalid_cursor', message: 'Cursor no válido' });
      }
      where.AND = [{ OR: [{ sentAt: { lt: date } }, { sentAt: date, id: { lt: id } }] }];
    }
    const rows = await this.admin.platformDunningEvent.findMany({
      where,
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: { tenant: { select: { name: true } } },
    });
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page[page.length - 1] : null;

    // Correos de impago de la ventana de la página, para casarlos.
    let logs: LogRow[] = [];
    if (page.length > 0) {
      const times = page.map((r) => r.sentAt.getTime());
      const emails = [...new Set(page.flatMap((r) => r.recipients))];
      logs = await this.admin.platformEmailLog.findMany({
        where: {
          kind: 'payment_pending',
          createdAt: {
            gte: new Date(Math.min(...times) - BEFORE_MS),
            lte: new Date(Math.max(...times) + AFTER_MS),
          },
          OR: [
            ...(emails.length ? [{ recipient: { in: emails } }] : []),
            { tenantId: { in: [...new Set(page.map((r) => r.tenantId))] } },
          ],
        },
        select: {
          tenantId: true,
          recipient: true,
          status: true,
          errorMessage: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
      });
    }

    let items: DunningHistoryItemDto[] = page.map((r) => {
      const from = r.sentAt.getTime() - BEFORE_MS;
      const to = r.sentAt.getTime() + AFTER_MS;
      const inWindow = logs.filter(
        (l) => l.createdAt.getTime() >= from && l.createdAt.getTime() <= to,
      );
      // Avisos antiguos sin destinatarios guardados: los correos del tenant.
      const addresses = r.recipients.length
        ? r.recipients
        : [...new Set(inWindow.filter((l) => l.tenantId === r.tenantId).map((l) => l.recipient))];
      const recipients: DunningHistoryRecipientDto[] = addresses.map((email) => {
        const matches = inWindow.filter((l) => l.recipient === email.toLowerCase());
        // El más cercano al aviso.
        const best = matches.sort(
          (a, b) =>
            Math.abs(a.createdAt.getTime() - r.sentAt.getTime()) -
            Math.abs(b.createdAt.getTime() - r.sentAt.getTime()),
        )[0];
        const status = statusOf(best);
        return {
          email,
          status,
          error: OK.includes(status) || status === 'unknown' ? null : (best?.errorMessage ?? null),
        };
      });
      const ok = recipients.filter((x) => OK.includes(x.status)).length;
      const known = recipients.filter((x) => x.status !== 'unknown').length;
      const delivery: DunningHistoryItemDto['delivery'] =
        known === 0
          ? 'unknown'
          : ok === recipients.length
            ? 'delivered'
            : ok > 0
              ? 'partial'
              : 'not_delivered';
      return {
        id: r.id,
        tenantId: r.tenantId,
        tenantName: r.tenant.name,
        step: r.step as DunningHistoryStep,
        sentAt: r.sentAt.toISOString(),
        amount: r.amount == null ? null : Number(r.amount),
        recipients,
        delivery,
      };
    });
    if (q.delivery === 'delivered') {
      items = items.filter((i) => i.delivery === 'delivered' || i.delivery === 'partial');
    } else if (q.delivery === 'not_delivered') {
      items = items.filter((i) => i.delivery === 'not_delivered');
    }
    return {
      items,
      nextCursor: last ? `${last.sentAt.toISOString()}|${last.id}` : null,
    };
  }
}
