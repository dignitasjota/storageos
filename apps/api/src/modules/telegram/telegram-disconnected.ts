import type { PrismaAdminService } from '../database/prisma-admin.service';

/** Por qué se ha caído una conexión sin que lo pidiera quien la gestiona. */
export type TelegramDisconnectReason = 'blocked' | 'stopped' | 'bot_changed';

const WHY: Record<TelegramDisconnectReason, string> = {
  blocked: 'El bot se ha bloqueado o lo han sacado del chat.',
  stopped: 'Alguien ha escrito /stop en el chat.',
  bot_changed: 'TrasterOS ha cambiado de bot y hay que volver a conectarlo.',
};

/**
 * Aviso en la campana de que han dejado de llegar los avisos por Telegram: a la
 * persona, o a los propietarios si era el grupo del equipo. Solo en la campana
 * (el tipo no va al móvil). No lanza.
 */
export async function noticeTelegramDisconnected(
  admin: PrismaAdminService,
  chats: { tenantId: string; userId: string | null }[],
  reason: TelegramDisconnectReason,
): Promise<void> {
  for (const chat of chats) {
    const group = !chat.userId;
    const recipients = chat.userId
      ? [chat.userId]
      : (
          await admin.user.findMany({
            where: { tenantId: chat.tenantId, role: 'owner', isActive: true },
            select: { id: true },
          })
        ).map((u) => u.id);
    if (recipients.length === 0) continue;
    await admin.notification
      .createMany({
        data: recipients.map((userId) => ({
          tenantId: chat.tenantId,
          userId,
          type: 'telegram.disconnected',
          title: group
            ? 'El grupo de Telegram ya no recibe avisos'
            : 'Tu Telegram ya no recibe avisos',
          body: `${WHY[reason]} Vuelve a conectarlo cuando quieras.`,
          link: group ? '/settings/telegram' : '/settings/profile?tab=notices',
        })),
      })
      .catch(() => undefined);
  }
}

/**
 * Aviso en la campana de que se ha conectado un Telegram: si no lo ha hecho
 * quien cree, puede quitarlo. A la persona, o a los propietarios si es el
 * grupo del equipo. No lanza.
 */
export async function noticeTelegramConnected(
  admin: PrismaAdminService,
  chat: { tenantId: string; userId: string | null; title: string },
): Promise<void> {
  const group = !chat.userId;
  const recipients = chat.userId
    ? [chat.userId]
    : (
        await admin.user.findMany({
          where: { tenantId: chat.tenantId, role: 'owner', isActive: true },
          select: { id: true },
        })
      ).map((u) => u.id);
  if (recipients.length === 0) return;
  await admin.notification
    .createMany({
      data: recipients.map((userId) => ({
        tenantId: chat.tenantId,
        userId,
        type: 'telegram.connected',
        title: group
          ? 'Un grupo de Telegram recibe ahora los avisos'
          : 'Un Telegram recibe ahora tus avisos',
        body: `Conectado: ${chat.title}. Si no has sido tú ni tu equipo, desconéctalo.`,
        link: group ? '/settings/telegram' : '/settings/profile?tab=notices',
      })),
    })
    .catch(() => undefined);
}
