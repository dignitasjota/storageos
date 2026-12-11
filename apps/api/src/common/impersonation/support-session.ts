import type { AuthenticatedUser } from '../decorators/current-user.decorator';

/** Cómo aparece en las cronologías del negocio lo que hizo el soporte. */
export const SUPPORT_ACTOR_NAME = 'Soporte de TrasterOS';

/**
 * Sesión de soporte sobre la cuenta de un negocio de verdad (o en solo
 * lectura): no ve secretos de acceso, no crea accesos ni gasta lo que es de la
 * persona en cuyo nombre se entra. La cuenta de demostración abierta con
 * cambios queda fuera: sus datos son inventados y los comerciales la usan para
 * enseñar justo esas pantallas.
 */
export function isSupportSession(user: AuthenticatedUser | undefined): boolean {
  const imp = user?.impersonation;
  return !!imp && (imp.readOnly || !imp.demo);
}

/**
 * Nombre de quien hizo algo según el registro: con sesión de soporte el token va
 * a nombre del propietario, pero no lo hizo él.
 */
export function auditActorName(row: {
  impersonationId?: string | null;
  user?: { fullName: string } | null;
}): string | null {
  return row.impersonationId ? SUPPORT_ACTOR_NAME : (row.user?.fullName ?? null);
}
