/**
 * Guía de «Cómo funciona» de cada pantalla del panel (botón «?» de la
 * cabecera). `*` vale para un segmento cualquiera (el id de una ficha). Gana
 * la regla que más segmentos fija; sin regla, `/help`.
 *
 * `help-content.test.ts` comprueba que toda pantalla del panel tiene guía
 * (salvo `HELP_EXEMPT_ROUTES`) y que todas las guías citadas existen.
 */
export const ROUTE_GUIDES: ReadonlyArray<{ prefix: string; guide: string }> = [
  // Contratos y reservas
  { prefix: '/contracts', guide: 'alquilar' },
  { prefix: '/contracts/new', guide: 'alquilar' },
  { prefix: '/contracts/*', guide: 'cambios-contrato' },
  { prefix: '/contracts/*/move-out', guide: 'bajas' },
  { prefix: '/contracts/import', guide: 'importar' },
  { prefix: '/settings/contract-template', guide: 'alquilar' },
  { prefix: '/renewals', guide: 'cambios-contrato' },
  { prefix: '/reservations', guide: 'reservas' },
  { prefix: '/unit-inbox', guide: 'reservas' },
  { prefix: '/unit-requests', guide: 'reservas' },
  { prefix: '/unit-change-requests', guide: 'reservas' },
  { prefix: '/waitlist', guide: 'lista-espera' },
  { prefix: '/customers', guide: 'inquilinos' },
  { prefix: '/customers/import', guide: 'importar' },
  // Inventario
  { prefix: '/facilities', guide: 'locales' },
  { prefix: '/units', guide: 'locales' },
  { prefix: '/units/import', guide: 'importar' },
  { prefix: '/cessions', guide: 'cedidos' },
  { prefix: '/products', guide: 'seguros' },
  { prefix: '/insurance-plans', guide: 'seguros' },
  { prefix: '/owners', guide: 'propietarios' },
  // Operaciones diarias, accesos y cámaras
  { prefix: '/today', guide: 'tareas' },
  { prefix: '/tasks', guide: 'tareas' },
  { prefix: '/incidents', guide: 'tareas' },
  { prefix: '/maintenance', guide: 'tareas' },
  { prefix: '/calendar', guide: 'tareas' },
  { prefix: '/reminders', guide: 'vencimientos' },
  { prefix: '/access', guide: 'accesos' },
  { prefix: '/settings/access', guide: 'accesos' },
  { prefix: '/cameras', guide: 'camaras' },
  // Facturas y cobros
  { prefix: '/invoices', guide: 'facturas' },
  { prefix: '/invoices/import-legacy', guide: 'saldos-historico' },
  { prefix: '/legacy-invoices', guide: 'saldos-historico' },
  { prefix: '/payments', guide: 'cobrar' },
  { prefix: '/collections-month', guide: 'cobrar' },
  { prefix: '/settings/payments', guide: 'cobrar' },
  { prefix: '/arrears', guide: 'impagos' },
  { prefix: '/settings/dunning', guide: 'impagos' },
  { prefix: '/collections', guide: 'expedientes' },
  { prefix: '/returned-receipts', guide: 'expedientes' },
  { prefix: '/cash', guide: 'caja' },
  { prefix: '/sepa-remittances', guide: 'domiciliacion' },
  { prefix: '/sepa-remittances/import-mandates', guide: 'importar' },
  { prefix: '/bank-reconciliation', guide: 'domiciliacion' },
  { prefix: '/expenses', guide: 'gastos' },
  { prefix: '/fiscal', guide: 'fiscal' },
  { prefix: '/settings/accounting', guide: 'fiscal' },
  { prefix: '/settings/billing', guide: 'facturacion-ajustes' },
  { prefix: '/settings/company', guide: 'facturacion-ajustes' },
  { prefix: '/settings/billing/verifactu', guide: 'verifactu' },
  { prefix: '/rent-increases', guide: 'subidas' },
  { prefix: '/price-changes', guide: 'subidas' },
  { prefix: '/settings/saas-billing', guide: 'suscripcion' },
  // Clientes y ventas
  { prefix: '/leads', guide: 'contactos' },
  { prefix: '/leads/import', guide: 'importar' },
  { prefix: '/followups', guide: 'contactos' },
  { prefix: '/opportunities', guide: 'contactos' },
  { prefix: '/promotions', guide: 'promociones' },
  { prefix: '/coupons', guide: 'promociones' },
  { prefix: '/referrals', guide: 'promociones' },
  { prefix: '/campaigns', guide: 'promociones' },
  { prefix: '/reviews', guide: 'valoraciones' },
  { prefix: '/messages', guide: 'mensajes' },
  { prefix: '/settings/messages', guide: 'mensajes' },
  { prefix: '/communications', guide: 'automatizaciones' },
  { prefix: '/message-templates', guide: 'automatizaciones' },
  { prefix: '/automations', guide: 'automatizaciones' },
  { prefix: '/settings/email', guide: 'automatizaciones' },
  { prefix: '/whatsapp', guide: 'whatsapp' },
  { prefix: '/settings/whatsapp', guide: 'whatsapp' },
  { prefix: '/settings/telegram', guide: 'mensajes' },
  { prefix: '/marketing', guide: 'web' },
  { prefix: '/settings/web', guide: 'web-contenido' },
  { prefix: '/settings/branding', guide: 'web-contenido' },
  { prefix: '/settings/analytics', guide: 'web-contenido' },
  { prefix: '/settings/blog', guide: 'web-contenido' },
  { prefix: '/settings/promo-landings', guide: 'web-contenido' },
  { prefix: '/settings/area-pages', guide: 'web-contenido' },
  { prefix: '/settings/legal', guide: 'web-contenido' },
  { prefix: '/settings/faq', guide: 'web-contenido' },
  { prefix: '/settings/widget', guide: 'web-contenido' },
  { prefix: '/seo', guide: 'web-contenido' },
  { prefix: '/seo-advanced', guide: 'web-contenido' },
  { prefix: '/settings/domain', guide: 'dominio-propio' },
  // Análisis y negocio
  { prefix: '/analytics', guide: 'precios' },
  { prefix: '/competitors', guide: 'precios' },
  { prefix: '/reports', guide: 'informes' },
  { prefix: '/assistant', guide: 'asistente' },
  { prefix: '/settings/ai', guide: 'asistente' },
  { prefix: '/settings', guide: 'puesta-en-marcha' },
  { prefix: '/settings/getting-started', guide: 'puesta-en-marcha' },
  { prefix: '/onboarding', guide: 'puesta-en-marcha' },
  { prefix: '/settings/migration', guide: 'importar' },
  { prefix: '/settings/users', guide: 'equipo' },
  { prefix: '/settings/roles', guide: 'equipo' },
  { prefix: '/settings/audit', guide: 'equipo' },
  { prefix: '/settings/support-access', guide: 'equipo' },
  { prefix: '/settings/profile', guide: 'seguridad-cuenta' },
  { prefix: '/settings/security', guide: 'seguridad-cuenta' },
  { prefix: '/settings/rgpd', guide: 'rgpd' },
  { prefix: '/settings/data-export', guide: 'rgpd' },
  { prefix: '/settings/integrations', guide: 'integraciones' },
  { prefix: '/settings/webhooks', guide: 'integraciones' },
];

