import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

import type { AuthenticatedUser } from '../decorators/current-user.decorator';
import type { Request } from 'express';

/**
 * Límites de una sesión de impersonación del soporte de TrasterOS (va tras
 * `JwtAuthGuard`, que pone `request.user`):
 *
 *   - nunca se tocan los datos de acceso de la persona en cuyo nombre se entra
 *     (perfil, contraseña, 2FA, avisos, cerrar todas sus sesiones);
 *   - nunca se crean accesos que duren más que la sesión de soporte: traspasar
 *     la propiedad, invitar usuarios, claves de API, webhooks, quitar el 2FA
 *     de alguien ni enlaces de acceso al área de clientes;
 *   - nunca se paga ni se firma en su nombre (ver `PAYMENT_PATHS`);
 *   - en solo lectura, solo se admiten peticiones de lectura.
 */
const ACCOUNT_PATHS = new RegExp(
  '^/(?:v\\d+/)?(?:' +
    [
      'me(?:/|$)',
      'auth/2fa/',
      'auth/logout-all',
      'users/[^/]+/(?:transfer-ownership|disable-2fa)',
      'invitations(?:/|$)',
      'settings/api-keys(?:/|$)',
      'settings/webhooks(?:/[^/]+)?(?:/rotate-secret)?/?$',
      'customers/[^/]+/portal-link(?:/|$)',
      'customers/bulk/portal-access',
      // Un grupo de Telegram conectado recibiría los avisos del negocio para siempre.
      'settings/telegram(?:/|$)',
    ].join('|') +
    ')',
);
/**
 * Pagos y compromisos de pago del negocio: nunca en su nombre durante una
 * sesión de soporte, aunque sea «con cambios». Firmar o cancelar la orden de
 * domiciliación (la firma tiene que ser del titular: es la prueba ante el banco
 * si reclama un adeudo), pagar con tarjeta o Bizum, guardar o quitar la tarjeta
 * del cobro automático, suscribirse o cambiar de plan, contratar o quitar
 * extras, pedir o retirar la baja, y abrir los paneles de Stripe (portal de la
 * suscripción y panel de la cuenta de cobros). Los datos fiscales sí se pueden
 * corregir. Desde el panel admin el equipo tiene sus propias acciones, con
 * registro.
 */
const PAYMENT_PATHS = new RegExp(
  '^/(?:v\\d+/)?(?:' +
    [
      'settings/saas-billing/(?:sepa-mandate|redsys/(?:redirect|card)|checkout|portal|change-plan|addons|cancel-request)(?:/|$)',
      'settings/stripe-connect/(?:onboarding-link|dashboard-link)/?$',
    ].join('|') +
    ')',
);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/**
 * Escrituras que durante una impersonación no hacen nada (el controlador no
 * toca los datos de la persona suplantada): se admiten también en solo lectura
 * para que el panel no reciba un error al abrirlas.
 */
const NOOP_WHILE_IMPERSONATING =
  /^\/(?:v\d+\/)?(?:product-updates\/(?:seen|[0-9a-f-]{36}\/events)|feature-interest|platform-banner\/[0-9a-f-]{36}\/(?:dismiss|seen|click))\/?$/;

@Injectable()
export class ImpersonationGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest<Request & { user?: AuthenticatedUser }>();
    const impersonation = req.user?.impersonation;
    if (!impersonation) return true;

    const path = (req.originalUrl ?? req.url ?? '').split('?')[0] ?? '';
    if (!SAFE_METHODS.has(req.method) && ACCOUNT_PATHS.test(path)) {
      throw new ForbiddenException({
        code: 'not_allowed_while_impersonating',
        message:
          'Durante una sesión de soporte no se cambian los datos de acceso ni se crean accesos (usuarios, claves de API, webhooks o enlaces del área de clientes).',
      });
    }
    if (!SAFE_METHODS.has(req.method) && PAYMENT_PATHS.test(path)) {
      throw new ForbiddenException({
        code: 'not_allowed_while_impersonating',
        message:
          'Durante una sesión de soporte no se paga ni se firma en nombre del negocio (domiciliación, tarjeta, plan, extras o baja): tiene que hacerlo el propio negocio.',
      });
    }
    if (
      impersonation.readOnly &&
      !SAFE_METHODS.has(req.method) &&
      !NOOP_WHILE_IMPERSONATING.test(path)
    ) {
      throw new ForbiddenException({
        code: 'impersonation_read_only',
        message: 'Sesión de soporte en solo lectura: no se pueden hacer cambios',
      });
    }
    return true;
  }
}
