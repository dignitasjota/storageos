import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { APP_LOCK_IDLE_MINUTES } from '@storageos/shared';
import { ExtractJwt, Strategy } from 'passport-jwt';

import { PrismaAdminService } from '../../database/prisma-admin.service';
import { familyWhere } from '../session-family';

import type { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import type { Env } from '../../../config/env.schema';
import type { Permission, UserRole } from '@storageos/shared';
import type { Request } from 'express';

interface RawAccessPayload {
  sub: string;
  tenantId: string;
  role: UserRole;
  permissions?: Permission[];
  facilityScope?: string[] | null;
  /** Rol personalizado con el que se emitió (tokens anteriores no lo llevan). */
  trid?: string | null;
  /** Familia de la sesión (los tokens anteriores no la llevan). */
  sid?: string;
  purpose?: string;
  impersonationId?: string;
  /** Emisión en milisegundos (los tokens anteriores no lo llevan). */
  ims?: number;
  iat: number;
  exp: number;
}

/**
 * Alcance por local a partir de las asignaciones: sin asignaciones, todos
 * (`null`); los locales borrados no cuentan. Si solo quedan locales borrados,
 * la persona sigue restringida y no ve ninguno (`[]`), nunca todos.
 */
export function liveFacilityScope(
  rows: { facilityId: string; facility: { deletedAt: Date | null } }[],
): string[] | null {
  if (rows.length === 0) return null;
  return rows.filter((r) => r.facility.deletedAt === null).map((r) => r.facilityId);
}

function samePermissions(a: readonly string[], b: readonly string[]): boolean {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((p) => y.has(p));
}

/**
 * El servidor bloquea algo más tarde que la pantalla: aquí «uso» son las
 * peticiones (se anotan como mucho una por minuto), no los toques.
 */
export const APP_LOCK_SERVER_IDLE_MS = (APP_LOCK_IDLE_MINUTES + 3) * 60_000;
const APP_ACTIVITY_WRITE_MS = 60_000;
/** Se reconecta sola con la app en segundo plano: no es actividad. */
const BACKGROUND_PATHS = ['/realtime/stream'];

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    config: ConfigService<Env, true>,
    private readonly admin: PrismaAdminService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get('JWT_ACCESS_SECRET', { infer: true }),
      passReqToCallback: true,
    });
  }

  /**
   * Passport llama a `validate(payload)` despues de verificar la firma.
   * Lo que devolvamos aqui acaba en `request.user`.
   *
   * Un JWT de impersonación (`purpose: 'impersonation'`) es, por diseño, un
   * access token normal — `ImpersonationService` lo firma así a propósito
   * para que el resto de guards lo acepten sin tocar nada. Pero eso significa
   * que, una vez emitido, es indistinguible de cualquier otro y vive hasta su
   * `exp` SIN que nada pueda cortarlo antes (el registro `ImpersonationLog`
   * es solo auditoría, no se consulta). Aquí, y SOLO para este tipo de token
   * (el resto de requests no paga el round-trip extra), se comprueba en cada
   * petición si la sesión fue revocada — así el "kill switch" del panel
   * admin (`AdminImpersonationAuditService.revoke`) invalida el token ya
   * emitido de verdad, no solo el registro.
   */
  async validate(req: Request, payload: RawAccessPayload): Promise<AuthenticatedUser> {
    let impersonation: AuthenticatedUser['impersonation'];
    if (payload.purpose === 'impersonation' && payload.impersonationId) {
      const log = await this.admin.impersonationLog.findUnique({
        where: { id: payload.impersonationId },
        select: {
          revokedAt: true,
          readOnly: true,
          expiresAt: true,
          tenantId: true,
          superAdmin: { select: { role: true } },
        },
      });
      if (!log || log.revokedAt) {
        throw new UnauthorizedException({
          code: 'impersonation_revoked',
          message: 'La sesión de impersonación fue revocada',
        });
      }
      const demo =
        (await this.admin.platformSalesSettings.count({
          where: { demoTenantId: log.tenantId },
        })) > 0;
      impersonation = {
        id: payload.impersonationId,
        readOnly: log.readOnly,
        expiresAt: log.expiresAt,
        demo,
        maskIdentity: !demo && log.superAdmin?.role !== 'superadmin',
      };
    }
    // El token dura 15 minutos: sin esta comprobación, un usuario desactivado o
    // con menos permisos seguía usando el que tenía hasta que caducara.
    const user = await this.admin.user.findUnique({
      where: { id: payload.sub },
      select: {
        tenantId: true,
        isActive: true,
        role: true,
        tenantRoleId: true,
        tokensValidAfter: true,
        tenantRole: { select: { permissions: true } },
        facilities: { select: { facilityId: true, facility: { select: { deletedAt: true } } } },
        appPinHash: true,
        passkeys: { select: { id: true }, take: 1 },
        // Sin `sid` (token anterior) no se mira ninguna.
        sessions: {
          where: payload.sid
            ? { revokedAt: null, ...familyWhere(payload.sid) }
            : { id: { in: [] } },
          select: { appActiveAt: true },
        },
      },
    });
    if (!user || !user.isActive || user.tenantId !== payload.tenantId) {
      throw new UnauthorizedException({
        code: 'account_unavailable',
        message: 'La cuenta ya no está disponible',
      });
    }
    // Se cerraron todas sus sesiones (él mismo, el propietario o el soporte):
    // los tokens anteriores dejan de valer al momento. Con `ims` se compara en
    // milisegundos; un token antiguo sin él, en segundos como el `iat`.
    if (
      !impersonation &&
      user.tokensValidAfter &&
      (typeof payload.ims === 'number'
        ? payload.ims < user.tokensValidAfter.getTime()
        : payload.iat < Math.floor(user.tokensValidAfter.getTime() / 1000))
    ) {
      throw new UnauthorizedException({
        code: 'session_revoked',
        message: 'La sesión se ha cerrado. Vuelve a entrar.',
      });
    }
    // Rol cambiado: se rechaza y la web pide un token nuevo con los permisos
    // actuales. La sesión de soporte lleva su propio rol (solo lectura).
    if (
      !impersonation &&
      (user.role !== payload.role ||
        (payload.trid !== undefined && (payload.trid ?? null) !== user.tenantRoleId))
    ) {
      throw new UnauthorizedException({
        code: 'session_outdated',
        message: 'Tus permisos han cambiado. Vuelve a cargar la página.',
      });
    }
    // Se editaron los permisos del rol a medida: el token ya no los refleja.
    if (
      !impersonation &&
      user.role !== 'owner' &&
      user.tenantRole &&
      payload.permissions &&
      !samePermissions(payload.permissions, user.tenantRole.permissions)
    ) {
      throw new UnauthorizedException({
        code: 'session_outdated',
        message: 'Tus permisos han cambiado. Vuelve a cargar la página.',
      });
    }
    const sessionId = impersonation ? undefined : payload.sid;
    let appLocked = false;
    if (sessionId) {
      // Se cerró esa sesión (desde Perfil, al salir, al cambiar la contraseña,
      // por reuso del refresh…): su token deja de valer sin esperar a caducar.
      if (user.sessions.length === 0) {
        throw new UnauthorizedException({
          code: 'session_revoked',
          message: 'La sesión se ha cerrado. Vuelve a entrar.',
        });
      }
      appLocked = await this.checkAppLock(req, payload, sessionId, user);
    }
    return {
      ...(sessionId ? { sessionId } : {}),
      ...(appLocked ? { appLocked } : {}),
      sub: payload.sub,
      tenantId: payload.tenantId,
      role: payload.role,
      ...(payload.permissions ? { permissions: payload.permissions } : {}),
      // De la base de datos, no del token: quien crea un local lo ve al momento
      // y quitarle uno a alguien no espera a que le caduque el token. El
      // propietario ve siempre todos; sin locales asignados, también.
      facilityScope: user.role === 'owner' ? null : liveFacilityScope(user.facilities),
      ...(impersonation ? { impersonation } : {}),
    };
  }

  /**
   * Bloqueo de la app instalada: tras un rato sin uso, y si el usuario tiene
   * PIN o llave con que abrirla, la sesión solo sirve para desbloquear o salir.
   */
  private async checkAppLock(
    req: Request,
    payload: RawAccessPayload,
    sessionId: string,
    user: {
      appPinHash: string | null;
      passkeys: unknown[];
      sessions: { appActiveAt: Date | null }[];
    },
  ): Promise<boolean> {
    const times = user.sessions.flatMap((s) => (s.appActiveAt ? [s.appActiveAt.getTime()] : []));
    if (times.length === 0) return false;
    const idleFor = Date.now() - Math.max(...times);
    const canUnlock = user.appPinHash !== null || user.passkeys.length > 0;
    if (idleFor > APP_LOCK_SERVER_IDLE_MS && canUnlock) return true;
    if (idleFor > APP_ACTIVITY_WRITE_MS && !BACKGROUND_PATHS.some((p) => req.path.endsWith(p))) {
      await this.admin.session.updateMany({
        where: {
          tenantId: payload.tenantId,
          userId: payload.sub,
          revokedAt: null,
          appActiveAt: { not: null },
          ...familyWhere(sessionId),
        },
        data: { appActiveAt: new Date() },
      });
    }
    return false;
  }
}
