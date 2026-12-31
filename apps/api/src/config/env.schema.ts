import { z } from 'zod';

import { MASTER_KEY_ID, parseEncryptionKeys, parseLinkSigningKeys } from '../common/crypto/keyring';

/**
 * Schema Zod del entorno de apps/api. Se valida al arrancar con
 * `@nestjs/config`. Si una variable falta o tiene formato invalido, la
 * aplicacion no arranca: preferimos romper en boot que descubrir el error
 * en runtime.
 */
/** El compose pasa «vacío» las variables opcionales sin definir: es como no ponerla. */
const optionalWhenEmpty = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    schema.optional(),
  );

const envSchemaBase = z.object({
  /**
   * Arranque sin efectos externos (copia restaurada): sin cobros, envíos, escalado
   * de impagos ni órdenes a equipos. `true`/`false`; vacía = apagado. Un valor
   * distinto impide arrancar. Ver `docs/RUNBOOK.md`.
   */
  RECOVERY_MODE: z.string().optional(),
  /** `staging` = datos anonimizados y proveedores simulados (`docs/STAGING.md`). Vacía = normal. */
  APP_ENV: z.string().optional(),
  /** Solo en staging: destinos de fuera que se abren a propósito. */
  STAGING_ALLOWED_HOSTS: z.string().optional(),
  /** Horas sin copia de seguridad antes de avisar (26 por defecto; 0 = sin aviso). */
  BACKUP_MAX_AGE_HOURS: z.string().optional(),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3001),
  /**
   * Nº de proxies inversos de confianza delante de la API (Express
   * `trust proxy`). En producción la API va detrás de Nginx Proxy Manager
   * (1 salto): sin esto `req.ip` es la IP del contenedor de NPM para TODAS
   * las peticiones → el rate limiting pasa a ser global (5 logins/min para
   * toda la plataforma) y audit/security_events registran siempre la misma
   * IP. Poner el nº EXACTO de saltos: uno de más permite falsificar la IP
   * vía `X-Forwarded-For`. `0` = sin proxy (API expuesta directamente).
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  /**
   * Secreto compartido con el web: sus llamadas desde el servidor (páginas
   * públicas) lo mandan en `x-internal-token` y no cuentan en los límites por
   * IP (todas salen del mismo servidor). Opcional; mínimo 32 caracteres.
   */
  // Vacía = sin token: el compose la pasa como `''` si no está definida en
  // Portainer y, sin esto, el API no arrancaba (no llega a 32 caracteres).
  INTERNAL_API_TOKEN: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().min(32).optional(),
  ),
  /**
   * Versiones del gateway: token con el que la CI de su repositorio las sube (mínimo 32)
   * y clave pública Ed25519 (base64 de 32 bytes) con la que se comprueban sus firmas.
   * Sin ellas no se pueden subir versiones; lo demás funciona igual.
   */
  GATEWAY_RELEASE_TOKEN: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().min(32).optional(),
  ),
  GATEWAY_RELEASE_PUBLIC_KEY: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().min(40).max(60).optional(),
  ),
  /**
   * Mantenimiento a distancia de los gateways (túnel WireGuard). Dirección interna del
   * concentrador (`http://wg-hub:8080`) y dirección pública a la que se conectan los
   * gateways y el técnico (`vpn.trasteros.pro:51820`). Sin las dos (y sin
   * INTERNAL_API_TOKEN) no se puede abrir un mantenimiento; lo demás funciona igual.
   */
  GATEWAY_MAINTENANCE_HUB_URL: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().url().optional(),
  ),
  GATEWAY_MAINTENANCE_ENDPOINT: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z
      .string()
      .regex(/^[A-Za-z0-9.-]+:\d{1,5}$/, 'host:puerto, p. ej. vpn.trasteros.pro:51820')
      .optional(),
  ),

  // --- Postgres ---
  /** URL para el rol restringido `storageos_app` (RLS activo). */
  DATABASE_URL: z.string().url(),
  /** URL para el rol admin `storageos` (bypass RLS). Solo se usa en flujos
   *  que necesitan operar sin contexto de tenant: register, resolver tenant
   *  por slug en login y escribir audit logs. */
  DATABASE_ADMIN_URL: z.string().url(),

  // --- JWT ---
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET debe tener al menos 32 caracteres'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  JWT_REFRESH_TTL_SECONDS: z.coerce.number().int().positive().default(604_800),
  /** Sesión del panel abierta desde la app instalada en el móvil. Default 90 días. */
  JWT_REFRESH_APP_TTL_SECONDS: z.coerce.number().int().positive().default(7_776_000),
  /** Secret independiente para firmar el pendingToken del flujo 2FA. */
  // Secret dedicado del token del portal del inquilino. Opcional: sin él se
  // usa JWT_2FA_PENDING_SECRET (compatibilidad con despliegues existentes).
  PORTAL_JWT_SECRET: optionalWhenEmpty(z.string().min(32)),
  JWT_2FA_PENDING_SECRET: z
    .string()
    .min(32, 'JWT_2FA_PENDING_SECRET debe tener al menos 32 caracteres'),
  /** TTL del pendingToken (segundos). Default 300 = 5 min. */
  JWT_2FA_PENDING_TTL_SECONDS: z.coerce.number().int().positive().default(300),

  // --- Cifrado simetrico de secrets en BD (TOTP) ---
  /** Clave maestra en base64; debe representar 32 bytes (AES-256). */
  MASTER_ENCRYPTION_KEY: z.string().refine((v) => {
    try {
      return Buffer.from(v, 'base64').length === 32;
    } catch {
      return false;
    }
  }, 'MASTER_ENCRYPTION_KEY debe ser base64 de 32 bytes'),

  /** Claves de cifrado adicionales (`id:base64,…`) para poder cambiar de clave. */
  ENCRYPTION_KEYS: z.string().optional(),
  /** Id de la clave con la que se cifra; vacío o `master` = la maestra. */
  ENCRYPTION_ACTIVE_KEY: z.string().optional(),
  /** Claves propias de los enlaces firmados (la primera firma). Vacío = la maestra. */
  LINK_SIGNING_KEYS: z.string().optional(),
  /** `false` deja de aceptar los enlaces firmados con la clave maestra. */
  LINK_SIGNING_ACCEPT_MASTER: z.enum(['true', 'false', '']).optional(),

  // --- Cookies ---
  COOKIE_DOMAIN: z.string().default('localhost'),
  COOKIE_SECURE: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),
  COOKIE_SAMESITE: z.enum(['strict', 'lax', 'none']).default('lax'),

  // --- CORS ---
  ALLOWED_ORIGINS: z
    .string()
    .default('http://localhost:3000')
    .transform((s) =>
      s
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),

  /** Exigir el origen del panel en las rutas con cookie de sesión y dejar las
   *  webs de los negocios solo en las rutas públicas. `off` vuelve a lo anterior. */
  ORIGIN_PROTECTION: z.string().default('on'),

  // --- Redis + BullMQ ---
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().int().positive().default(6380),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_DB: z.coerce.number().int().nonnegative().default(0),

  // --- Workers in API (Sub-bloque 14A.1) ---
  /** Si `true` (default) el API ejecuta Processors BullMQ y Crons in-process.
   *  En produccion con `apps/worker` separado, poner a `false` para evitar
   *  que los crons se disparen dos veces (API + worker) -> duplicados de
   *  facturas, emails, dunning, etc. Ver `config/workers-enabled.ts`. */
  ENABLE_WORKERS_IN_API: z
    .union([z.literal('true'), z.literal('false')])
    .default('true')
    .transform((v) => v === 'true'),

  // --- Stripe ---
  STRIPE_SECRET_KEY: z.string().default('sk_test_dummy'),
  STRIPE_PUBLISHABLE_KEY: z.string().default('pk_test_dummy'),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /** Secreto del webhook de las cuentas conectadas (Stripe Connect, cobros de los tenants). */
  STRIPE_CONNECT_WEBHOOK_SECRET: z.string().optional(),

  // --- Verifactu (Fase 4: stub; Fase 8: sandbox/production) ---
  AEAT_MODE: z.enum(['stub', 'sandbox', 'production']).default('stub'),
  AEAT_TENANT_TAX_ID: z.string().default(''),
  /** Endpoint SOAP del entorno sandbox de AEAT (Veri*Factu). */
  AEAT_SANDBOX_ENDPOINT: z
    .string()
    .url()
    .default('https://prewww1.aeat.es/wlpl/TIKE-CONT/ws/SistemaFacturacion/SistemaFacturacionV1'),
  /** Endpoint SOAP del entorno productivo de AEAT (Veri*Factu). */
  AEAT_PRODUCTION_ENDPOINT: z
    .string()
    .url()
    .default(
      'https://www1.agenciatributaria.gob.es/wlpl/TIKE-CONT/ws/SistemaFacturacion/SistemaFacturacionV1',
    ),
  /** Timeout en milisegundos para la request HTTP contra AEAT. */
  AEAT_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),

  // --- MinIO / S3 ---
  MINIO_ENDPOINT: z.string().default('localhost'),
  MINIO_PORT: z.coerce.number().int().positive().default(9010),
  MINIO_USE_SSL: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),
  MINIO_ACCESS_KEY: z.string().min(1),
  MINIO_SECRET_KEY: z.string().min(1),
  MINIO_BUCKET_UPLOADS: z.string().default('storageos-uploads'),
  MINIO_BUCKET_INVOICES: z.string().default('storageos-invoices'),
  MINIO_BUCKET_PLANS: z.string().default('storageos-plans'),
  MINIO_BUCKET_REPORTS: z.string().default('storageos-reports'),
  /** Bucket PUBLIC-READ (anonymous download) para activos servidos en la web
   *  pública: imágenes de los locales en la landing. NO meter aquí nada
   *  sensible (documentos de clientes, PDFs de contratos viven en uploads). */
  MINIO_BUCKET_PUBLIC: z.string().default('storageos-public'),
  /** Base URL publica para servir objetos. En dev = http://localhost:9010. */
  MINIO_PUBLIC_URL: z.string().url().default('http://localhost:9010'),

  // --- Email provider ---
  /** Selecciona la implementacion. En dev/test = smtp (Mailpit). En prod = brevo o resend. */
  EMAIL_PROVIDER: z.enum(['smtp', 'resend', 'brevo']).default('smtp'),
  EMAIL_FROM_NAME: z.string().default('TrasterOS'),
  EMAIL_FROM_ADDRESS: z.string().email().default('no-reply@storageos.local'),

  // --- SMTP (provider = smtp / Mailpit en dev) ---
  SMTP_HOST: z.string().default('localhost'),
  SMTP_PORT: z.coerce.number().int().positive().default(1026),
  /** Credenciales del relay (p. ej. Brevo). Vacías = sin autenticación (Mailpit). */
  SMTP_USER: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  /** true = TLS implícito (puerto 465). Con 587 dejar false: se usa STARTTLS. */
  SMTP_SECURE: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),
  /** @deprecated alias historico de EMAIL_FROM_ADDRESS. */
  SMTP_FROM: z.string().email().default('no-reply@storageos.local'),
  /** @deprecated alias historico de EMAIL_FROM_NAME. */
  SMTP_FROM_NAME: z.string().default('TrasterOS'),

  // --- Resend (provider = resend) ---
  RESEND_API_KEY: z.string().default(''),
  /** Secreto de firma del webhook de Resend (`whsec_…`), para los avisos de entrega. */
  RESEND_WEBHOOK_SECRET: z.string().default(''),
  /** Token de la URL del webhook de Brevo (`?token=`), para los avisos de entrega.
   *  Aleatorio y de 32 caracteres o más (con menos, el API avisa al arrancar). */
  EMAIL_WEBHOOK_TOKEN: z.string().default(''),

  // --- Brevo (provider = brevo) ---
  BREVO_API_KEY: z.string().default(''),

  // --- WhatsApp (Fase 5: stub; Fase 8: WABA real) ---
  WHATSAPP_PROVIDER: z.enum(['stub', 'meta_waba']).default('stub'),
  WHATSAPP_FROM_PHONE_ID: z.string().default(''),
  WHATSAPP_ACCESS_TOKEN: z.string().default(''),
  // Inbound: token de verificación del webhook de Meta + app secret (firma).
  WHATSAPP_VERIFY_TOKEN: z.string().default(''),
  WHATSAPP_APP_SECRET: z.string().default(''),
  // Inbound de email: secret compartido con el proveedor de routing entrante.
  EMAIL_INBOUND_SECRET: z.string().default(''),
  /** Dominio de las direcciones de respuesta (`c-…@dominio`). Sin él, no hay respuesta por correo. */
  INBOUND_EMAIL_DOMAIN: z.string().optional(),

  // --- Lock provider (Fase 7) ---
  /** Selecciona la implementacion del control de accesos. `stub` registra
   *  intentos en BD sin abrir nada fisico (dev/test). `mqtt` publica
   *  comandos open/close en un broker MQTT comun. */
  // 'dahua' existió hasta el gateway: una instalación que aún lo tenga debe arrancar.
  LOCK_PROVIDER: z.preprocess(
    (v) => (v === 'dahua' ? undefined : v),
    z.enum(['stub', 'mqtt', 'http']).default('stub'),
  ),
  MQTT_BROKER_URL: z.string().default('mqtt://localhost:1883'),
  MQTT_USERNAME: z.string().default(''),
  MQTT_PASSWORD: z.string().default(''),
  /** Prefix por tenant: el topic final es `<prefix>/<tenantId>/<deviceTopic>/...`. */
  MQTT_TOPIC_PREFIX: z.string().default('storageos'),

  /** URL publica del frontend, usada para construir enlaces de los emails. */
  WEB_BASE_URL: z.string().url().default('http://localhost:3000'),
  /**
   * Secreto compartido con el web para revalidar (purgar la caché ISR) la web
   * pública del tenant al vuelo cuando cambia su plantilla/textos. Debe coincidir
   * con `REVALIDATE_SECRET` del web. Vacío = no se revalida al instante (la web
   * se refresca sola en la ventana ISR).
   */
  REVALIDATE_SECRET: z.string().default(''),
  /** URL pública del API (para callbacks server-a-servidor, p. ej. notificación Redsys). */
  API_BASE_URL: z.string().url().default('http://localhost:3001'),
  /**
   * App de Meta de la plataforma para «Conectar con Facebook» en Marketing →
   * Redes sociales (sin pegar el token a mano). Vacías = solo se puede pegar el token.
   */
  META_APP_ID: z.string().trim().default(''),
  META_APP_SECRET: z.string().trim().default(''),

  // --- Super admin (Fase 8) ---
  // SIN default (a proposito, como JWT_ACCESS_SECRET/MASTER_ENCRYPTION_KEY):
  // firma los JWT que dan control total de la plataforma. Un default hardcodeado
  // aqui es un secreto de facto publico en el repo -> si se olvida configurar en
  // un despliegue, cualquiera que lo conozca puede forjar un token de super admin.
  // Falla el arranque en vez de arrancar inseguro en silencio.
  SUPER_ADMIN_JWT_SECRET: z
    .string()
    .min(32, 'SUPER_ADMIN_JWT_SECRET debe tener al menos 32 caracteres'),
  SUPER_ADMIN_JWT_TTL_SECONDS: z.coerce.number().int().positive().default(28_800), // 8h
  /** TTL del refresh token de super admin (cookie httpOnly). Default 7d. */
  SUPER_ADMIN_REFRESH_TTL_SECONDS: z.coerce.number().int().positive().default(604_800), // 7d
  IMPERSONATION_TTL_SECONDS: z.coerce.number().int().positive().default(3_600), // 1h

  // --- Security alerts (Fase 12A.2) ---
  /** Numero de fallos en la ventana para disparar alerta de brute-force. */
  SECURITY_BRUTE_FORCE_THRESHOLD: z.coerce.number().int().positive().default(5),
  /** Ventana temporal (minutos) sobre la que se cuentan los fallos. */
  SECURITY_BRUTE_FORCE_WINDOW_MINUTES: z.coerce.number().int().positive().default(15),
  /** Destinatario de las alertas si en Alertas al admin no hay ningún email. */
  SECURITY_ALERT_EMAIL: optionalWhenEmpty(z.string().email()),

  // --- Webhooks (Fase 16A.1) ---
  /** Retencion de `webhook_deliveries` en dias. Cron diario a las 04:30
   *  borra entradas anteriores. Default 30. La tabla crece sin tope; con
   *  un tenant que dispara 1000 events/dia, 30d = 30k filas. Un valor por
   *  debajo de 7 (el mínimo) se sube a 7. */
  WEBHOOK_DELIVERIES_RETENTION_DAYS: z.coerce
    .number()
    .int()
    .positive()
    .default(30)
    .transform((days) => Math.min(Math.max(days, 7), 3650)),

  // --- Retención de datos (cron diario 04:00; borra filas antiguas de las
  //     tablas de crecimiento ilimitado para no llenar el disco del VPS) ---
  /** Audit logs: 24 meses por defecto (traza de compliance; conservador). */
  RETENTION_AUDIT_LOGS_DAYS: z.coerce.number().int().positive().default(730),
  /** Registro de accesos físicos (alto volumen): 180 días. */
  RETENTION_ACCESS_LOGS_DAYS: z.coerce.number().int().positive().default(180),
  /** Outbox de comunicaciones (emails/WhatsApp enviados): 180 días. */
  RETENTION_COMMUNICATIONS_DAYS: z.coerce.number().int().positive().default(180),
  // Preavisos SEPA: el deudor puede reclamar un adeudo no autorizado hasta 13 meses.
  RETENTION_SEPA_PRENOTICE_DAYS: z.coerce.number().int().positive().default(430),
  /** Feed de notificaciones in-app: 90 días. */
  RETENTION_NOTIFICATIONS_DAYS: z.coerce.number().int().positive().default(90),
  /** Conversaciones de WhatsApp Business: 365 días sin movimiento. */
  RETENTION_WHATSAPP_DAYS: z.coerce.number().int().positive().default(365),
  /** Visitas y clics de la web de los tenants: 16 meses (como Search Console). */
  RETENTION_WAITLIST_DAYS: z.coerce.number().int().positive().default(365),
  RETENTION_WEB_EVENTS_DAYS: z.coerce.number().int().positive().default(480),
  /** Mensajes del formulario de contacto de trasteros.pro: 2 años (la IP se quita a los 90 días). */
  RETENTION_CONTACT_MESSAGES_DAYS: z.coerce.number().int().positive().default(730),
  /** Eventos de seguridad (intentos de acceso fallidos): 90 días. */
  RETENTION_SECURITY_EVENTS_DAYS: z.coerce.number().int().positive().default(90),
  /** Sesiones del panel admin, días después de caducar. */
  RETENTION_ADMIN_SESSIONS_DAYS: z.coerce.number().int().positive().default(30),
  /** Registro de impersonaciones: 24 meses. */
  RETENTION_IMPERSONATION_LOGS_DAYS: z.coerce.number().int().positive().default(730),
  /** Registro de acciones del super admin: 24 meses (nunca menos de 90 días). */
  RETENTION_SUPER_ADMIN_AUDIT_DAYS: z.coerce
    .number()
    .int()
    .positive()
    .default(730)
    .transform((days) => Math.max(days, 90)),
  /** Envíos a la AEAT (Veri*Factu, con su CSV): 4 años, lo que prescribe una inspección. */
  RETENTION_VERIFACTU_SUBMISSIONS_DAYS: z.coerce.number().int().positive().default(1461),
  /** SEO Avanzado: cruces grandes de Search Console (búsqueda × página y × país), 25 meses. */
  RETENTION_SEO_GSC_DETAIL_DAYS: z.coerce.number().int().positive().default(760),
  /** SEO Avanzado: registro de peticiones a SISTRIX (MCP y API), 90 días. */
  /** Detalle del uso de IA (tokens y consultas): 25 meses, lo que enseñan las gráficas. */
  RETENTION_AI_USAGE_DAYS: z.coerce.number().int().min(62).default(760),
  RETENTION_SEO_API_REQUESTS_DAYS: z.coerce.number().int().positive().default(90),

  // --- Control de accesos: anti-fuerza-bruta en /access/verify ---
  //     Además del throttle por IP (60/min), lockout por DISPOSITIVO (frena el
  //     tecleo masivo de PINs en un lector) y por CREDENCIAL (frena el
  //     martilleo de una credencial concreta). Contador en Redis, fail-open.
  /** Ventana (segundos) en la que se cuentan los intentos fallidos. */
  ACCESS_BRUTEFORCE_WINDOW_SECONDS: z.coerce.number().int().positive().default(300),
  /** Fallos (PIN/QR no reconocido) por dispositivo antes de bloquearlo. */
  ACCESS_BRUTEFORCE_DEVICE_MAX: z.coerce.number().int().positive().default(10),
  /** Denegaciones sobre una MISMA credencial (excl. impago) antes de bloquearla. */
  ACCESS_BRUTEFORCE_CREDENTIAL_MAX: z.coerce.number().int().positive().default(20),
  /** Duración (segundos) del bloqueo una vez superado el umbral. */
  ACCESS_BRUTEFORCE_LOCKOUT_SECONDS: z.coerce.number().int().positive().default(900),

  // --- OpenAPI / Swagger ---
  /** Activa la documentacion interactiva en `/api/docs`. En produccion el
   *  default es `false`; cuando lo activamos para inspeccion temporal,
   *  recuerda exigir auth a nivel de Nginx Proxy Manager. En dev/test
   *  siempre se monta independientemente del valor (ver `main.ts`). */
  /**
   * Cobro con tarjeta/IBAN de los inquilinos por Stripe. Desactivado: la
   * cuenta de Stripe es la de la plataforma (sin Stripe Connect), así que el
   * dinero de los inquilinos acabaría en TrasterOS. Los tenants cobran por
   * Redsys/Bizum, GoCardless o remesa SEPA (cuentas propias).
   */
  TENANT_CARD_PAYMENTS_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),
  // --- Almacenamiento de ficheros ---
  /** `post`: formulario firmado con tope de tamaño. `put`: vuelta atrás, sin tope. */
  UPLOAD_METHOD: z.enum(['post', 'put']).default('post'),
  /** `true` para que la limpieza diaria BORRE lo subido sin usar; si no, solo lo lista. */
  ORPHAN_CLEANUP_DELETE: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),
  /** Aviso al super admin cuando un negocio pasa de estos GB (0 = sin aviso). */
  STORAGE_ALERT_GB: z.coerce.number().nonnegative().default(5),
  OPENAPI_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // --- Sentry ---
  /** DSN del proyecto Sentry. Sin valor, Sentry es un no-op total (dev/test
   *  no necesitan cuenta). Se lee en `instrument.ts` via `process.env`
   *  directamente (corre antes del ConfigService); aqui solo se valida. */
  SENTRY_DSN: optionalWhenEmpty(z.string().url()),
  /** Sample rate de tracing APM (0 = solo errores, sin transacciones). */
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),

  // --- Asistente IA ---
  /**
   * `anthropic` = usar `ANTHROPIC_API_KEY`. `stub` = simulador, solo en
   * desarrollo (en producción nunca responde: sin clave, «IA no configurada»).
   * Sin valor por defecto a propósito: el simulador hay que pedirlo.
   */
  AI_PROVIDER: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['stub', 'anthropic']).optional(),
  ),
  ANTHROPIC_API_KEY: z.string().optional(),
  /** Modelo del asistente si el panel no dice otro (vacío = el de por defecto). */
  AI_MODEL: z.string().optional(),
  // Precio del modelo (USD por millón de tokens) para estimar el coste de IA
  // por tenant en el panel del super admin. Solo informativo.
  AI_COST_INPUT_PER_MTOK_USD: z.coerce.number().min(0).default(3),
  AI_COST_OUTPUT_PER_MTOK_USD: z.coerce.number().min(0).default(15),

  // --- Search Console (extra «SEO local») ---
  /** JSON de la cuenta de servicio de Google (con `client_email` y `private_key`). */
  GSC_SERVICE_ACCOUNT_JSON: z.string().optional(),
  /** `stub` = sin llamar a Google (desarrollo). En tests siempre simulado. */
  GSC_MODE: z.enum(['stub', 'live']).optional(),
  /** SEO Avanzado: días de la carga inicial de un dominio (16 meses, lo que guarda Google). */
  SEO_GSC_INITIAL_DAYS: z.coerce.number().int().min(7).max(486).default(486),
  /** SISTRIX (MCP y API): `stub` = sin llamar a SISTRIX (desarrollo). En tests siempre simulado. */
  SISTRIX_MODE: z.enum(['stub', 'live']).optional(),
  /**
   * SEO Avanzado: clave de PageSpeed Insights (gratuita, de Google Cloud). Sin
   * ella la API funciona, pero con una cuota muy baja y compartida.
   */
  PAGESPEED_API_KEY: z.string().optional(),
  /** PageSpeed: `stub` = sin llamar a Google (desarrollo). En tests siempre simulado. */
  PAGESPEED_MODE: z.enum(['stub', 'live']).optional(),
  /**
   * Clics al mes de Google a partir de los que «Oportunidades de venta» propone SEO
   * Avanzado a un tenant con SEO local y dominio propio.
   */
  /** `off` apaga el primer rastreo y la primera medición al conectar el dominio de un tenant. */
  SEO_AUTO_START: z.enum(['on', 'off']).default('on'),
  SEO_ADVANCED_UPSELL_MIN_CLICKS: z.coerce.number().int().positive().default(100),
  /** Instagram y Facebook orgánico: `stub` = sin llamar a Meta. En tests siempre simulado. */
  SOCIAL_MODE: z.enum(['stub', 'live']).optional(),
  /**
   * Conversiones devueltas a Google Ads y Meta: `stub` = sin llamar a las
   * plataformas (desarrollo). En tests siempre simulado.
   */
  AD_CONVERSIONS_MODE: z.enum(['stub', 'live']).optional(),
  /**
   * Conversiones a GA4 por el Measurement Protocol (primer pago de las webs de
   * los negocios y altas de trasteros.pro): `stub` = sin llamar a Google
   * (desarrollo). En tests siempre simulado.
   */
  GA4_MP_MODE: z.enum(['stub', 'live']).optional(),

  // --- Notificaciones push (Web Push / VAPID) ---
  // Sin claves, el push queda desactivado (no-op). Generar con
  // `npx web-push generate-vapid-keys`.
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default('mailto:info@trasteros.pro'),

  // --- Logger ---
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  LOG_PRETTY: z
    .union([z.literal('true'), z.literal('false')])
    .default('true')
    .transform((v) => v === 'true'),
});

