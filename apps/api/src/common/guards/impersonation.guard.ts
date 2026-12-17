import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

import { isSupportSession } from '../impersonation/support-session';
import {
  SUPPORT_DATA_EXPORT_READS,
  SUPPORT_IDENTITY_FILE_READS,
  supportRuleFor,
  type SupportRouteRule,
} from '../impersonation/support-write-routes';

import type { AuthenticatedUser } from '../decorators/current-user.decorator';
import type { Request } from 'express';

/**
 * Límites de una sesión de impersonación del soporte de TrasterOS (va tras
 * `JwtAuthGuard`, que pone `request.user`):
 *
 *   - en solo lectura, solo se admiten peticiones de lectura;
 *   - con cambios, solo las rutas clasificadas como permitidas en
 *     `SUPPORT_WRITE_ROUTES` (lista cerrada: lo que no está, no se puede);
 *   - no se ven PIN ni códigos QR, ni se descargan todos los datos, tampoco en
 *     solo lectura;
 *   - tampoco con cambios se firma, se cambia a dónde va el dinero, se toca el
 *     certificado de la AEAT ni se borran inquilinos sin vuelta atrás;
 *   - quien entra con el rol soporte no descarga los ficheros que identifican a
 *     un inquilino (en las respuestas, su documento sale enmascarado: lo hace
 *     `ImpersonationContextInterceptor`).
 *
 * La cuenta de demostración abierta con cambios queda fuera (ver
 * `isSupportSession`).
 */

/** Reglas que no se admiten en una cuenta real (sí en la demostración). */
const SUPPORT_FORBIDDEN = new Set<SupportRouteRule>([
  'access',
  'personal',
  'signature',
  'payout',
  'certificate',
  'dataExport',
  'erase',
]);

/** Lecturas que enseñan un código de acceso. Las de cesiones las corta su servicio. */
const SECRET_READS = /^\/(?:v\d+\/)?dashboard\/today\/desk\/customers\/[^/]+\/access\/?$/;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const MESSAGES = {
  account:
    'Durante una sesión de soporte no se cambian los datos de acceso ni se crean accesos (usuarios, claves de API, webhooks o enlaces del área de clientes).',
  payment:
    'Durante una sesión de soporte no se paga, se firma ni se aceptan condiciones en nombre del negocio (domiciliación, tarjeta, plan, extras, propuestas, cupones o baja): tiene que hacerlo el propio negocio.',
  cessionCode: 'Durante una impersonación no se ve ni se cambia el código de una cesión',
  access:
    'Durante una sesión de soporte no se crean accesos ni claves, no se abren puertas y no se generan ni envían enlaces de firma o de pago: tiene que hacerlo el propio negocio.',
  personal:
    'Durante una sesión de soporte no se usa el asistente ni se valora la atención en nombre de otra persona.',
  signature:
    'Durante una sesión de soporte no se firman contratos en nombre de las partes: tiene que hacerlo el propio negocio.',
  payout:
    'Durante una sesión de soporte no se cambian las cuentas ni las pasarelas de cobro del negocio (IBAN, SEPA, Redsys, GoCardless o Stripe): tiene que hacerlo el propio negocio.',
  tagManager:
    'Durante una sesión de soporte no se pone un contenedor de Google Tag Manager, porque puede ejecutar código en la web: tiene que hacerlo el propio negocio.',
  certificate:
    'Durante una sesión de soporte no se sube, cambia ni revoca el certificado de la AEAT: tiene que hacerlo el propio negocio.',
  dataExport:
    'Durante una sesión de soporte no se descargan todos los datos: tiene que hacerlo el propio negocio.',
  erase:
    'Durante una sesión de soporte no se anonimizan ni se fusionan inquilinos, porque no se puede deshacer: tiene que hacerlo el propio negocio.',
  identityFile:
    'Con el rol de soporte no se descargan documentos de identidad ni PDF que los lleven.',
  unclassified:
    'Esta acción no está disponible en una sesión de soporte: tiene que hacerla el propio negocio.',
};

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
    const support = isSupportSession(req.user);
    const handler = `${context.getClass().name}.${context.getHandler().name}`;

    if (SAFE_METHODS.has(req.method)) {
      // Express no distingue mayúsculas: se mira la ruta registrada y la pedida.
      const url = (req.originalUrl ?? req.url ?? '').split('?')[0] ?? '';
      const registered = (req.route as { path?: unknown } | undefined)?.path;
      const paths = typeof registered === 'string' ? [registered, url] : [url];
      if (support && paths.some((p) => SECRET_READS.test(p.toLowerCase()))) {
        refuse('Durante una sesión de soporte no se ven los códigos de acceso.');
      }
      if (support && SUPPORT_DATA_EXPORT_READS.includes(handler)) refuse(MESSAGES.dataExport);
      if (impersonation.maskIdentity && SUPPORT_IDENTITY_FILE_READS.includes(handler)) {
        refuse(MESSAGES.identityFile);
      }
      return true;
    }

    const rule = supportRuleFor(context.getClass().name, context.getHandler().name);
    if (rule === 'noop') return true;
    if (rule === 'account' || rule === 'payment' || rule === 'cessionCode') refuse(MESSAGES[rule]);
    if (support && rule) {
      if (SUPPORT_FORBIDDEN.has(rule)) refuse(MESSAGES[rule as keyof typeof MESSAGES]);
      const body = req.body as
        | {
            notifyCustomer?: unknown;
            iban?: unknown;
            transferIban?: unknown;
            gtmContainerId?: unknown;
          }
        | undefined;
      if (rule === 'deadline' && body?.notifyCustomer !== false) refuse(MESSAGES.access);
      // El resto de los ajustes de esa pantalla sí se pueden cambiar.
      if (rule === 'payoutIban' && (body?.iban !== undefined || body?.transferIban !== undefined)) {
        refuse(MESSAGES.payout);
      }
      if (rule === 'tagManager' && body?.gtmContainerId) refuse(MESSAGES.tagManager);
    }
    if (impersonation.readOnly) {
      throw new ForbiddenException({
        code: 'impersonation_read_only',
        message: 'Sesión de soporte en solo lectura: no se pueden hacer cambios',
      });
    }
    if (!rule) refuse(MESSAGES.unclassified);
    return true;
  }
}
