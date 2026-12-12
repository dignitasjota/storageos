import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  Logger,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { catchError, from, mergeMap, type Observable, throwError } from 'rxjs';

import { PrismaAdminService } from '../database/prisma-admin.service';

import { type AuditSnapshot, snapshotHookFor } from './admin-audit-snapshots';
import { ADMIN_AUDIT_KEY, type AdminAuditMeta } from './admin-audit.decorator';
import { SuperAdminAuditService } from './super-admin-audit.service';

import type { AuthenticatedSuperAdmin } from './current-super-admin.decorator';
import type { Request } from 'express';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Aunque un endpoint pida guardar los valores, estos no. */
const SECRET_FIELD = /password|secret|token|apiKey|iban|signature|content|base64|csv/i;
/** Parámetros de paginación: no dicen nada de lo que se ha consultado. */
const PAGING_PARAMS = new Set(['cursor', 'limit', 'offset', 'page', 'pageSize']);
const ONCE_WINDOW_MS = 10 * 60_000;

type AdminRequest = Request & { user?: AuthenticatedSuperAdmin };

/** Escribe la auditoría de los endpoints marcados con `@AdminAudit` y `@AdminAuditRead`. */
@Injectable()
export class AdminAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AdminAuditInterceptor.name);
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly reflector: Reflector,
    private readonly audit: SuperAdminAuditService,
    private readonly db: PrismaAdminService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const meta = this.reflector.getAllAndOverride<AdminAuditMeta | undefined>(ADMIN_AUDIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!meta || context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<AdminRequest>();

    if (meta.read === 'before') {
      return from(this.writeRead(meta, req, undefined)).pipe(mergeMap(() => next.handle()));
    }
    if (meta.read === 'after') {
      return next.handle().pipe(
        mergeMap(async (response: unknown) => {
          await this.writeRead(meta, req, response);
          return response;
        }),
      );
    }

    const params = { ...((req.params ?? {}) as Record<string, string>) };
    const hook = snapshotHookFor(meta.action, params);
    const snapshotContext = { db: this.db, params, body: plainObject(req.body) };
    const readBefore = async (): Promise<unknown> =>
      hook?.before ? hook.before(snapshotContext).catch(() => null) : null;

    return from(readBefore()).pipe(
      mergeMap((before) =>
        next.handle().pipe(
          catchError((error: unknown) =>
            from(this.writeFailure(meta, req, params, error)).pipe(
              mergeMap(() => throwError(() => error)),
            ),
          ),
          mergeMap(async (response: unknown) => {
            let snapshot: AuditSnapshot | null = null;
            if (hook) {
              snapshot = await hook.after(snapshotContext, before).catch((err: unknown) => {
                this.logger.warn(`Sin detalle de ${meta.action}: ${(err as Error).message}`);
                return null;
              });
            }
            await this.writeAction(meta, req, params, response, snapshot);
            return response;
          }),
        ),
      ),
    );
  }

  private async writeAction(
    meta: AdminAuditMeta,
    req: AdminRequest,
    params: Record<string, string>,
    response: unknown,
    snapshot: AuditSnapshot | null,
  ): Promise<void> {
    const body = plainObject(req.body);
    const fields = body ? Object.keys(body) : [];
    // Al crear no hay `:id` en la ruta: si se guarda el resultado, su id.
    const createdId = meta.result ? uuidAt(response, 'id') : null;
    const target =
      params.id ??
      params.tenantId ??
      params.leadId ??
      params.slug ??
      params.name ??
      params.code ??
      createdId;
    const targetId = target && UUID_REGEX.test(target) ? target : null;
    const tenantId =
      tenantOf(req, params) ?? snapshot?.targetTenantId ?? uuidAt(response, 'tenantId');

    // Todos los parámetros de la ruta que no estén ya en una columna. Cuando el
    // principal no es un UUID (una cola, un slug…) van como `target`.
    const rest = Object.fromEntries(
      Object.entries(params).filter(([, v]) => v !== targetId && v !== tenantId),
    );
    const changes: Record<string, unknown> = {
      ...(fields.length > 0 ? { fields } : {}),
      ...(target && !targetId ? { target: params } : {}),
      ...((!target || targetId) && Object.keys(rest).length > 0 ? { params: rest } : {}),
      ...(meta.values && body ? { values: withoutSecrets(body) } : {}),
      ...(meta.result && response !== undefined ? { result: response } : {}),
      ...(snapshot?.targetLabel ? { targetLabel: snapshot.targetLabel } : {}),
      ...(snapshot?.details ?? {}),
    };

    await this.audit.record({
      ...this.actor(req),
      action: meta.action,
      targetType: meta.targetType ?? (tenantId && tenantId === targetId ? 'tenant' : null),
      targetId,
      targetTenantId: tenantId,
      changes: Object.keys(changes).length > 0 ? changes : null,
    });
  }

  private async writeRead(
    meta: AdminAuditMeta,
    req: AdminRequest,
    response: unknown,
  ): Promise<void> {
    const params = { ...((req.params ?? {}) as Record<string, string>) };
    const filters = Object.fromEntries(
      Object.entries(plainObject(req.query) ?? {}).filter(([k]) => !PAGING_PARAMS.has(k)),
    );
    const onceKey = meta.once
      ? JSON.stringify([req.user?.sub, meta.action, params, filters])
      : null;
    if (onceKey && (this.seen.get(onceKey) ?? 0) > Date.now()) return;

    const targetId = params.id && UUID_REGEX.test(params.id) ? params.id : null;
    // Una factura de suscripción: la entrada queda ligada a su tenant.
    const snapshot = await snapshotHookFor(meta.action, params)
      ?.after({ db: this.db, params }, null)
      .catch(() => null);
    const tenantId = tenantOf(req, params) ?? snapshot?.targetTenantId ?? null;
    const rest = Object.fromEntries(
      Object.entries(params).filter(([, v]) => v !== targetId && v !== tenantId),
    );
    const rows = rowCount(response);
    const changes = {
      ...(snapshot?.targetLabel ? { targetLabel: snapshot.targetLabel } : {}),
      ...(snapshot?.details ?? {}),
      ...(Object.keys(rest).length > 0 ? { params: rest } : {}),
      ...(Object.keys(filters).length > 0 ? { filters } : {}),
      ...(rows !== null ? { rows } : {}),
    };
    await this.audit.recordRequired({
      ...this.actor(req),
      action: meta.action,
      targetType: meta.targetType ?? (tenantId && tenantId === targetId ? 'tenant' : null),
      targetId,
      targetTenantId: tenantId,
      changes: Object.keys(changes).length > 0 ? changes : null,
    });
    if (onceKey) {
      if (this.seen.size > 2_000) this.seen.clear();
      this.seen.set(onceKey, Date.now() + ONCE_WINDOW_MS);
    }
  }

  /**
   * Una acción que no ha salido (conflicto, sin permiso, error del servidor)
   * también interesa. Los datos mal escritos (400) y lo que no existe (404), no.
   */
  private async writeFailure(
    meta: AdminAuditMeta,
    req: AdminRequest,
    params: Record<string, string>,
    error: unknown,
  ): Promise<void> {
    const status = httpStatusOf(error);
    if (status === 400 || status === 401 || status === 404) return;
    const response = (error as { getResponse?: () => unknown }).getResponse?.();
    const code = plainObject(response)?.code;
    const tenantId = tenantOf(req, params);
    const targetId = params.id && UUID_REGEX.test(params.id) ? params.id : null;
    await this.audit.record({
      ...this.actor(req),
      action: 'admin.action.failed',
      targetId,
      targetType: tenantId && tenantId === targetId ? 'tenant' : (meta.targetType ?? null),
      targetTenantId: tenantId,
      changes: {
        attempted: meta.action,
        status,
        ...(typeof code === 'string' ? { code } : {}),
        ...(Object.keys(params).length > 0 ? { params } : {}),
      },
    });
  }

  private actor(req: AdminRequest) {
    return {
      superAdminId: req.user?.purpose === 'superadmin' ? req.user.sub : null,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    };
  }
}

