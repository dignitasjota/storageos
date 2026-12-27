import type { Prisma } from '@storageos/database';

/**
 * Una sesión se renueva creando otra fila: todas las que salen del mismo inicio
 * de sesión comparten «familia», que es lo que lleva el token de acceso (`sid`).
 */
export function sessionFamily(session: { id: string; familyId: string | null }): string {
  return session.familyId ?? session.id;
}

export function familyWhere(familyId: string): Prisma.SessionWhereInput {
  return { OR: [{ familyId }, { id: familyId, familyId: null }] };
}
