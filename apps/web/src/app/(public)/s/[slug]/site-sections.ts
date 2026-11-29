import type { MouseEvent } from 'react';

/**
 * Navegación de la cabecera y el pie de las plantillas. Los enlaces son
 * enlaces de verdad (`href`): sin JavaScript llevan a la sección de la portada
 * o a la portada. Con JavaScript, en la misma página bajan con scroll suave.
 */

/** Destino de un enlace de sección: `<portada>#id`. */
export function sectionHref(id: string, homeHref: string): string {
  return `${homeHref}#${id}`;
}

/** ¿El destino es esta misma página? (solo entonces se baja sin navegar). */
function isSamePage(href: string): boolean {
  return new URL(href, window.location.href).pathname === window.location.pathname;
}

/** Clic en un enlace de sección: en la portada baja a la sección; en otra página sigue el enlace. */
export function followSectionClick(
  event: MouseEvent<HTMLAnchorElement>,
  id: string,
  homeHref: string,
): void {
  if (!isSamePage(homeHref)) return;
  const el = document.getElementById(id);
  if (!el) return;
  event.preventDefault();
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** Clic en el logo: en la portada sube arriba; en otra página sigue el enlace a la portada. */
export function followTopClick(event: MouseEvent<HTMLAnchorElement>, homeHref: string): void {
  if (!isSamePage(homeHref)) return;
  event.preventDefault();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/** Desde otra página: `goTo` lleva a la sección de la portada (se conserva por si un botón de contenido lo usa). */
export function goToSection(id: string, homeHref?: string): void {
  const el = document.getElementById(id);
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (homeHref) window.location.assign(`${homeHref}#${id}`);
}

/** El logo: arriba del todo en la portada, a la portada desde otra página. */
export function goToTop(homeHref?: string): void {
  if (homeHref) window.location.assign(homeHref);
  else window.scrollTo({ top: 0, behavior: 'smooth' });
}
