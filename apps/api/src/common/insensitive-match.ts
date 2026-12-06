/**
 * Comparaciones de texto sin distinguir mayúsculas que NO tratan el texto como
 * un patrón.
 *
 * Por qué existe: Prisma traduce `{ equals: x, mode: 'insensitive' }` a
 * `columna ILIKE $1` SIN escapar, así que `_` vale por cualquier carácter, `%`
 * por cualquier texto y `\` se come el carácter siguiente. Con eso,
 * `maria_lopez@…` «era» `maria.lopez@…`: quien controlaba la primera dirección
 * recibía el enlace de acceso al área de clientes de la segunda (diciembre de
 * 2026). Lo mismo pasa con `contains`, `startsWith` y `endsWith`.
 *
 * Regla: nunca se escribe `mode: 'insensitive'` a mano con texto que venga de
 * fuera. Se usan estas funciones (hay una prueba que recorre `src` y falla si
 * alguien vuelve a hacerlo):
 *
 *   - `insensitiveEquals(x)`: igualdad real. Prisma genera
 *     `LOWER(columna) IN (LOWER($1))`, sin ningún `LIKE`.
 *   - `insensitiveContains(x)`, `insensitiveStartsWith(x)`,
 *     `insensitiveEndsWith(x)` y sus hermanas `literal…` (las que distinguen
 *     mayúsculas): buscan el texto tal cual, con `\`, `%` y `_` escapados.
 *
 * En los caminos que deciden a quién pertenece algo (a quién se le da acceso o
 * se le envía un enlace), el resultado se comprueba además en memoria con
 * `sameEmail` / `withSameEmail`: la base de datos pliega las mayúsculas según
 * su configuración regional (para Postgres «İ» es «i») y JavaScript no.
 */

type Insensitive = 'insensitive';

/** Escapa `\`, `%` y `_` para que un `LIKE`/`ILIKE` los busque tal cual. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * Igual que `value`, sin distinguir mayúsculas y sin comodines. Va donde antes
 * se escribía `{ equals: value, mode: 'insensitive' }`.
 */
export function insensitiveEquals(value: string): { in: string[]; mode: Insensitive } {
  return { in: [value], mode: 'insensitive' };
}

/** Contiene `value` tal cual (un buscador con `_` o `%` busca ese carácter). */
export function insensitiveContains(value: string): { contains: string; mode: Insensitive } {
  return { contains: escapeLike(value), mode: 'insensitive' };
}

/** Empieza por `value` tal cual, sin distinguir mayúsculas. */
export function insensitiveStartsWith(value: string): { startsWith: string; mode: Insensitive } {
  return { startsWith: escapeLike(value), mode: 'insensitive' };
}

/** Termina en `value` tal cual, sin distinguir mayúsculas. */
export function insensitiveEndsWith(value: string): { endsWith: string; mode: Insensitive } {
  return { endsWith: escapeLike(value), mode: 'insensitive' };
}

/** Contiene `value` tal cual, distinguiendo mayúsculas. */
export function literalContains(value: string): { contains: string } {
  return { contains: escapeLike(value) };
}

/** Empieza por `value` tal cual, distinguiendo mayúsculas. */
export function literalStartsWith(value: string): { startsWith: string } {
  return { startsWith: escapeLike(value) };
}

/** Un email tal como se compara: sin espacios alrededor y en minúsculas. */
export function normalizeEmail(email: string | null | undefined): string {
  return (email ?? '').trim().toLowerCase();
}

/** ¿Son la misma dirección? Dos vacías no lo son. */
export function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizeEmail(a);
  return left !== '' && left === normalizeEmail(b);
}

/** Filtro de Prisma: esa dirección exacta, sin distinguir mayúsculas. */
export function emailEquals(email: string): { in: string[]; mode: Insensitive } {
  return insensitiveEquals(email.trim());
}

/**
 * De las filas que devolvió la base de datos, las que tienen esa misma
 * dirección. Segunda comprobación de los caminos de identidad: aunque la
 * consulta devolviera de más, de aquí solo salen las fichas de esa dirección.
 */
export function withSameEmail<T extends { email: string | null }>(
  rows: readonly T[],
  email: string | null | undefined,
): Array<T & { email: string }> {
  return rows.filter((row): row is T & { email: string } => sameEmail(row.email, email));
}

/** ¿Es el mismo texto sin distinguir mayúsculas? (códigos, tarjetas…). */
export function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  return a != null && b != null && a.toLowerCase() === b.toLowerCase();
}
