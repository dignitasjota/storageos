/**
 * Features de tenant gateadas por **plan de suscripción**. Permite vender planes
 * (Básico/Pro) que muestran u ocultan módulos completos. Las features "base"
 * (operativa diaria) NO se gatean; aquí solo viven las **premium**.
 *
 * El mapa plan→features vive en código (`PLAN_FEATURES`), indexado por el slug
 * del plan. Un plan desconocido (o custom) recibe **todas** las features
 * (default seguro: nunca se oculta algo por error de configuración).
 */
export const TenantFeatures = [
  'ai_assistant', // /assistant
  'sepa', // /sepa-remittances
  'bank_reconciliation', // /bank-reconciliation
  'rent_increases', // /rent-increases (ECRI)
  'insurance', // /insurance-plans
  'access_control', // /access
  'automations', // /automations
  'custom_domain', // dominio propio en la landing/portal (white-label)
  'collections', // expedientes de impago (overlock → disposición)
  'cameras', // /cameras (videovigilancia + alarma; hardware Dahua/NVR)
  'facial_access', // reconocimiento facial — RETIRADA (`RETIRED_FEATURES`)
  'web_premium', // web pública personalizable (plantillas + secciones) — SOLO add-on
  'housing', // alquiler de viviendas (exento de IVA, contrato LAU, fianza depositada) — SOLO add-on
  'multi_owner', // varios propietarios por cuenta (plan Administrador)
  'whatsapp_business', // WhatsApp del negocio en su web + bandeja en el panel — SOLO add-on
  'local_seo', // páginas de zona, revisión de SEO, posiciones e informe — SOLO add-on
  'branded_panel', // panel del equipo con el logo y nombre del tenant (también la app instalada)
  'business_reminders', // /reminders: vencimientos del negocio con avisos (planes de pago)
  'unit_cession', // trasteros cedidos sin contrato ni cobro — SOLO por override del super admin
  'seo_advanced', // /seo-advanced: Search Console con cruces, proyectos y dominios — SOLO add-on (incluye `local_seo`)
  'telegram_alerts', // avisos al equipo por Telegram
] as const;

export type TenantFeature = (typeof TenantFeatures)[number];

/**
 * Features incluidas en cada plan (por slug). `cameras` (videovigilancia +
 * alarma) es tier alto → solo en `pro`. `pro` es una lista explícita (no el
 * spread `[...TenantFeatures]`) porque hay funciones que no van en ningún plan.
 */
export const PLAN_FEATURES: Record<string, TenantFeature[]> = {
  free: [],
  basic: [],
  starter: [
    'rent_increases',
    'insurance',
    'access_control',
    'automations',
    'collections',
    'business_reminders',
  ],
  pro: [
    'ai_assistant',
    'sepa',
    'bank_reconciliation',
    'rent_increases',
    'insurance',
    'access_control',
    'automations',
    'custom_domain',
    'collections',
    'cameras',
    'branded_panel',
    'business_reminders',
    'telegram_alerts',
  ],
  /** Todo Pro + varios propietarios (administradores de cartera). */
  administrador: [
    'ai_assistant',
    'sepa',
    'bank_reconciliation',
    'rent_increases',
    'insurance',
    'access_control',
    'automations',
    'custom_domain',
    'collections',
    'cameras',
    'branded_panel',
    'multi_owner',
    'business_reminders',
    'telegram_alerts',
  ],
};

/**
 * Features del mapa en código de un plan sembrado. Un slug que no está en el
 * mapa (un plan creado desde el panel) no tiene ninguna: sus funciones son las
 * que se marquen en el plan.
 */
export function featuresForPlan(slug: string): TenantFeature[] {
  return [...(PLAN_FEATURES[slug] ?? [])];
}

