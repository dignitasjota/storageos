import { Injectable, NotFoundException } from '@nestjs/common';
import {
  NOTICE_CHANNELS,
  NOTICE_GROUP_INFO,
  NOTICE_GROUPS,
  resolveNoticeDelivery,
  resolveNoticePrefs,
  type MyNoticePrefsDto,
  type UpdateNoticePrefsInput,
} from '@storageos/shared';

import { staffPermissions, STAFF_NOTICE_USER_SELECT } from '../../common/staff-notice-recipient';
import { PrismaService } from '../database/prisma.service';

import type { Prisma } from '@storageos/database';

/** Qué avisos quiere recibir cada usuario fuera de la campana. */
@Injectable()
export class NoticePrefsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(tenantId: string, userId: string): Promise<MyNoticePrefsDto> {
    const user = await this.findUser(tenantId, userId);
    const permissions = staffPermissions(user);
    const isOwner = user.role === 'owner';
    const push = resolveNoticePrefs(user.notificationPrefs, 'push', isOwner);
    const telegram = resolveNoticePrefs(user.notificationPrefs, 'telegram', isOwner);
    return {
      delivery: resolveNoticeDelivery(user.notificationPrefs),
      groups: NOTICE_GROUPS.filter((g) => {
        const needed = NOTICE_GROUP_INFO[g].permission;
        return !needed || permissions.includes(needed);
      }).map((g) => ({
        key: g,
        label: NOTICE_GROUP_INFO[g].label,
        description: NOTICE_GROUP_INFO[g].description,
        push: push[g],
        telegram: telegram[g],
      })),
    };
  }

  /** Guarda solo lo que se cambia; lo no tocado sigue con el valor por defecto. */
  async update(
    tenantId: string,
    userId: string,
    input: UpdateNoticePrefsInput,
  ): Promise<MyNoticePrefsDto> {
    await this.prisma.withTenant(async (tx) => {
      // Bloquea la fila: dos interruptores pulsados seguidos no se pisan.
      await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
      const row = await tx.user.findFirst({
        where: { id: userId },
        select: { notificationPrefs: true },
      });
      if (!row) throw new NotFoundException('Usuario no encontrado');
      const stored = (row.notificationPrefs ?? {}) as Record<string, Record<string, unknown>>;
      const next = { ...stored };
      if (input.delivery) next['delivery'] = { ...stored['delivery'], ...input.delivery };
      for (const channel of NOTICE_CHANNELS) {
        const toggles = input[channel];
        if (toggles)
          next[channel] = { ...stored[channel], ...(toggles as Record<string, boolean>) };
      }
      await tx.user.update({
        where: { id: userId },
        data: { notificationPrefs: next as Prisma.InputJsonValue },
      });
    }, tenantId);
    return this.get(tenantId, userId);
  }

  private async findUser(tenantId: string, userId: string) {
    const user = await this.prisma.withTenant(
      (tx) => tx.user.findFirst({ where: { id: userId }, select: STAFF_NOTICE_USER_SELECT }),
      tenantId,
    );
    if (!user) throw new NotFoundException('Usuario no encontrado');
    return user;
  }
}
