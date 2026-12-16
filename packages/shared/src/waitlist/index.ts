import { z } from 'zod';

import { utmFields } from '../communications/schemas';

/** `expired` = se le avisó y no respondió a tiempo: el hueco pasó al siguiente. */
export type WaitlistStatus = 'waiting' | 'notified' | 'converted' | 'cancelled' | 'expired';

/** Alta en la lista de espera de un tipo de trastero de un local. */
export const CreateWaitlistEntrySchema = z.object({
  facilityId: z.string().uuid(),
  unitTypeId: z.string().uuid(),
  /** Cliente existente (opcional); si no, basta el contacto libre. */
  customerId: z.string().uuid().optional(),
  contactName: z.string().trim().min(1).max(200),
  contactEmail: z.string().trim().email(),
  contactPhone: z.string().trim().max(40).optional(),
  notes: z.string().trim().max(1000).optional(),
});
export type CreateWaitlistEntryInput = z.infer<typeof CreateWaitlistEntrySchema>;

/** Cambio de estado manual de una entrada (marcar convertida o cancelada). */
export const UpdateWaitlistEntrySchema = z.object({
  status: z.enum(['converted', 'cancelled']),
});
export type UpdateWaitlistEntryInput = z.infer<typeof UpdateWaitlistEntrySchema>;

/**
 * Alta pública en la lista de espera (visitante de la web, sin sesión). No lleva
 * `customerId`: es captación self-service. `website` es un honeypot anti-bot.
 */
export const PublicJoinWaitlistSchema = z.object({
  facilityId: z.string().uuid(),
  unitTypeId: z.string().uuid(),
  contactName: z.string().trim().min(1).max(200),
  contactEmail: z.string().trim().email(),
  contactPhone: z.string().trim().max(40).optional(),
  /** Honeypot: debe llegar vacío; si trae valor, es un bot → se descarta. */
  website: z.string().optional(),
  /** De dónde vino la visita y su primera página (lo guarda el navegador). */
  ...utmFields,
});
export type PublicJoinWaitlistInput = z.infer<typeof PublicJoinWaitlistSchema>;

export interface PublicWaitlistOptionsUnitTypeDto {
  id: string;
  name: string;
  priceMonthly: number;
  /** Nº de trasteros disponibles ahora (0 = agotado → tiene sentido la cola). */
  available: number;
}

/** Catálogo público para el alta en la cola: locales + todos sus tipos activos. */
export interface PublicWaitlistOptionsDto {
  tenantName: string;
  facilities: {
    id: string;
    name: string;
    /** Slug público del local (`/reservar/<slug>` en el dominio propio), o null. */
    publicSlug: string | null;
    unitTypes: PublicWaitlistOptionsUnitTypeDto[];
  }[];
}

export interface WaitlistEntryDto {
  id: string;
  facilityId: string;
  facilityName: string;
  unitTypeId: string;
  unitTypeName: string;
  customerId: string | null;
  contactName: string;
  contactEmail: string;
  contactPhone: string | null;
  status: WaitlistStatus;
  notifiedAt: string | null;
  notes: string | null;
  /** Trastero guardado para esta persona mientras dura el aviso. */
  heldUnitId: string | null;
  heldUnitCode: string | null;
  /** Hasta cuándo se le guarda el trastero. */
  holdExpiresAt: string | null;
  /** Posición en la cola de ese local y tamaño (solo en espera). */
  position: number | null;
  /** Trastero con baja pedida reservado para esta persona. */
  preassignedUnitId: string | null;
  preassignedUnitCode: string | null;
  /** ¿Hay un trastero libre de su tamaño ahora mismo? */
  freeUnitAvailable: boolean;
  assignedToUserId: string | null;
  createdAt: string;
}

// --- Portal del inquilino -----------------------------------------------------

/** Alta del inquilino (con sesión de portal) en la cola de un (local, tipo). */
export const PortalJoinWaitlistSchema = z.object({
  facilityId: z.string().uuid(),
  unitTypeId: z.string().uuid(),
});
export type PortalJoinWaitlistInput = z.infer<typeof PortalJoinWaitlistSchema>;

export interface PortalWaitlistEntryDto {
  id: string;
  facilityId: string;
  facilityName: string;
  unitTypeId: string;
  unitTypeName: string;
  /** `waiting` = en cola · `notified` = ya se le avisó de un hueco libre. */
  status: 'waiting' | 'notified';
  /** Hasta cuándo se le guarda el trastero que se ha liberado. */
  holdUntil: string | null;
  createdAt: string;
}

/**
 * Vista del portal: tipos AGOTADOS de los locales donde el inquilino tiene un
 * contrato vivo (a los que tiene sentido apuntarse) + sus altas vigentes.
 */
export interface PortalWaitlistDto {
  options: {
    facilityId: string;
    facilityName: string;
    /** `taxRate`: IVA del alquiler (21 % trastero, 0 % vivienda). */
    unitTypes: { id: string; name: string; priceMonthly: number; taxRate: number }[];
  }[];
  entries: PortalWaitlistEntryDto[];
}
