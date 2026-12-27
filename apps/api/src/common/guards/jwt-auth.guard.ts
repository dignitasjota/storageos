import { type ExecutionContext, Injectable, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';

import { ALLOW_WHILE_APP_LOCKED_KEY } from '../decorators/allow-while-app-locked.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

import type { AuthenticatedUser } from '../decorators/current-user.decorator';

/**
 * Guard global de JWT. Verifica el access token (header `Authorization:
 * Bearer ...`) usando `passport-jwt`. Si el handler o el controller estan
 * marcados con `@Public()`, salta la validacion.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) {
    super();
  }

  override canActivate(context: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    return super.canActivate(context);
  }

  override handleRequest<TUser>(
    err: unknown,
    user: unknown,
    info: unknown,
    context: ExecutionContext,
    status?: unknown,
  ): TUser {
    const authenticated = super.handleRequest(err, user, info, context, status) as TUser;
    if (
      (authenticated as AuthenticatedUser).appLocked &&
      !this.reflector.getAllAndOverride<boolean>(ALLOW_WHILE_APP_LOCKED_KEY, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      throw new ForbiddenException({
        code: 'app_locked',
        message: 'La app está bloqueada. Desbloquéala para seguir.',
      });
    }
    return authenticated;
  }
}
