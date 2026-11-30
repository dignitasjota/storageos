/**
 * Destino de una dirección antigua del blog de TrasterOS. Solo redirige si la
 * entrada a la que apunta sigue publicada: si está despublicada, la dirección
 * antigua responde 404 igual que cualquier dirección inexistente.
 *
 * Devuelve la dirección actual o `null` si no hay a dónde redirigir.
 */
export function redirectDestination(args: {
  oldSlug: string;
  target: { slug: string; isPublished: boolean } | null;
}): string | null {
  const { oldSlug, target } = args;
  if (!target || !target.isPublished) return null;
  // Una dirección que ya es la vigente no se redirige a sí misma.
  if (target.slug === oldSlug) return null;
  return target.slug;
}
