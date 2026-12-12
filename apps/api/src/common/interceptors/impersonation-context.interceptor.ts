import { Injectable } from '@nestjs/common';
import { map, mergeMap, Observable } from 'rxjs';

import { PrismaAdminService } from '../../modules/database/prisma-admin.service';
import { impersonationContext } from '../async-context/impersonation-context';
import { loadIdentityData, maskIdentity } from '../impersonation/mask-identity';
import { redactForSupport } from '../impersonation/redact-for-support';
import { isSupportSession } from '../impersonation/support-session';

import type { AuthenticatedUser } from '../decorators/current-user.decorator';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';

/**
 * Deja la sesión de impersonación en el contexto de la request y quita de las
 * respuestas los secretos de acceso que el soporte no debe ver y, con el rol
 * soporte, los documentos de identidad de los inquilinos.
 */
@Injectable()
export class ImpersonationContextInterceptor implements NestInterceptor {
  constructor(private readonly admin: PrismaAdminService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<{ user?: AuthenticatedUser }>();
    const impersonationId = req.user?.impersonation?.id;
    if (!impersonationId) return next.handle();
    const response = new Observable((subscriber) =>
      impersonationContext.run({ impersonationId }, () => next.handle().subscribe(subscriber)),
    );
    const redacted = isSupportSession(req.user) ? response.pipe(map(redactForSupport)) : response;
    const user = req.user!;
    if (!user.impersonation?.maskIdentity) return redacted;
    return redacted.pipe(
      mergeMap(async (value) =>
        maskIdentity(value, await loadIdentityData(this.admin, user.tenantId)),
      ),
    );
  }
}
