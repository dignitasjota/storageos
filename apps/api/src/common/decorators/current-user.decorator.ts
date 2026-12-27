import { type ExecutionContext, createParamDecorator } from '@nestjs/common';

import type { Permission, UserRole } from '@storageos/shared';

/**
 * Payload del access token, inyectado en `request.user` por `JwtStrategy`.
 * Coincide con lo que firma `TokensService.signAccess`.
 */
export interface AuthenticatedUser {
  /** Familia de la sesión (`sid`); no la llevan la impersonación ni los tokens antiguos. */
  sessionId?: string;
  /** App instalada inactiva: solo se admiten las rutas de desbloqueo y de salida. */
  appLocked?: boolean;
  /** UUID del usuario; alias del claim `sub` del JWT. */
  sub: string;
  tenantId: string;
  role: UserRole;
  /** Permisos efectivos del usuario (del JWT). Opcional para tokens antiguos. */
  permissions?: Permission[];
  /**
   * Locales (facility IDs) a los que está restringido el usuario (permisos por
   * local). `null` o ausente = sin restricción (ve todos los locales).
   */
  facilityScope?: string[] | null;
  /** Solo si el token es una impersonación del soporte de TrasterOS. */
  impersonation?: {
    id: string;
    readOnly: boolean;
    expiresAt: Date;
    /** Es la cuenta de demostración de los comerciales (datos inventados). */
    demo?: boolean;
    /**
     * Quien entra no es superadmin: no ve los documentos de identidad de los
     * inquilinos, como en el panel admin.
     */
    maskIdentity?: boolean;
  };
}

/**
 * Decorador de parametro para extraer el user autenticado.
 *
 *   @CurrentUser() user: AuthenticatedUser
 *   @CurrentUser('tenantId') tenantId: string
 */
export const CurrentUser = createParamDecorator(
  (field: keyof AuthenticatedUser | undefined, ctx: ExecutionContext) => {
    const request = ctx.switchToHttp().getRequest<{ user?: AuthenticatedUser }>();
    if (!request.user) return undefined;
    return field ? request.user[field] : request.user;
  },
);
