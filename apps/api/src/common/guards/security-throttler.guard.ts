import { Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  type ThrottlerLimitDetail,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import { z } from 'zod';

import { SecurityEventsService } from '../../modules/security-events/security-events.service';

import type { ExecutionContext } from '@nestjs/common';
import type { SecurityEventType } from '@storageos/database';
import type { Request } from 'express';

/**
 * `ThrottlerGuard` extendido que, ademas de cortar el request, deja traza en
 * `security_events` cuando el endpoint throttleado es uno sensible de auth.
 * Asi las alertas brute-force (`SecurityAlertsService`) y el panel
 * `/admin/security-events` ven tambien los picos de rate-limit, no solo los
 * passwords erroneos.
 *
 * Sustituye al `ThrottlerGuard` base en el primer `APP_GUARD` (mismo orden
 * Throttler -> JwtAuth -> Roles); no cambia el comportamiento de corte, solo
 * lo instrumenta. En tests el throttler aplica `skipIf: () => true`, por lo
 * que `throwThrottlingException` nunca se invoca y este guard es transparente.
 */
@Injectable()
export class SecurityThrottlerGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    private readonly securityEvents: SecurityEventsService,
  ) {
    super(options, storageService, reflector);
  }

  protected override async throwThrottlingException(
    context: ExecutionContext,
    throttlerLimitDetail: ThrottlerLimitDetail,
  ): Promise<void> {
    const req = context.switchToHttp().getRequest<Request & { route?: { path?: string } }>();
    const match = resolveThrottledEvent(req.route?.path ?? req.path ?? req.url ?? '');
    if (match) {
      // El guard va antes de la validación: el cuerpo es lo que quiera quien llama.
      const body = req.body as { email?: unknown; tenantSlug?: unknown } | undefined;
      // Una fila por IP y tipo como mucho cada minuto: el límite tiene que
      // salir barato, no convertir cada petición frenada en una escritura.
      await this.securityEvents.recordOnce(`${req.ip ?? ''}|${match.reason}`, {
        eventType: match.eventType,
        emailAttempted: validEmail(body?.email),
        tenantSlugAttempted: validSlug(body?.tenantSlug),
        ipAddress: req.ip ?? null,
        userAgent: req.headers['user-agent'] ?? null,
        reason: match.reason,
      });
    }
    return super.throwThrottlingException(context, throttlerLimitDetail);
  }
}

/**
 * Qué evento deja el frenazo de cada ruta; `null` en las que no son sensibles
 * (no queremos persistir el límite de cualquier GET). Se compara por trozo de
 * ruta para tolerar el prefijo `/v1/`.
 */
export function resolveThrottledEvent(
  path: string,
): { eventType: SecurityEventType; reason: string } | null {
  const has = (...parts: string[]) => parts.some((p) => path.includes(p));
  if (has('/portal/login', '/portal/email-change', '/portal/me/password')) {
    return { eventType: 'login_failed_throttled', reason: 'portal_rate_limited' };
  }
  if (has('/auth/login', '/2fa/challenge', '/2fa/enrol-required', '/invitations/token')) {
    return { eventType: 'login_failed_throttled', reason: 'rate_limited' };
  }
  if (has('/auth/refresh')) {
    return { eventType: 'login_failed_throttled', reason: 'refresh_rate_limited' };
  }
  if (has('/auth/register')) return { eventType: 'register_throttled', reason: 'rate_limited' };
  if (has('/auth/password/', '/auth/forgot-tenant', '/auth/resend-verification')) {
    return { eventType: 'password_reset_throttled', reason: 'rate_limited' };
  }
  return null;
}

function validEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const parsed = z.string().trim().toLowerCase().email().max(320).safeParse(value);
  return parsed.success ? parsed.data : null;
}

function validSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const slug = value.trim().toLowerCase();
  return /^[a-z0-9-]{3,63}$/.test(slug) ? slug : null;
}
