import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type Observable, tap } from 'rxjs';

import { ADMIN_AUDIT_KEY, type AdminAuditMeta } from './admin-audit.decorator';
import { SuperAdminAuditService } from './super-admin-audit.service';

import type { AuthenticatedSuperAdmin } from './current-super-admin.decorator';
import type { Request } from 'express';

/** Escribe la auditoría de los endpoints marcados con `@AdminAudit`. */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `target_id` es una columna UUID: una cola, un slug o una tarea rompían la
 * inserción y la acción no quedaba registrada. Esos nombres van en `changes`.
 */
function changes(
  fields: string[],
  params: Record<string, string>,
  target: string | undefined,
): Record<string, unknown> | null {
  const named = target && !UUID_REGEX.test(target) ? { ...params } : null;
  if (fields.length === 0 && !named) return null;
  return { ...(fields.length > 0 ? { fields } : {}), ...(named ? { target: named } : {}) };
}

@Injectable()
export class AdminAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: SuperAdminAuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const meta = this.reflector.getAllAndOverride<AdminAuditMeta | undefined>(ADMIN_AUDIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!meta || context.getType() !== 'http') return next.handle();

    const req = context.switchToHttp().getRequest<Request & { user?: AuthenticatedSuperAdmin }>();
    return next.handle().pipe(
      tap((response: unknown) => {
        const params = (req.params ?? {}) as Record<string, string>;
        const body = req.body as Record<string, unknown> | undefined;
        const plainBody = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
        const fields = plainBody ? Object.keys(plainBody) : [];
        const isTenantRoute = /\/admin\/tenants\/[^/]+/.test(req.originalUrl ?? '');
        // Las rutas que no cuelgan de `/admin/tenants/:id` nombran el tenant
        // como `:tenantId` (p. ej. «Enviar recordatorio» en Cobros pendientes).
        const tenantParam =
          params.tenantId && UUID_REGEX.test(params.tenantId) ? params.tenantId : null;
        // Al crear no hay `:id` en la ruta: si se guarda el resultado, su id.
        const createdId =
          meta.result &&
          response &&
          typeof response === 'object' &&
          typeof (response as { id?: unknown }).id === 'string' &&
          UUID_REGEX.test((response as { id: string }).id)
            ? (response as { id: string }).id
            : undefined;
        const target =
          params.id ?? params.tenantId ?? params.slug ?? params.name ?? params.code ?? createdId;
        const base = changes(fields, params, target);
        const extra = {
          ...(meta.values && plainBody ? { values: plainBody } : {}),
          ...(meta.result && response !== undefined ? { result: response } : {}),
        };
        void this.audit.record({
          superAdminId: req.user?.purpose === 'superadmin' ? req.user.sub : null,
          action: meta.action,
          targetType: meta.targetType ?? (tenantParam ? 'tenant' : null),
          targetId: target && UUID_REGEX.test(target) ? target : null,
          targetTenantId: isTenantRoute ? (params.id ?? tenantParam) : tenantParam,
          changes: Object.keys(extra).length > 0 ? { ...(base ?? {}), ...extra } : base,
          ipAddress: req.ip ?? null,
          userAgent: req.header('user-agent') ?? null,
        });
      }),
    );
  }
}
