/**
 * Entorno de staging (`APP_ENV=staging`): la aplicación completa, con sus tareas y
 * colas, sobre datos anonimizados y con los proveedores simulados. Ver `docs/STAGING.md`.
 *
 * Se lee de `process.env` y sin dependencias: se aplica antes de cargar nada más.
 */
export function isStaging(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.APP_ENV ?? '').trim().toLowerCase();
  if (value === 'staging') return true;
  if (value === '' || value === 'production' || value === 'development') return false;
  // Mal escrito no puede arrancar como producción sin que nadie se entere.
  throw new Error(`APP_ENV no admite «${env.APP_ENV}»: usa staging, o déjala vacía`);
}

/** Simuladores que ya trae cada integración: en staging, siempre puestos. */
const FORCED: Record<string, string> = {
  AEAT_MODE: 'stub',
  EMAIL_PROVIDER: 'smtp',
  WHATSAPP_PROVIDER: 'stub',
  LOCK_PROVIDER: 'stub',
  WHATSAPP_BUSINESS_MODE: 'stub',
  REDSYS_MODE: 'stub',
  GOCARDLESS_MODE: 'stub',
  STRIPE_CONNECT_MODE: 'stub',
  BREVO_DOMAINS_MODE: 'stub',
  GATEWAY_MAINTENANCE_MODE: 'stub',
  GSC_MODE: 'stub',
  SISTRIX_MODE: 'stub',
  PAGESPEED_MODE: 'stub',
  SOCIAL_MODE: 'stub',
  AD_CONVERSIONS_MODE: 'stub',
  GA4_MP_MODE: 'stub',
};

/** Claves de proveedores: en staging no hacen falta, y si están es que alguien las copió. */
const FORBIDDEN = [
  'BREVO_API_KEY',
  'RESEND_API_KEY',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_APP_SECRET',
  'META_APP_SECRET',
  'GSC_SERVICE_ACCOUNT_JSON',
  'PAGESPEED_API_KEY',
  'SENTRY_DSN',
  'VAPID_PRIVATE_KEY',
  'MQTT_PASSWORD',
  'GATEWAY_RELEASE_TOKEN',
  'AEAT_TENANT_TAX_ID',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_CONNECT_WEBHOOK_SECRET',
];

/** Únicos destinos de fuera que se pueden abrir (`STAGING_ALLOWED_HOSTS`). */
const OPTIONAL_HOSTS = ['api.anthropic.com'];

const hostOf = (value: string | undefined): string => {
  try {
    return new URL(value ?? '').hostname.toLowerCase();
  } catch {
    return '';
  }
};

export function stagingAllowedHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.STAGING_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** Lo que está mal configurado; vacío = se puede arrancar. Nunca repite un valor secreto. */
export function stagingProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  const problems: string[] = [];
  // Todo lo que apunta a algún sitio tiene que llevar «staging» en el nombre: así una
  // variable copiada de producción no puede escribir en sus datos ni usar sus enlaces.
  const hosts: Record<string, string> = {
    DATABASE_URL: hostOf(env.DATABASE_URL),
    DATABASE_ADMIN_URL: hostOf(env.DATABASE_ADMIN_URL),
    REDIS_HOST: (env.REDIS_HOST ?? '').toLowerCase(),
    MINIO_ENDPOINT: (env.MINIO_ENDPOINT ?? '').toLowerCase(),
    MINIO_PUBLIC_URL: hostOf(env.MINIO_PUBLIC_URL),
    WEB_BASE_URL: hostOf(env.WEB_BASE_URL),
    API_BASE_URL: hostOf(env.API_BASE_URL),
    SMTP_HOST: (env.SMTP_HOST ?? '').toLowerCase(),
  };
  (env.ALLOWED_ORIGINS ?? '').split(',').forEach((origin, i) => {
    hosts[`ALLOWED_ORIGINS (${i + 1})`] = hostOf(origin.trim());
  });
  for (const [name, host] of Object.entries(hosts)) {
    if (!host.includes('staging')) problems.push(`${name} no apunta a staging`);
  }
  for (const name of FORBIDDEN) {
    if (env[name]?.trim()) problems.push(`${name} tiene que estar vacía`);
  }
  for (const [name, value] of Object.entries(FORCED)) {
    const current = env[name]?.trim();
    if (current && current !== value) problems.push(`${name} solo admite «${value}»`);
  }
  const stripe = env.STRIPE_SECRET_KEY?.trim();
  if (stripe && stripe !== 'sk_test_dummy')
    problems.push('STRIPE_SECRET_KEY tiene que estar vacía');
  for (const host of stagingAllowedHosts(env)) {
    if (!OPTIONAL_HOSTS.includes(host)) problems.push(`STAGING_ALLOWED_HOSTS no admite ${host}`);
  }
  if (env.ANTHROPIC_API_KEY?.trim() && !stagingAllowedHosts(env).includes('api.anthropic.com')) {
    problems.push('ANTHROPIC_API_KEY necesita STAGING_ALLOWED_HOSTS=api.anthropic.com');
  }
  return problems;
}

/** Comprueba la configuración y deja puestos los simuladores. Lanza si algo no cuadra. */
export function prepareStaging(env: NodeJS.ProcessEnv = process.env): void {
  const problems = stagingProblems(env);
  if (problems.length > 0) {
    throw new Error(`Staging mal configurado, no se arranca:\n- ${problems.join('\n- ')}`);
  }
  Object.assign(env, FORCED);
  if (!env.ANTHROPIC_API_KEY?.trim()) env.AI_PROVIDER = 'stub';
}
