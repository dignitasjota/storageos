import { AsyncLocalStorage } from 'node:async_hooks';

import {
  type AdminAlertChannel,
  type AdminAlertChannelsOff,
  type AdminQuietHours,
  ADMIN_ALERT_TYPE_INFO,
  isAdminAlertType,
  isAlertChannelOn,
  isInQuietHours,
  parseAlertChannelsOff,
  quietHoursEnd,
} from '@storageos/shared';

import type { PrismaAdminService } from '../database/prisma-admin.service';
import type { Prisma } from '@storageos/database';

/** Quien pulsa un botón de «Enviar ahora» o «Probar». */
export interface ManualAlert {
  authorName: string | null;
}

const manual = new AsyncLocalStorage<ManualAlert>();

/** El envío en curso lo ha pedido una persona (null = automático). */
export function manualAlert(): ManualAlert | null {
  return manual.getStore() ?? null;
}

/** Ejecuta `fn` saltándose la tabla de canales y el silencio, sin autor. */
export function bypassDelivery<T>(fn: () => Promise<T>): Promise<T> {
  return manual.run({ authorName: null }, fn);
}

/**
 * Ejecuta un envío pedido a mano: sale ahora (sin tabla de canales ni horas de
 * silencio) y en el historial queda quién lo lanzó.
 */
export async function runManualAlert<T>(
  admin: PrismaAdminService,
  superAdminId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const who = await admin.superAdmin.findUnique({
    where: { id: superAdminId },
    select: { fullName: true, email: true },
  });
  return manual.run({ authorName: who?.fullName || who?.email || null }, fn);
}

export interface AlertDeliveryPrefs {
  channelsOff: AdminAlertChannelsOff;
  quiet: AdminQuietHours;
  reminderHours: number | null;
  resolvedNotices: boolean;
}

export async function loadDeliveryPrefs(admin: PrismaAdminService): Promise<AlertDeliveryPrefs> {
  const row = await admin.platformAlertSettings.findFirst({
    select: {
      channelsOff: true,
      quietEnabled: true,
      quietStart: true,
      quietEnd: true,
      reminderHours: true,
      resolvedNoticesEnabled: true,
    },
  });
  return {
    channelsOff: parseAlertChannelsOff(row?.channelsOff),
    quiet: {
      enabled: row?.quietEnabled ?? false,
      start: row?.quietStart ?? '22:00',
      end: row?.quietEnd ?? '08:00',
    },
    reminderHours: row?.reminderHours ?? null,
    resolvedNotices: row?.resolvedNoticesEnabled ?? false,
  };
}

export type DeliveryDecision =
  | { action: 'send' }
  | { action: 'off' }
  | { action: 'hold'; releaseAt: Date };

/**
 * Qué hacer con un aviso (`kind` = su fila de la tabla) por un canal. Lo que no
 * está en la tabla (pruebas, envíos a mano) y lo crítico salen siempre.
 */
export function decideDelivery(
  prefs: AlertDeliveryPrefs,
  kind: string,
  channel: AdminAlertChannel,
  now = new Date(),
): DeliveryDecision {
  if (manualAlert() || !isAdminAlertType(kind)) return { action: 'send' };
  if (!isAlertChannelOn(prefs.channelsOff, kind, channel)) return { action: 'off' };
  if (!ADMIN_ALERT_TYPE_INFO[kind].critical && isInQuietHours(now, prefs.quiet)) {
    return { action: 'hold', releaseAt: quietHoursEnd(now, prefs.quiet) };
  }
  return { action: 'send' };
}

export async function holdAlert(
  admin: PrismaAdminService,
  channel: AdminAlertChannel,
  kind: string,
  payload: Prisma.InputJsonValue,
  releaseAt: Date,
): Promise<void> {
  await admin.platformAlertHeld.create({ data: { channel, kind, payload, releaseAt } });
}

/**
 * Minutos entre recordatorios de un problema abierto: lo que haya elegido el
 * super admin o el ritmo propio del aviso. 0 = no recordar.
 */
export function reminderMinutes(reminderHours: number | null, defaultHours: number): number {
  return (reminderHours ?? defaultHours) * 60;
}