export const envSchema = envSchemaBase.superRefine((data, ctx) => {
  // Una variable de claves mal escrita se dice al arrancar, no al primer uso.
  const issue = (path: string, message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  // Sin la variable el API ejecutaría las tareas a la vez que el worker.
  if (data.NODE_ENV === 'production' && !process.env.ENABLE_WORKERS_IN_API) {
    issue('ENABLE_WORKERS_IN_API', 'En producción hay que indicar «true» o «false»');
  }
  let ids: string[] = [];
  try {
    ids = [...parseEncryptionKeys(data.ENCRYPTION_KEYS).keys()];
  } catch (err) {
    issue('ENCRYPTION_KEYS', (err as Error).message);
  }
  const active = data.ENCRYPTION_ACTIVE_KEY;
  if (active && active !== MASTER_KEY_ID && !ids.includes(active)) {
    issue('ENCRYPTION_ACTIVE_KEY', `ENCRYPTION_KEYS no tiene ninguna clave «${active}»`);
  }
  try {
    parseLinkSigningKeys(data.LINK_SIGNING_KEYS);
  } catch (err) {
    issue('LINK_SIGNING_KEYS', (err as Error).message);
  }
  // Con la integración real de WhatsApp activada, el webhook entrante SOLO
  // es seguro si puede verificar la firma de Meta. Sin el secret, el
  // controller cae a modo dev/stub (acepta mensajes sin firmar) — tolerable
  // sin integración real conectada, pero no con `meta_waba` activo: cualquiera
  // podría inyectar mensajes de WhatsApp falsos atribuidos a un cliente real.
  if (data.WHATSAPP_PROVIDER === 'meta_waba' && !data.WHATSAPP_APP_SECRET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['WHATSAPP_APP_SECRET'],
      message: 'WHATSAPP_APP_SECRET es obligatorio cuando WHATSAPP_PROVIDER=meta_waba',
    });
  }
});

export type Env = z.infer<typeof envSchema>;
