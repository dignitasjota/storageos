import { CanActivate, type ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

import { PrismaAdminService } from '../../modules/database/prisma-admin.service';

import type { AuthenticatedUser } from '../decorators/current-user.decorator';
import type { Request } from 'express';

/** TTL de la caché en memoria del estado del tenant (ms). En los e2e, sin caché. */
const TENANT_STATUS_TTL_MS = process.env.NODE_ENV === 'test' ? 0 : 60_000;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Lo que un tenant suspendido sí puede cambiar: pagar y regularizar su
 * suscripción (Checkout, portal de Stripe, datos de facturación, mandato
 * SEPA, extras), pedir ayuda a soporte, su propia cuenta, marcar avisos
 * como leídos, responder «¿Te ha sido útil?» a una novedad y lo que se mide
 * de ella (abrir su enlace, pulsar «Ver»…), y cerrar, ver y pulsar los banners
 * de la plataforma (el de una incidencia les llega). Todo lo demás
 * queda en solo lectura.
 */
const SUSPENDED_WRITABLE_PATHS =
  /^\/(?:v\d+\/)?(?:settings\/saas-billing(?:\/|$)|support\/(?:tickets|platform-messages)(?:\/|$)|me(?:\/|$)|auth\/|notifications(?:\/|$)|product-updates\/(?:seen|[0-9a-f-]{36}\/(?:reaction|highlight-seen|events))$|platform-banner\/[0-9a-f-]{36}\/(?:dismiss|seen|click)$|platform-legal-pending(?:\/|$)|settings\/data-export$|impersonation\/end$)/;

/**
 * Para poder caber en un plan más pequeño: desactivar a un usuario y retirar
 * una invitación también se pueden en solo lectura.
 */
const SUSPENDED_WRITABLE_ACTIONS: { method: string; path: RegExp }[] = [
  { method: 'DELETE', path: /^\/(?:v\d+\/)?users\/[^/]+$/ },
  { method: 'POST', path: /^\/(?:v\d+\/)?invitations\/[^/]+\/revoke$/ },
];

/**
 * Un negocio dado de baja (`cancelled`, aún sin anonimizar) solo consulta: puede
 * descargar sus datos, escribir a soporte, su propia cuenta, sus avisos y
 * corregir sus datos fiscales (para una factura que se le deba emitir). No
 * puede pagar ni volver a contratar por su cuenta: eso lo hace el equipo desde
 * el panel admin (reactivar o registrar el pago de una deuda).
 */
const CANCELLED_WRITABLE_PATHS =
  /^\/(?:v\d+\/)?(?:support\/(?:tickets|platform-messages)(?:\/|$)|me(?:\/|$)|auth\/|notifications(?:\/|$)|product-updates\/(?:seen|[0-9a-f-]{36}\/(?:highlight-seen|events))$|platform-banner\/[0-9a-f-]{36}\/(?:dismiss|seen|click)$|platform-legal-pending(?:\/|$)|settings\/data-export$|settings\/saas-billing\/billing-details$|impersonation\/end$)/;

function writableWhenReadOnly(method: string, path: string): boolean {
  return (
    SUSPENDED_WRITABLE_PATHS.test(path) ||
    SUSPENDED_WRITABLE_ACTIONS.some((a) => a.method === method && a.path.test(path))
  );
}

type TenantState = 'alive' | 'suspended' | 'expired' | 'cancelled' | 'gone';

/**
 * Revalida por request el estado del tenant del token de staff:
 *
 *   - borrado/anonimizado (`deletedAt`) → 403 `tenant_unavailable` (lo mismo
 *     que bloquean el login y el refresh); sin esto el access token seguía
 *     operando hasta 15 min;
 *   - suscripción vencida (`expired`: prueba o plan gratuito terminados sin
 *     pagar) → solo lectura igual que el suspendido, pero sus inquilinos y su
 *     web siguen funcionando; 403 `subscription_expired_read_only`;
 *   - dado de baja (`cancelled`, sin anonimizar) → solo lectura sin poder
 *     pagar: descargar sus datos, soporte y su cuenta; 403
 *     `tenant_cancelled_read_only`;
 *   - suspendido (impago de la suscripción o a mano) → **solo lectura**: puede
 *     verlo todo, pagar y reactivarse (pay-to-reactivate), pero cualquier otra
 *     escritura da 403 `tenant_suspended_read_only`. Sus inquilinos tampoco
 *     pueden usar el área de clientes (`PortalService`). Al registrarse el pago
 *     (Stripe, remesa SEPA o pago manual) el tenant vuelve a `active` solo.
 *
 * El lookup a BD se cachea en memoria por tenant (TTL corto): un cambio de
 * estado se nota en ≤ 60 s.
 *
 * Se evalúa DESPUÉS del `JwtAuthGuard` (necesita `request.user`). Sin
 * `request.user` (rutas públicas, admin, API key) deja pasar.
 */
@Injectable()
export class TenantStatusGuard implements CanActivate {
  /** tenantId → { state, exp }. Singleton: la caché persiste entre requests. */
  private readonly cache = new Map<string, { state: TenantState; exp: number }>();

  constructor(private readonly admin: PrismaAdminService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { user?: AuthenticatedUser }>();
    const tenantId = request.user?.tenantId;
    if (!tenantId) return true; // rutas públicas / admin / API key: sin tenant de staff

    const now = Date.now();
    const cached = this.cache.get(tenantId);
    const state = cached && cached.exp > now ? cached.state : await this.refresh(tenantId, now);
    if (state === 'gone') {
      throw new ForbiddenException({
        code: 'tenant_unavailable',
        message: 'La cuenta ya no está disponible',
      });
    }
    if (state === 'cancelled' && !SAFE_METHODS.has(request.method)) {
      const path = (request.originalUrl ?? request.url ?? '').split('?')[0] ?? '';
      if (!CANCELLED_WRITABLE_PATHS.test(path)) {
        throw new ForbiddenException({
          code: 'tenant_cancelled_read_only',
          message:
            'Tu cuenta está dada de baja: puedes consultar y descargar tus datos, pero no hacer cambios ni pagos. Si quieres volver o tienes algo pendiente de pago, escríbenos desde Soporte.',
        });
      }
    }
    if ((state === 'suspended' || state === 'expired') && !SAFE_METHODS.has(request.method)) {
      const path = (request.originalUrl ?? request.url ?? '').split('?')[0] ?? '';
      if (!writableWhenReadOnly(request.method, path)) {
        throw new ForbiddenException(
          state === 'expired'
            ? {
                code: 'subscription_expired_read_only',
                message:
                  'Tu cuenta está en solo lectura porque tu suscripción no está pagada: puedes consultar todo, pero para seguir trabajando elige cómo pagar en Configuración → Suscripción.',
              }
            : {
                code: 'tenant_suspended_read_only',
                message:
                  'Tu cuenta está suspendida por un pago pendiente: solo puedes consultar. Regulariza el pago en Configuración → Suscripción para volver a trabajar.',
              },
        );
      }
    }
    return true;
  }

  private async refresh(tenantId: string, now: number): Promise<TenantState> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        deletedAt: true,
        status: true,
        billingExempt: true,
        subscription: { select: { status: true } },
      },
    });
    const state: TenantState =
      !tenant || tenant.deletedAt
        ? 'gone'
        : tenant.status === 'suspended'
          ? 'suspended'
          : // Dado de baja (aún sin anonimizar): solo lectura y sin pagos.
            tenant.status === 'cancelled'
            ? 'cancelled'
            : // Prueba (o plan gratuito) terminada sin pagar: solo lectura hasta que pague.
              tenant.subscription?.status === 'expired' && !tenant.billingExempt
              ? 'expired'
              : 'alive';
    // Lo que bloquea se vuelve a mirar antes: al pagar se nota enseguida.
    const ttl = state === 'alive' ? TENANT_STATUS_TTL_MS : Math.min(TENANT_STATUS_TTL_MS, 10_000);
    this.cache.set(tenantId, { state, exp: now + ttl });
    return state;
  }
}