/**
 * El tenant de la ruta: `.../tenants/:id/...` (también `/admin/web-indexing/tenants/:id`)
 * o un parámetro `:tenantId`.
 */
function tenantOf(req: Request, params: Record<string, string>): string | null {
  const path = String((req.route as { path?: unknown } | undefined)?.path ?? '');
  const fromId = /\/tenants\/:id(\/|$)/.test(path) ? params.id : undefined;
  const id = fromId ?? params.tenantId;
  return id && UUID_REGEX.test(id) ? id : null;
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function uuidAt(value: unknown, key: string): string | null {
  const v = plainObject(value)?.[key];
  return typeof v === 'string' && UUID_REGEX.test(v) ? v : null;
}

function withoutSecrets(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(body).map(([k, v]) => [k, SECRET_FIELD.test(k) ? '(oculto)' : v]),
  );
}

/** Cuántas filas se han entregado, si la respuesta lo deja ver. */
function rowCount(response: unknown): number | null {
  if (Array.isArray(response)) return response.length;
  if (typeof response === 'string') {
    // CSV: una línea por fila, sin contar la cabecera.
    return Math.max(response.trim().split('\n').length - 1, 0);
  }
  const obj = plainObject(response);
  for (const key of ['items', 'rows']) {
    if (Array.isArray(obj?.[key])) return (obj[key] as unknown[]).length;
  }
  return null;
}

function httpStatusOf(error: unknown): number {
  const getStatus = (error as { getStatus?: () => number }).getStatus;
  if (typeof getStatus === 'function') return getStatus.call(error);
  // Errores de validación de Zod sin pasar por una excepción de Nest.
  return (error as { name?: string }).name === 'ZodError' ? 400 : 500;
}
