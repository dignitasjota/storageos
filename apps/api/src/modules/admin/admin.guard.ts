import { isIP } from 'node:net';

import {
  CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';

import { PrismaAdminService } from '../database/prisma-admin.service';

import { adminTwoFactorDeadline } from './admin-two-factor-policy';
import {
  ALLOW_WITHOUT_TWO_FACTOR_KEY,
  REQUIRE_SUPERADMIN_KEY,
  SALES_ACCESS_KEY,
} from './require-superadmin.decorator';

import type { AuthenticatedSuperAdmin } from './current-super-admin.decorator';
import type { Env } from '../../config/env.schema';
import type { Request } from 'express';

const deniedRecently = new Map<string, number>();

/**
 * Guard explicito para los controllers `/admin/...`. Comprueba que el JWT
 * Bearer este firmado con `SUPER_ADMIN_JWT_SECRET` y tenga `purpose='superadmin'`.
 *
 * NO se registra como APP_GUARD global: los endpoints admin estan marcados
 * `@Public()` (para saltar `JwtAuthGuard` que valida tokens de tenant) y
 * usan este guard a nivel de controller con `@UseGuards(AdminGuard)`.
 *
 * Ademas aplica `@RequireSuperadmin()`: los endpoints marcados exigen
 * `role === 'superadmin'` (el rol `support` queda limitado a lectura y
 * tareas de soporte no destructivas).
 */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env, true>,
    private readonly reflector: Reflector,
    private readonly adminDb: PrismaAdminService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthenticatedSuperAdmin }>();
    const auth = req.headers.authorization ?? '';
    const match = /^Bearer (.+)$/.exec(auth);
    if (!match) {
      throw new UnauthorizedException({
        code: 'unauthorized',
        message: 'Token de super admin requerido',
      });
    }
    const token = match[1] as string;
    let payload: AuthenticatedSuperAdmin;
    try {
      payload = await this.jwt.verifyAsync<AuthenticatedSuperAdmin>(token, {
        secret: this.config.get('SUPER_ADMIN_JWT_SECRET', { infer: true }),
      });
    } catch {
      throw new UnauthorizedException({
        code: 'unauthorized',
        message: 'Token de super admin invalido o expirado',
      });
    }
    if (payload.purpose !== 'superadmin') {
      throw new UnauthorizedException({
        code: 'unauthorized',
        message: 'Token con purpose invalido',
      });
    }
    // Revocación efectiva: el access JWT dura horas y no era revocable —
    // desactivar un super admin dejaba su token vivo hasta expirar. Un
    // SELECT por PK por request (tráfico admin es mínimo) cierra el hueco.
    const record = await this.adminDb.superAdmin.findUnique({
      where: { id: payload.sub },
      select: {
        isActive: true,
        role: true,
        twoFactorEnabled: true,
        salesTwoFactorExempt: true,
        tokensValidAfter: true,
        createdAt: true,
      },
    });
    if (!record?.isActive) {
      throw new UnauthorizedException({
        code: 'unauthorized',
        message: 'Cuenta de super admin desactivada',
      });
    }
    // Cerrar sesión, cambiar la contraseña…: el access JWT dura horas y sin esto
    // seguía valiendo. Se compara al milisegundo (`iatMs`): con el `iat` en
    // segundos, un token emitido en el mismo segundo del cierre seguía valiendo.
    const issuedAtMs = payload.iatMs ?? (payload.iat ?? 0) * 1000;
    if (record.tokensValidAfter && issuedAtMs < record.tokensValidAfter.getTime()) {
      throw new UnauthorizedException({
        code: 'unauthorized',
        message: 'La sesión se ha cerrado',
      });
    }
    await this.assertTwoFactorPolicy(ctx, record);
    // Comercial: denegado por defecto. Solo llega a las rutas marcadas con
    // @SalesAccess() (las suyas y las de su propia cuenta).
    if (record.role === 'sales') {
      const salesAllowed = this.reflector.getAllAndOverride<boolean>(SALES_ACCESS_KEY, [
        ctx.getHandler(),
        ctx.getClass(),
      ]);
      if (!salesAllowed) {
        await this.recordDenied(req, payload.sub);
        throw new ForbiddenException({
          code: 'sales_not_allowed',
          message: 'Esta sección no está disponible para los comerciales',
        });
      }
    }
    // Separacion de roles: acciones destructivas/de dinero/de seguridad
    // marcadas con @RequireSuperadmin() exigen el rol completo.
    const requiresSuperadmin = this.reflector.getAllAndOverride<boolean>(REQUIRE_SUPERADMIN_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    // El rol se toma de la BD, no del JWT (vive 8 h): degradar a un
    // `superadmin` a `support` surte efecto en la siguiente petición.
    const role = record.role as AuthenticatedSuperAdmin['role'];
    if (requiresSuperadmin && role !== 'superadmin') {
      await this.recordDenied(req, payload.sub);
      throw new ForbiddenException({
        code: 'insufficient_super_admin_role',
        message: 'Esta acción requiere el rol superadmin',
      });
    }
    req.user = { ...payload, role };
    return true;
  }

  /**
   * Quien prueba a hacer algo que su rol no permite queda anotado (solo los
   * intentos de cambiar algo; una vez cada 10 minutos por persona y ruta).
   */
  private async recordDenied(req: Request, superAdminId: string): Promise<void> {
    if (req.method === 'GET' || req.method === 'HEAD') return;
    const route = String((req.route as { path?: unknown } | undefined)?.path ?? req.path);
    const key = `${superAdminId} ${req.method} ${route}`;
    if ((deniedRecently.get(key) ?? 0) > Date.now()) return;
    if (deniedRecently.size > 2_000) deniedRecently.clear();
    deniedRecently.set(key, Date.now() + 10 * 60_000);
    await this.adminDb.superAdminAuditLog
      .create({
        data: {
          superAdminId,
          action: 'admin.access.denied',
          changes: { method: req.method, route },
          ipAddress: req.ip && isIP(req.ip) ? req.ip : null,
          userAgent: req.header('user-agent')?.slice(0, 500) ?? null,
        },
      })
      .catch(() => undefined);
  }

  /** Pasado el plazo de la política, sin 2FA solo se puede activarla. */
  private async assertTwoFactorPolicy(
    ctx: ExecutionContext,
    record: {
      twoFactorEnabled: boolean;
      salesTwoFactorExempt: boolean;
      createdAt: Date;
      role: string;
    },
  ): Promise<void> {
    if (record.twoFactorEnabled) return;
    const allowed = this.reflector.getAllAndOverride<boolean>(ALLOW_WITHOUT_TWO_FACTOR_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (allowed) return;
    // Un comercial ve datos de clientes: la verificación en dos pasos es
    // obligatoria desde el primer día, haya o no política para el resto, salvo
    // que la dirección se la haya quitado desde su ficha.
    if (record.role === 'sales') {
      if (record.salesTwoFactorExempt) return;
      throw new ForbiddenException({
        code: 'admin_two_factor_required',
        message: 'Activa la verificación en dos pasos para usar el panel',
      });
    }
    const settings = await this.adminDb.platformSecuritySettings.findFirst();
    if (!settings) return;
    const deadline = adminTwoFactorDeadline(settings, record.createdAt);
    if (deadline && deadline.getTime() <= Date.now()) {
      throw new ForbiddenException({
        code: 'admin_two_factor_required',
        message: 'Activa la verificación en dos pasos para seguir usando el panel',
      });
    }
  }
}
