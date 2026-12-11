import { Injectable } from '@nestjs/common';
import { map, Observable } from 'rxjs';

import { impersonationContext } from '../async-context/impersonation-context';
import { redactForSupport } from '../impersonation/redact-for-support';
import { isSupportSession } from '../impersonation/support-session';

import type { AuthenticatedUser } from '../decorators/current-user.decorator';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';

/**
 * Deja la sesión de impersonación en el contexto de la request y quita de las
 * respuestas los secretos de acceso que el soporte no debe ver.
 */
@Injectable()
export class ImpersonationContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<{ user?: AuthenticatedUser }>();
    const impersonationId = req.user?.impersonation?.id;
    if (!impersonationId) return next.handle();
    const response = new Observable((subscriber) =>
      impersonationContext.run({ impersonationId }, () => next.handle().subscribe(subscriber)),
    );
    return isSupportSession(req.user) ? response.pipe(map(redactForSupport)) : response;
  }
}
