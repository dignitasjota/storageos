import { Injectable, Logger } from '@nestjs/common';

import {
  markAdminNotificationRead,
  markAllAdminNotificationsRead,
  pageAdminNotifications,
  unreadAdminNotifications,
} from '../../../common/super-admin-notifications';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { claimAlert } from '../alert-state';

import type { SuperAdminNotificationDto } from '@storageos/shared';

interface NotifyInput {
  type: string;
  title: string;
  body?: string | null;
  link?: string | null;
}

/**
 * Avisos del equipo comercial. Los de un comercial llevan destinatario (solo
 * los ve él, en su campana y su móvil); los de la dirección van sin él, al
 * feed de siempre del panel de administración.
 */
@Injectable()
export class SalesNotifyService {
  private readonly logger = new Logger(SalesNotifyService.name);

  constructor(private readonly admin: PrismaAdminService) {}

  /** Aviso personal de un comercial. */
  async rep(repId: string, input: NotifyInput): Promise<void> {
    await this.admin.superAdminNotification
      .create({
        data: {
          type: input.type,
          title: input.title.slice(0, 200),
          body: input.body?.slice(0, 1000) ?? null,
          link: input.link ?? null,
          recipientId: repId,
        },
      })
      .catch((err: unknown) => this.logger.warn(`Aviso al comercial ${repId}: ${String(err)}`));
  }

  /** Aviso a la dirección (feed común del panel de administración). */
  async team(input: NotifyInput): Promise<void> {
    await this.admin.superAdminNotification
      .create({
        data: {
          type: input.type,
          title: input.title.slice(0, 200),
          body: input.body?.slice(0, 1000) ?? null,
          link: input.link ?? null,
        },
      })
      .catch((err: unknown) => this.logger.warn(`Aviso a la dirección: ${String(err)}`));
  }

  /** Aviso que solo sale una vez cada `minutes` para el mismo asunto. */
  async repOnce(repId: string, key: string, minutes: number, input: NotifyInput): Promise<boolean> {
    if (!(await claimAlert(this.admin, 'sales', `${repId}:${key}`, minutes))) return false;
    await this.rep(repId, input);
    return true;
  }

  // ------------------------------------------------------- campana del comercial

  async page(
    repId: string,
    args: { cursor?: string; limit?: number; unread?: boolean },
  ): Promise<{ items: SuperAdminNotificationDto[]; nextCursor: string | null }> {
    return pageAdminNotifications(this.admin, { scope: 'personal', viewerId: repId, ...args });
  }

  async unreadCount(repId: string): Promise<{ count: number }> {
    return { count: await unreadAdminNotifications(this.admin, 'personal', repId) };
  }

  async markRead(repId: string, id: string): Promise<void> {
    await markAdminNotificationRead(this.admin, 'personal', repId, id);
  }

  async markAllRead(repId: string): Promise<void> {
    await markAllAdminNotificationsRead(this.admin, 'personal', repId);
  }
}
