import type { SeoAnnotationProposalDto } from './improvements';
import type { SeoSiteChangeType } from './plan';

/**
 * Carga inicial de actuaciones (funcionalidad 6 de la segunda revisión del
 * SEO de las webs): las PR del plan de SEO de las webs (#1037–#1067) como
 * actuaciones propuestas, para medir el antes y el después. Los datos viven
 * aquí (no se consulta GitHub en producción): fecha de fusión en `main` y las
 * páginas que cambian.
 *
 * - `saas`: lo que cambió en trasteros.pro (el proyecto de la plataforma).
 * - `tenant`: lo que cambió en las webs de los negocios; se propone en el
 *   proyecto de GUÁRDALO (`SEO_WEBS_PLAN_TENANT_*`).
 *
 * Como todo lo automático de SEO Avanzado, se proponen y alguien las confirma
 * (nunca se crean solas). Lo confirmado o descartado no vuelve a salir.
 *
 * La fecha es la de la fusión: el despliegue (manual) puede ser algo después.
 * `mergedAt: null` = aún sin fusionar; no se propone hasta poner su fecha.
 */
export interface SeoWebsPlanChange {
  pr: number;
  /** Fusión en `main` (ISO UTC); null = sin fusionar todavía. */
  mergedAt: string | null;
  type: SeoSiteChangeType;
  title: string;
  description: string;
  /** Páginas de trasteros.pro afectadas (null = no le afecta). */
  saas: readonly string[] | null;
  /** Páginas de la web del negocio afectadas (null = no le afecta). */
  tenant: readonly string[] | null;
}

export const SEO_WEBS_PLAN_REPO_URL = 'https://github.com/dignitasjota/storageos/pull';

/** Negocios en los que se propone la parte de las webs de negocios. */
export const SEO_WEBS_PLAN_TENANT_SLUGS: readonly string[] = ['guardalo'];
export const SEO_WEBS_PLAN_TENANT_HOSTS: readonly string[] = ['guardalobox.es'];
/** Dominio de la web de la plataforma (además del de `WEB_BASE_URL`). */
export const SEO_WEBS_PLAN_SAAS_HOSTS: readonly string[] = ['trasteros.pro'];

