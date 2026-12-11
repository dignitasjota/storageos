import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

import { isSupportSession } from '../impersonation/support-session';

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
 *   - no se ven PIN ni códigos QR (tampoco en solo lectura), ni se crean
 *     accesos físicos, claves de dispositivo o enlaces de firma o de pago, ni
 *     se abren puertas (ver `SECRET_READS` y `ACCESS_ACTIONS`). La cuenta de
 *     demostración queda fuera de este punto (ver `isSupportSession`);
 *   - en solo lectura, solo se admiten peticiones de lectura.
 *
 * Las rutas se comparan en minúsculas y contra la ruta registrada: Express no
 * distingue mayúsculas, así que `/v1/Invitations` es la misma que
 * `/v1/invitations`.
 */
const route = (paths: string[]): RegExp => new RegExp(`^/(?:v\\d+/)?(?:${paths.join('|')})/?$`);
const prefix = (paths: string[]): RegExp => new RegExp(`^/(?:v\\d+/)?(?:${paths.join('|')})`);

const ACCOUNT_PATHS = prefix([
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
]);
/**
 * Pagos y compromisos de pago del negocio: nunca en su nombre durante una
 * sesión de soporte, aunque sea «con cambios». Firmar o cancelar la orden de
 * domiciliación (la firma tiene que ser del titular: es la prueba ante el banco
 * si reclama un adeudo), pagar con tarjeta o Bizum, guardar o quitar la tarjeta
 * del cobro automático, suscribirse o cambiar de plan, contratar o quitar
 * extras, aceptar una propuesta de cuota, aplicar un cupón, pedir o retirar la
 * baja, y abrir los paneles de Stripe (portal de la suscripción y panel de la
 * cuenta de cobros). Los datos fiscales sí se pueden corregir. Desde el panel
 * admin el equipo tiene sus propias acciones, con registro.
 */
const PAYMENT_PATHS = prefix([
  'settings/saas-billing/(?:sepa-mandate|redsys/(?:redirect|card)|checkout|portal|change-plan|addons|cancel-request|offers|coupon)(?:/|$)',
  'settings/stripe-connect/(?:onboarding-link|dashboard-link)/?$',
]);
/** Lecturas que enseñan un código de acceso. Las de cesiones las corta su servicio. */
const SECRET_READS = route(['dashboard/today/desk/customers/[^/]+/access']);
/** Escrituras (POST) que dan un acceso, abren una puerta o mandan un enlace de firma o pago. */
const ACCESS_ACTIONS = route([
  // PIN, tarjetas, caras y códigos temporales (también los de una cesión o una cita).
  'access/credentials(?:/face|/[^/]+/rotate)?',
  'access/temporary',
  'access/door/visitor-pin',
  'access/customers/[^/]+/resend',
  'collections/[^/]+/pickups/[^/]+/approve',
  'units/[^/]+/cession',
  // Claves de dispositivo y apertura de puertas.
  'access/devices(?:/[^/]+/(?:open|regenerate-api-key))?',
  'cameras/devices(?:/[^/]+/regenerate-token)?',
  // Enlaces de firma (contrato, anexo, mandato) y de pago.
  'contracts/bulk/request-signature',
  'contracts/[^/]+/(?:request-signature|renewal-offer)',
  'contracts/[^/]+/annexes(?:/[^/]+/resend)?',
  'sepa/mandates(?:/[^/]+/signing-link)?',
  'settings/redsys/invoices/[^/]+/redirect',
  'settings/gocardless/mandate/(?:start|complete)',
  'dashboard/onboarding/test-run',
  // El calendario de vencimientos se abre sin sesión con su dirección.
  'business-reminders/settings/calendar',
]);
/** Ampliar el plazo manda al inquilino un enlace para firmar o pagar, salvo que se desmarque. */
const PAYMENT_DEADLINE = route(['contracts/[^/]+/payment-deadline']);
/** Lo que es de la persona: su historial del asistente, su cupo y su opinión. */
const PERSONAL_ACTIONS = route([
  '(?:ai|seo-advanced/assistant)/chat(?:/stream)?',
  'support/tickets/[^/]+/rating',
]);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/**
 * Escrituras que durante una impersonación no hacen nada (el controlador no
 * toca los datos de la persona suplantada): se admiten también en solo lectura
 * para que el panel no reciba un error al abrirlas. Y salir de la sesión.
 */
const NOOP_WHILE_IMPERSONATING = route([
  'product-updates/(?:seen|[^/]+/(?:events|highlight-seen))',
  'feature-interest',
  'platform-banner/[^/]+/(?:dismiss|seen|click)',
  'support/platform-messages/read',
  'notifications/(?:read-all|[^/]+/read)',
  'web-chat/conversations/[^/]+/read',
  'impersonation/end',
]);

function refuse(message: string): never {
  throw new ForbiddenException({ code: 'not_allowed_while_impersonating', message });
}

@Injectable()
export class ImpersonationGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest<Request & { user?: AuthenticatedUser }>();
    const impersonation = req.user?.impersonation;
    if (!impersonation) return true;

    const url = ((req.originalUrl ?? req.url ?? '').split('?')[0] ?? '').toLowerCase();
    const registered = (req.route as { path?: unknown } | undefined)?.path;
    const paths = typeof registered === 'string' ? [registered.toLowerCase(), url] : [url];
    const is = (pattern: RegExp) => paths.some((p) => pattern.test(p));
    const write = !SAFE_METHODS.has(req.method);

    if (write && is(ACCOUNT_PATHS)) {
      refuse(
        'Durante una sesión de soporte no se cambian los datos de acceso ni se crean accesos (usuarios, claves de API, webhooks o enlaces del área de clientes).',
      );
    }
    if (write && is(PAYMENT_PATHS)) {
      refuse(
        'Durante una sesión de soporte no se paga ni se firma en nombre del negocio (domiciliación, tarjeta, plan, extras, propuestas, cupones o baja): tiene que hacerlo el propio negocio.',
      );
    }
    if (isSupportSession(req.user)) {
      if (is(SECRET_READS)) {
        refuse('Durante una sesión de soporte no se ven los códigos de acceso.');
      }
      const notifies = (req.body as { notifyCustomer?: unknown } | undefined)?.notifyCustomer;
      if (
        req.method === 'POST' &&
        (is(ACCESS_ACTIONS) || (is(PAYMENT_DEADLINE) && notifies !== false))
      ) {
        refuse(
          'Durante una sesión de soporte no se crean accesos ni claves, no se abren puertas y no se generan ni envían enlaces de firma o de pago: tiene que hacerlo el propio negocio.',
        );
      }
      if (write && is(PERSONAL_ACTIONS)) {
        refuse(
          'Durante una sesión de soporte no se usa el asistente ni se valora la atención en nombre de otra persona.',
        );
      }
    }
    if (impersonation.readOnly && write && !is(NOOP_WHILE_IMPERSONATING)) {
      throw new ForbiddenException({
        code: 'impersonation_read_only',
        message: 'Sesión de soporte en solo lectura: no se pueden hacer cambios',
      });
    }
    return true;
  }
}