/** Filtra un valor arbitrario (jsonb/array de BD) a `TenantFeature[]` válidos. */
export function normalizePlanFeatures(value: unknown): TenantFeature[] {
  if (!Array.isArray(value)) return [];
  const valid = new Set<string>(TenantFeatures);
  return value.filter((v): v is TenantFeature => typeof v === 'string' && valid.has(v));
}

/**
 * Features de un plan leídas de la BD (`tenantFeatures`). Si la lista está
 * vacía, se usa el mapa en código solo para los planes sembrados (free,
 * starter, pro, administrador); un plan creado desde el panel sin funciones
 * marcadas no tiene ninguna premium.
 */
export function resolvePlanFeatures(plan: {
  slug: string;
  tenantFeatures?: unknown;
}): TenantFeature[] {
  const fromDb = normalizePlanFeatures(plan.tenantFeatures);
  return fromDb.length > 0 ? fromDb : featuresForPlan(plan.slug);
}

/** Un override de feature por tenant (lo fija el super admin). */
export interface FeatureOverride {
  feature: TenantFeature;
  enabled: boolean;
}

/**
 * Funciones que traen otras consigo: quien tiene la primera tiene también las
 * de la lista, aunque su plan o un override digan lo contrario. «SEO Avanzado»
 * incluye todo lo de «SEO local».
 */
export const INCLUDED_FEATURES: Partial<Record<TenantFeature, TenantFeature[]>> = {
  seo_advanced: ['local_seo'],
};

/** La lista con las funciones que otras traen consigo (`INCLUDED_FEATURES`). */
export function expandIncludedFeatures(list: readonly TenantFeature[]): TenantFeature[] {
  const set = new Set(list);
  for (const feature of [...set]) {
    for (const included of INCLUDED_FEATURES[feature] ?? []) set.add(included);
  }
  return [...set];
}

/**
 * Funciones que no van en ningún plan de serie: se venden como extra aparte.
 * Se pueden marcar en un plan, pero el panel avisa (su coste no va en el plan).
 */
export const ADDON_ONLY_FEATURES: readonly TenantFeature[] = [
  'facial_access',
  'web_premium',
  'housing',
  'whatsapp_business',
  'local_seo',
  'seo_advanced',
];

/**
 * Funciones retiradas: ya no hacen nada y no se ofrecen ni se conceden de nuevo.
 * Se conservan en el catálogo para quien las tuviera contratadas (sus filas,
 * cargos y nombres siguen siendo válidos).
 */
export const RETIRED_FEATURES: readonly TenantFeature[] = ['facial_access'];

export function isRetiredFeature(feature: string | null | undefined): boolean {
  return (RETIRED_FEATURES as readonly string[]).includes(feature ?? '');
}

/** Las funciones que se pueden elegir: las vigentes y las retiradas que ya estén en `current`. */
export function offerableFeatures(
  current: readonly (string | null | undefined)[] = [],
): TenantFeature[] {
  return TenantFeatures.filter((f) => !isRetiredFeature(f) || current.includes(f));
}

/** Funciones que solo activa el super admin cuenta a cuenta (ni plan ni extra). */
export const OVERRIDE_ONLY_FEATURES: readonly TenantFeature[] = ['unit_cession'];

/** Un plan sembrado por el código (su slug es una clave de `PLAN_FEATURES`). */
export function isSeededPlanSlug(slug: string): boolean {
  return Object.prototype.hasOwnProperty.call(PLAN_FEATURES, slug);
}

/**
 * Qué hace el arranque de cada despliegue con las funciones de un plan de serie
 * (decisión del dueño: manda lo editado en el panel).
 *  - Sin funciones guardadas (vacío o nulo): se rellena con las del código.
 *  - Con funciones: solo se añaden las que el código tiene y nunca había
 *    sembrado (`seededFeatures`), sin quitar nada de lo editado. Una función
 *    nueva del código llega una vez a su plan y, si el dueño la quita después,
 *    no vuelve.
 * Devuelve null si no hay nada que escribir (sin cambios no se toca la fila:
 * su `updated_at` es el `lastmod` de /precios en el sitemap).
 */
