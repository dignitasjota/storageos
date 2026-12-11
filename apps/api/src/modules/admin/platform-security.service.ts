import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaAdminService } from '../database/prisma-admin.service';

import { adminTwoFactorDeadline } from './admin-two-factor-policy';

import type {
  PlatformSecuritySettingsDto,
  UpdatePlatformSecuritySettingsInput,
} from '@storageos/shared';

/** Política de acceso al panel admin: 2FA obligatoria, alertas y bloqueo automático. */
@Injectable()
export class PlatformSecurityService {
  constructor(private readonly admin: PrismaAdminService) {}

  async get(): Promise<PlatformSecuritySettingsDto> {
    const [row, without] = await Promise.all([
      this.admin.platformSecuritySettings.findFirst(),
      this.admin.superAdmin.findMany({
        // Un comercial exento no está obligado: no cuenta como pendiente.
        where: {
          isActive: true,
          twoFactorEnabled: false,
          NOT: { role: 'sales', salesTwoFactorExempt: true },
        },
        select: { id: true, fullName: true, email: true },
        orderBy: { fullName: 'asc' },
      }),
    ]);
    const since = row?.requireAdminTwoFactor ? row.adminTwoFactorRequiredSince : null;
    return {
      requireAdminTwoFactor: row?.requireAdminTwoFactor ?? false,
      adminTwoFactorGraceDays: row?.adminTwoFactorGraceDays ?? 7,
      adminTwoFactorRequiredSince: row?.adminTwoFactorRequiredSince?.toISOString() ?? null,
      alertCooldownMinutes: row?.alertCooldownMinutes ?? 60,
      autoBlockEnabled: row?.autoBlockEnabled ?? false,
      autoBlockThreshold: row?.autoBlockThreshold ?? 30,
      autoBlockHours: row?.autoBlockHours ?? 24,
      adminsWithoutTwoFactor: without.length,
      adminsWithoutTwoFactorList: without,
      adminTwoFactorDeadline:
        since && row ? (adminTwoFactorDeadline(row, since)?.toISOString() ?? null) : null,
    };
  }

  /**
   * Cambiar la obligación (activarla o quitarla) o su plazo exige tener la
   * verificación en dos pasos: quien la activa sin tenerla se dejaría fuera, y
   * quien aún está en plazo no debe poder quitársela de encima.
   */
  async update(
    actorId: string,
    input: UpdatePlatformSecuritySettingsInput,
  ): Promise<PlatformSecuritySettingsDto> {
    const row = await this.admin.platformSecuritySettings.findFirst();
    const wasRequired = row?.requireAdminTwoFactor ?? false;
    const required = input.requireAdminTwoFactor ?? wasRequired;
    const graceDays = input.adminTwoFactorGraceDays ?? row?.adminTwoFactorGraceDays ?? 7;
    const changesPolicy =
      required !== wasRequired || (wasRequired && graceDays !== row?.adminTwoFactorGraceDays);
    if (changesPolicy) {
      const actor = await this.admin.superAdmin.findUniqueOrThrow({
        where: { id: actorId },
        select: { twoFactorEnabled: true },
      });
      if (!actor.twoFactorEnabled) {
        throw new BadRequestException({
          code: 'own_two_factor_required',
          message: 'Activa antes tu verificación en dos pasos',
        });
      }
    }
    const data = {
      requireAdminTwoFactor: required,
      adminTwoFactorGraceDays: graceDays,
      ...(input.alertCooldownMinutes !== undefined
        ? { alertCooldownMinutes: input.alertCooldownMinutes }
        : {}),
      ...(input.autoBlockEnabled !== undefined ? { autoBlockEnabled: input.autoBlockEnabled } : {}),
      ...(input.autoBlockThreshold !== undefined
        ? { autoBlockThreshold: input.autoBlockThreshold }
        : {}),
      ...(input.autoBlockHours !== undefined ? { autoBlockHours: input.autoBlockHours } : {}),
      adminTwoFactorRequiredSince: !required
        ? null
        : !wasRequired
          ? new Date()
          : (row?.adminTwoFactorRequiredSince ?? new Date()),
    };
    if (row) {
      await this.admin.platformSecuritySettings.update({ where: { id: row.id }, data });
    } else {
      await this.admin.platformSecuritySettings.create({ data });
    }
    return this.get();
  }
}