/** Pantallas que no necesitan guía propia (la propia ayuda, avisos, soporte…). */
export const HELP_EXEMPT_ROUTES: readonly string[] = [
  '/dashboard',
  '/help',
  '/notifications',
  '/support',
  '/updates',
  '/support/[id]',
];

function specificity(prefix: string): [number, number] {
  const segs = prefix.split('/').filter(Boolean);
  return [segs.length, segs.filter((s) => s !== '*').length];
}

function matchesPrefix(pathSegs: string[], prefix: string): boolean {
  const segs = prefix.split('/').filter(Boolean);
  if (segs.length > pathSegs.length) return false;
  return segs.every((s, i) => s === '*' || s === pathSegs[i]);
}

/** Id de la guía de una pantalla (con su ruta tal cual, sin ancla), o null. */
export function guideForPath(pathname: string): string | null {
  const path = pathname.split(/[?#]/)[0] ?? '';
  const pathSegs = path.split('/').filter(Boolean);
  let best: { guide: string; spec: [number, number] } | null = null;
  for (const rule of ROUTE_GUIDES) {
    if (!matchesPrefix(pathSegs, rule.prefix)) continue;
    const spec = specificity(rule.prefix);
    if (!best || spec[0] > best.spec[0] || (spec[0] === best.spec[0] && spec[1] > best.spec[1])) {
      best = { guide: rule.guide, spec };
    }
  }
  return best?.guide ?? null;
}

/**
 * Dirección de la ayuda de una pantalla: su guía si el tenant la ve, o «Cómo
 * funciona» (sin ancla) si la guía está oculta o aún no se sabe cuáles hay.
 */
export function helpHrefForPath(pathname: string, availableIds?: ReadonlySet<string>): string {
  const guide = guideForPath(pathname);
  if (!guide) return '/help';
  if (availableIds && !availableIds.has(guide)) return '/help';
  return `/help#${guide}`;
}
