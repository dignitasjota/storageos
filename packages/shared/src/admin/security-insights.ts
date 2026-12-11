import { z } from 'zod';

import { SecurityEventTypeEnum, type SecurityEventTypeValue } from './schemas';

import type { SecurityEventDto } from './types';

/** El bloqueo automático cuenta los fallos de esta última hora. */
export const AUTO_BLOCK_WINDOW_MINUTES = 60;
/** Quitado a mano un bloqueo, esa IP no se vuelve a bloquear sola en estos días. */
export const AUTO_BLOCK_UNDO_DAYS = 7;

export const SecurityEventGroupByEnum = z.enum(['ip', 'email']);
export type SecurityEventGroupBy = z.infer<typeof SecurityEventGroupByEnum>;

const groupFilters = {
  by: SecurityEventGroupByEnum,
  eventType: SecurityEventTypeEnum.optional(),
  emailAttempted: z.string().trim().toLowerCase().max(320).optional(),
  ipAddress: z.string().trim().ip().optional(),
  fromDate: z.coerce.date().optional(),
  toDate: z.coerce.date().optional(),
};

export const SecurityEventGroupsSchema = z.object({
  ...groupFilters,
  page: z.coerce.number().int().min(0).max(1000).default(0),
});
export type SecurityEventGroupsInput = z.infer<typeof SecurityEventGroupsSchema>;

export const SecurityEventGroupDetailSchema = z.object({
  ...groupFilters,
  /** La IP o el email del grupo. */
  key: z.string().trim().min(1).max(320),
});
export type SecurityEventGroupDetailInput = z.infer<typeof SecurityEventGroupDetailSchema>;

/** Todos los eventos de una IP (o de un email) en una fila. */
export interface SecurityEventGroupDto {
  key: string;
  count: number;
  firstAt: string;
  lastAt: string;
  distinctEmails: number;
  distinctIps: number;
  distinctTenants: number;
  types: Array<{ eventType: SecurityEventTypeValue; count: number }>;
}

export interface SecurityEventGroupsDto {
  items: SecurityEventGroupDto[];
  nextPage: number | null;
}

/** Una cuenta a la que se refiere un evento. */
export interface SecurityPersonDto {
  kind: 'team' | 'customer' | 'super_admin';
  id: string;
  name: string;
  email: string;
  /** Rol en su negocio o en el panel (null en un inquilino). */
  role: string | null;
  tenantId: string | null;
  tenantName: string | null;
}

export interface SecurityEventGroupDetailDto {
  browsers: Array<{ userAgent: string; count: number }>;
  tenants: Array<{ id: string; name: string }>;
  people: SecurityPersonDto[];
  /** Agrupando por IP, los emails que probó; por email, las IP desde las que llegó. */
  related: Array<{ value: string; count: number }>;
  events: SecurityEventDto[];
  total: number;
}

export interface SecurityEventDetailDto {
  event: SecurityEventDto;
  people: SecurityPersonDto[];
  /** Los demás eventos de la misma IP (los más recientes). */
  sameIp: { total: number; events: SecurityEventDto[] };
}

export interface SecurityBlockHistoryDto {
  id: string;
  kind: 'ip' | 'email';
  value: string;
  reason: string | null;
  source: 'manual' | 'auto';
  createdAt: string;
  createdByName: string | null;
  expiresAt: string | null;
  /** null = sigue en vigor. */
  endedAt: string | null;
  endedHow: 'removed' | 'expired' | 'replaced' | null;
  endedByName: string | null;
}
