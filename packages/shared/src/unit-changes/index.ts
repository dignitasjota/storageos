import { z } from 'zod';

import { calendarDate } from '../common/calendar-date';

/** Solicitud de cambio/upgrade de trastero desde el portal del inquilino. */
export const PortalUnitChangeRequestSchema = z
  .object({
    /** Contrato/trastero actual sobre el que pide el cambio (opcional). */
    contractId: z.string().uuid().optional(),
    /** Trastero libre del mismo local al que quiere cambiarse (autoservicio). */
    targetUnitId: z.string().uuid().optional(),
    /** Desde cuándo quiere el cambio (YYYY-MM-DD). */
    desiredDate: calendarDate.optional(),
    note: z.string().trim().max(1000).default(''),
  })
  .refine((v) => !!v.targetUnitId || v.note.length >= 5, {
    message: 'Elige un trastero o cuéntanos qué necesitas',
    path: ['note'],
  });
export type PortalUnitChangeRequestInput = z.infer<typeof PortalUnitChangeRequestSchema>;

/** Resolución de la solicitud por parte del staff. */
export const ResolveUnitChangeRequestSchema = z
  .object({
    status: z.enum(['handled', 'rejected']),
    resolutionNote: z.string().trim().max(1000).optional(),
  })
  .refine((v) => v.status !== 'rejected' || !!v.resolutionNote, {
    message: 'Explica al inquilino por qué no se puede',
    path: ['resolutionNote'],
  });
export type ResolveUnitChangeRequestInput = z.infer<typeof ResolveUnitChangeRequestSchema>;

export type UnitChangeRequestStatus = 'pending' | 'handled' | 'rejected' | 'cancelled';

/** Vista del inquilino (portal). */
export interface PortalUnitChangeRequestDto {
  id: string;
  contractNumber: string | null;
  /** Trastero que eligió (autoservicio). */
  targetUnitCode: string | null;
  desiredDate: string | null;
  note: string;
  status: UnitChangeRequestStatus;
  /** Cuota y fecha propuestas por el equipo, si las hay. */
  proposal: UnitChangeProposalDto | null;
  /** Motivo/nota del staff al resolver (aprobar o rechazar). */
  resolutionNote: string | null;
  createdAt: string;
}

/** Vista del staff. */
export interface UnitChangeRequestDto {
  id: string;
  customerId: string;
  customerName: string;
  contractId: string | null;
  contractNumber: string | null;
  unitCode: string | null;
  /** Trastero que eligió el inquilino y desde cuándo (autoservicio). */
  targetUnitId: string | null;
  targetUnitCode: string | null;
  /** Precio del trastero elegido (sin IVA) frente al actual. */
  targetUnitPrice: number | null;
  /** ¿Sigue libre el trastero que eligió? */
  targetUnitFree: boolean | null;
  currentPrice: number | null;
  desiredDate: string | null;
  note: string;
  status: UnitChangeRequestStatus;
  /** Cuota y fecha propuestas por el equipo, si las hay. */
  proposal: UnitChangeProposalDto | null;
  resolutionNote: string | null;
  assignedToUserId: string | null;
  createdAt: string;
  handledAt: string | null;
}

/** Lo que el equipo propone antes de hacer el traslado. */
export interface UnitChangeProposalDto {
  /** Cuota mensual sin IVA. */
  price: number;
  priceWithVat: number;
  date: string | null;
  acceptedAt: string | null;
}

export const ProposeUnitChangeSchema = z.object({
  price: z.number().positive().max(100_000).multipleOf(0.01),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .or(z.literal('')),
});
export type ProposeUnitChangeInput = z.infer<typeof ProposeUnitChangeSchema>;

export const RespondUnitChangeSchema = z.object({ accept: z.boolean() });
export type RespondUnitChangeInput = z.infer<typeof RespondUnitChangeSchema>;