export const SEO_WEBS_PLAN_CHANGES: readonly SeoWebsPlanChange[] = [
  {
    pr: 1037,
    mergedAt: '2026-11-27T14:06:15Z',
    type: 'noindex',
    title: 'Noindex de reserva y área de clientes, robots.txt y canónicas de las webs',
    description:
      'Fase 1, PR 1: la reserva, el área de clientes y el acceso llevan «noindex» y salen de robots.txt; canónicas y metadatos de las webs de los negocios.',
    saas: ['/'],
    tenant: ['/', '/reservar', '/portal/login'],
  },
  {
    pr: 1038,
    mergedAt: '2026-11-28T15:10:26Z',
    type: 'noindex',
    title: 'Indexación por negocio (D3)',
    description:
      'Fase 1, PR 2: demostraciones, bajas y suspendidos dejan de indexarse y salen del mapa del sitio; el super admin puede forzar la indexación de cada negocio.',
    saas: ['/sitemap.xml'],
    tenant: ['/'],
  },
  {
    pr: 1039,
    mergedAt: '2026-11-29T03:20:13Z',
    type: 'redirect',
    title: 'Subdominios y redirección de /s/<negocio> a la web del negocio (D4)',
    description:
      'Fase 1, PR 5: trasteros.pro/s/<negocio> redirige (308) al dominio propio o al subdominio; fin del contenido duplicado.',
    saas: [],
    tenant: ['/'],
  },
  {
    pr: 1040,
    mergedAt: '2026-11-30T07:21:42Z',
    type: 'technical',
    title: 'Higiene SEO de trasteros.pro (menú, email fuera de la URL, 404 y cookies)',
    description:
      'Fase 1, PR 7: menú con enlaces en el HTML, páginas de «enviado» con «noindex» y sin el email en la dirección, 404 propia y consentimiento.',
    saas: ['/', '/verify-email-sent', '/forgot-password-sent'],
    tenant: null,
  },
  {
    pr: 1042,
    mergedAt: '2026-11-29T14:19:41Z',
    type: 'redirect',
    title: 'Página de la ciudad con un solo local y la ficha redirige (D1)',
    description:
      'Fase 1, PR 4: con un solo local, la ficha del local redirige a la página de su ciudad o a la portada (una sola URL por búsqueda).',
    saas: null,
    tenant: ['/', '/mislata', '/trasteros-en-mislata'],
  },
  {
    pr: 1043,
    mergedAt: '2026-11-29T16:14:08Z',
    type: 'content',
    title: 'Textos comerciales de trasteros.pro',
    description:
      'Fase 2, PR 8: complementos con asterisco, límites reales de los planes y una sola promesa de migración.',
    saas: ['/', '/precios'],
    tenant: null,
  },
  {
    pr: 1044,
    mergedAt: '2026-11-30T15:29:58Z',
    type: 'content',
    title: 'Blog de TrasterOS con autor y fechas; calculadora con ejemplo',
    description:
      'Fase 3, PR 12: redirección de las entradas, autor y fechas visibles, y la calculadora de rentabilidad con un ejemplo.',
    saas: ['/blog', '/calculadora-rentabilidad-trasteros'],
    tenant: null,
  },
  {
    pr: 1045,
    mergedAt: '2026-11-29T20:49:33Z',
    type: 'content',
    title: 'Ficha con m² y reserva por tamaño; logo y menú como enlaces',
    description:
      'Fase 2, PR 9: la ficha del local enseña los m² y reserva por tamaño, las zonas no afirman presencia y el logo y el menú son enlaces.',
    saas: null,
    tenant: ['/'],
  },
  {
    pr: 1046,
    mergedAt: '2026-11-30T14:04:48Z',
    type: 'technical',
    title: 'Nota de estrellas en los datos estructurados (B8)',
    description:
      'La nota media de las valoraciones (con todas, mínimo 5) en los datos estructurados de la web.',
    saas: null,
    tenant: ['/'],
  },
  {
    pr: 1048,
    mergedAt: '2026-11-30T13:28:16Z',
    type: 'content',
    title: 'Blog del negocio: un solo H1, autor, categorías y fecha',
    description:
      'Fase 3, PR 11: las entradas del blog con un solo H1, autor, categorías y fecha visible.',
    saas: null,
    tenant: ['/blog'],
  },
  {
    pr: 1050,
    mergedAt: '2026-11-30T16:24:15Z',
    type: 'new_page',
    title: '/precios y /contacto con página propia (D2)',
    description:
      'Fase 1, PR 3: /precios y /contacto pasan a ser páginas propias con datos reales y su propio título.',
    saas: null,
    tenant: ['/precios', '/contacto'],
  },
  {
    pr: 1051,
    mergedAt: '2026-11-30T18:31:31Z',
    type: 'technical',
    title: 'Inglés de las webs: lo no traducido con canónica a la española (D6)',
    description:
      'Fase 1, PR 6: las páginas en inglés sin traducir declaran como canónica la española; título y «lang» correctos.',
    saas: null,
    tenant: ['/l/en'],
  },
  {
    pr: 1052,
    mergedAt: '2026-11-30T19:57:30Z',
    type: 'content',
    title: 'H1 editable y variables con datos reales en los textos',
    description:
      'PR 10: el H1 de la portada se puede editar y los textos admiten variables con datos reales (precio, tamaños, ciudad).',
    saas: null,
    tenant: ['/'],
  },
  {
    pr: 1054,
    mergedAt: '2026-11-30T22:35:40Z',
    type: 'technical',
    title: 'Webs de los negocios más ligeras (velocidad)',
    description: 'Fase 4, PR 13: menos JavaScript y páginas más rápidas.',
    saas: null,
    tenant: ['/'],
  },
  {
    pr: 1055,
    mergedAt: '2026-12-01T06:15:01Z',
    type: 'content',
    title: 'Blog de TrasterOS con categorías y lastmod real',
    description:
      'Categorías del blog, vista previa y programación; fecha de modificación real en el mapa del sitio.',
    saas: ['/blog', '/sitemap.xml'],
    tenant: null,
  },
  {
    pr: 1056,
    mergedAt: '2026-12-01T09:49:32Z',
    type: 'technical',
    title: 'Imagen para redes y 404 con la marca',
    description:
      'Imagen para redes en todas las páginas, 404 con la marca y restos del plan de SEO.',
    saas: ['/'],
    tenant: ['/'],
  },
  {
    pr: 1060,
    mergedAt: '2026-12-01T11:15:16Z',
    type: 'technical',
    title: 'Lastmod real en las webs de los negocios y planes en trasteros.pro',
    description:
      'Fecha de modificación real en el mapa del sitio de las webs de los negocios; planes actualizados en trasteros.pro.',
    saas: ['/precios'],
    tenant: ['/sitemap.xml'],
  },
  {
    pr: 1067,
    // Pendiente de fusionar al escribir esto: poner la fecha al fusionarla.
    mergedAt: null,
    type: 'technical',
    title: 'Arreglos de la segunda revisión del SEO de las webs',
    description:
      'Todos los fallos de la segunda revisión: rutas, legales, datos estructurados, medición y SEO Avanzado.',
    saas: ['/'],
    tenant: ['/'],
  },
];

/** Día y hora de España de un instante ISO. */
function madrid(iso: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

/** Referencia de la propuesta de una PR (no se repite al confirmar o descartar). */
export const seoWebsPlanSourceRef = (pr: number, scope: 'saas' | 'tenant') => `pr:${pr}:${scope}`;

/**
 * Las PR del plan como actuaciones propuestas para un proyecto: `saas` (el de
 * trasteros.pro) o `tenant` (el del negocio). Sin las que ya se confirmaron o
 * descartaron (`skip`), ni las que aún no tienen fecha. Las más recientes primero.
 */
export function seoWebsPlanProposals(
  scope: 'saas' | 'tenant',
  skip: ReadonlySet<string> = new Set(),
): SeoAnnotationProposalDto[] {
  const out: SeoAnnotationProposalDto[] = [];
  for (const c of SEO_WEBS_PLAN_CHANGES) {
    const urls = scope === 'saas' ? c.saas : c.tenant;
    if (urls === null || !c.mergedAt) continue;
    const sourceRef = seoWebsPlanSourceRef(c.pr, scope);
    if (skip.has(sourceRef)) continue;
    const when = madrid(c.mergedAt);
    out.push({
      sourceRef,
      type: c.type,
      title: `#${c.pr} ${c.title}`,
      description: `${c.description} ${SEO_WEBS_PLAN_REPO_URL}/${c.pr}`,
      changeDate: when.date,
      changeTime: when.time,
      urls: [...urls],
      origin: `Plan de SEO de las webs: PR #${c.pr} (fecha de fusión; el despliegue puede ser algo después)`,
    });
  }
  return out.sort((a, b) =>
    `${b.changeDate} ${b.changeTime}`.localeCompare(`${a.changeDate} ${a.changeTime}`),
  );
}