export function mergeSeededPlanFeatures(
  saved: { tenantFeatures: unknown; seededFeatures: unknown },
  code: readonly string[],
): { tenantFeatures: string[]; seededFeatures: string[] } | null {
  const current = Array.isArray(saved.tenantFeatures) ? saved.tenantFeatures.map(String) : [];
  const seeded = Array.isArray(saved.seededFeatures) ? saved.seededFeatures.map(String) : [];
  const sortedCode = [...code].sort();
  const sortedSeeded = [...seeded].sort();
  const sameSeeded =
    sortedSeeded.length === sortedCode.length && sortedSeeded.every((v, i) => v === sortedCode[i]);
  if (current.length === 0) {
    if (code.length === 0 && sameSeeded) return null;
    if (code.length === 0) return { tenantFeatures: [], seededFeatures: [] };
    return { tenantFeatures: [...code], seededFeatures: [...code] };
  }
  // Sin memoria de lo sembrado (filas anteriores a guardarlo): lo guardado se
  // toma por editado y no se añade nada; desde aquí se recuerda.
  if (seeded.length === 0) {
    return sameSeeded ? null : { tenantFeatures: current, seededFeatures: [...code] };
  }
  const added = code.filter((f) => !seeded.includes(f) && !current.includes(f));
  if (added.length === 0 && sameSeeded) return null;
  return { tenantFeatures: [...current, ...added], seededFeatures: [...code] };
}

/**
 * Features efectivas a partir de una lista base + overrides (data-driven).
 * Es el único sitio donde se resuelven (lo usan el `FeatureGuard`, `/auth/me`
 * y el panel admin), así que aquí se añaden también las incluidas.
 */
export function effectiveFeaturesFromList(
  base: TenantFeature[],
  overrides: FeatureOverride[],
): TenantFeature[] {
  const set = new Set(base);
  for (const o of overrides) {
    if (o.enabled) set.add(o.feature);
    else set.delete(o.feature);
  }
  for (const feature of [...set]) {
    for (const included of INCLUDED_FEATURES[feature] ?? []) set.add(included);
  }
  return [...set];
}

/**
 * Features efectivas de un tenant: las del plan, más las activadas por override
 * (`enabled=true`) y menos las desactivadas (`enabled=false`).
 *
 * @deprecated resuelve por slug (mapa en código). Prefiere
 * `effectiveFeaturesFromList(resolvePlanFeatures(plan), overrides)` para leer las
 * features del plan desde la BD.
 */
export function effectiveFeatures(slug: string, overrides: FeatureOverride[]): TenantFeature[] {
  return effectiveFeaturesFromList(featuresForPlan(slug), overrides);
}

/** Etiquetas legibles (UI de upsell + super-admin). */
export const FEATURE_LABELS: Record<TenantFeature, string> = {
  ai_assistant: 'Asistente IA',
  sepa: 'Remesas SEPA',
  bank_reconciliation: 'Conciliación bancaria',
  rent_increases: 'Subidas de precio (ECRI)',
  insurance: 'Seguros',
  access_control: 'Control de accesos',
  automations: 'Automatizaciones',
  custom_domain: 'Dominio propio (white-label)',
  collections: 'Gestión de impagos (overlock)',
  cameras: 'Cámaras y alarma',
  facial_access: 'Acceso por reconocimiento facial',
  web_premium: 'Web Premium (plantillas)',
  housing: 'Viviendas',
  multi_owner: 'Varios propietarios',
  whatsapp_business: 'WhatsApp Business',
  local_seo: 'SEO local',
  branded_panel: 'Panel con tu marca',
  business_reminders: 'Vencimientos y avisos',
  unit_cession: 'Trasteros cedidos',
  seo_advanced: 'SEO Avanzado',
  telegram_alerts: 'Avisos por Telegram',
};
