import { z } from 'zod';

import { UserRoles } from './enums';
import { Permissions, type Permission } from './permissions';

import type { UserRole } from './enums';

/**
 * Roles personalizados por tenant (RBAC v1). Un rol custom define un conjunto
 * de permisos del catálogo + un `baseRole` enum de respaldo para los endpoints
 * que aún autorizan por `@Roles`.
 */
export const CreateTenantRoleSchema = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(200).optional(),
  permissions: z.array(z.enum(Permissions)).default([]),
  baseRole: z.enum(UserRoles).default('staff'),
});
export type CreateTenantRoleInput = z.infer<typeof CreateTenantRoleSchema>;

export const UpdateTenantRoleSchema = CreateTenantRoleSchema.partial().refine(
  (v) => Object.values(v).some((field) => field !== undefined),
  { message: 'Debes enviar al menos un campo' },
);
export type UpdateTenantRoleInput = z.infer<typeof UpdateTenantRoleSchema>;

/** Asignar/quitar un rol custom a un usuario (`null` = volver al rol enum). */
export const AssignTenantRoleSchema = z.object({
  tenantRoleId: z.string().uuid().nullable(),
});
export type AssignTenantRoleInput = z.infer<typeof AssignTenantRoleSchema>;

/**
 * DELETE /settings/roles/:id — a qué pasan quienes tenían el rol: otro rol a
 * medida o un rol de serie. Obligatorio si alguien lo tiene (o está invitado).
 */
export const DeleteTenantRoleQuerySchema = z.object({
  moveTo: z.union([z.string().uuid(), z.enum(['manager', 'staff', 'readonly'])]).optional(),
});
export type DeleteTenantRoleQuery = z.infer<typeof DeleteTenantRoleQuerySchema>;

/** Permisos por local: locales a los que se restringe un usuario ([] = todos). */
export const AssignUserFacilitiesSchema = z.object({
  facilityIds: z.array(z.string().uuid()).max(200),
});
export type AssignUserFacilitiesInput = z.infer<typeof AssignUserFacilitiesSchema>;

export interface TenantRoleDto {
  id: string;
  name: string;
  description: string | null;
  permissions: Permission[];
  baseRole: UserRole;
  /** Nº de usuarios con este rol asignado. */
  userCount: number;
  /** Invitaciones sin aceptar que dan este rol. */
  invitationCount: number;
  createdAt: string;
  updatedAt: string;
}
