import { z } from 'zod';

import type { NoticeGroupPrefDto } from '../notifications/preferences';

/** Lo que el super admin ve del bot de la plataforma (el token nunca vuelve). */
export interface AdminTelegramSettingsDto {
  configured: boolean;
  botUsername: string | null;
  webhookUrl: string;
  /** Último fallo al registrar el webhook en Telegram. */
  webhookError: string | null;
}

export const UpdateAdminTelegramSchema = z
  .object({
    /** Token de @BotFather, o vacío para quitar el bot. */
    botToken: z
      .string()
      .trim()
      .max(100)
      .regex(/^(\d{5,20}:[A-Za-z0-9_-]{20,80})?$/, 'El token no tiene el formato de @BotFather'),
  })
  .strict();
export type UpdateAdminTelegramInput = z.infer<typeof UpdateAdminTelegramSchema>;

/** Avisos por Telegram del negocio (Configuración). */
export interface TenantTelegramDto {
  /** La plataforma tiene el bot configurado. */
  available: boolean;
  enabled: boolean;
  /** Los mensajes llevan nombres e importes; si no, solo el tipo de aviso y el enlace. */
  detail: boolean;
  /** Grupo del equipo conectado y qué avisos van a él. */
  group: { title: string; linkedAt: string; prefs: NoticeGroupPrefDto[] } | null;
  members: { userId: string; name: string; linked: boolean }[];
}

export const UpdateTenantTelegramSchema = z
  .object({ enabled: z.boolean().optional(), detail: z.boolean().optional() })
  .strict();
export type UpdateTenantTelegramInput = z.infer<typeof UpdateTenantTelegramSchema>;

/** El Telegram de quien ha iniciado sesión. */
export interface MyTelegramDto {
  /** El negocio lo tiene en su plan, encendido, y la plataforma tiene bot. */
  available: boolean;
  linked: boolean;
  /** El chat conectado (su nombre en Telegram) y desde cuándo. */
  chat?: { name: string; linkedAt: string };
}

/** Enlace de un solo uso que abre el bot (caduca en 15 minutos). */
export interface TelegramLinkDto {
  url: string;
}
