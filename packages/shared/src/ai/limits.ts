import { z } from 'zod';

import { AiApiKeySchema } from '../whatsapp';

/**
 * Asistente IA del panel: clave y modelo de la plataforma (editables desde el
 * panel admin; si no, las variables de entorno) y límite de consultas.
 */

/** Consultas al mes incluidas por tenant y al día por usuario, por defecto. */
export const DEFAULT_AI_MONTHLY_QUERY_LIMIT = 300;
export const DEFAULT_AI_DAILY_USER_LIMIT = 50;
/** Preguntas al día por inquilino en el chatbot del área de clientes. */
export const DEFAULT_AI_PORTAL_DAILY_LIMIT = 20;
/**
 * Chat de la web pública del tenant (visitantes anónimos): respuestas al mes
 * por tenant (aparte de las del panel) y por visitante al día, y modelo (uno
 * barato por defecto).
 */
export const DEFAULT_WEB_CHAT_MONTHLY_LIMIT = 300;
export const DEFAULT_WEB_CHAT_VISITOR_DAILY_LIMIT = 15;
/** `feature` de las respuestas del chat de la web en el registro de uso de IA. */
export const WEB_CHAT_AI_FEATURE = 'web_chat';
export const DEFAULT_WEB_CHAT_MODEL = 'claude-haiku-5-5';
/** A partir de qué parte del límite se avisa (80 %). */
export const AI_LIMIT_WARNING_RATIO = 0.8;

/*
 * Los límites significan siempre lo mismo: **0 = bloqueado** y **null (campo
 * vacío) = sin tope**. En un ajuste propio de un tenant o de un plan, vacío =
 * «el general».
 */

/**
 * Límite mensual de un tenant: el suyo propio, o el de su plan, o el general;
 * más lo que suman sus extras contratados. Es la misma regla para las
 * consultas del asistente del panel («IA ampliada»), las respuestas de la IA
 * de WhatsApp y las del chat con IA de la web (sus paquetes):
 *
 * - **vacío (null) = sin tope**: los paquetes no cambian nada (y no se ofrecen);
 * - **0 = bloqueado**, pero un paquete contratado suma sobre ese 0: el negocio
 *   tiene justo lo que ha comprado (si no, pagarlo no le daría nada);
 * - un paquete suspendido o quitado deja de sumar.
 */
export function effectiveAiMonthlyLimit(args: {
  /** Límite propio del tenant (null = el de su plan o el general). */
  tenantLimit: number | null | undefined;
  planLimits: unknown;
  planSlug: string | null | undefined;
  /** Límite general (null = sin tope). */
  general: number | null;
  /** Lo que añaden los extras contratados (activos × cantidad). */
  extra?: number;
}): number | null {
  const plans = (args.planLimits ?? {}) as Record<string, unknown>;
  const plan = args.planSlug ? plans[args.planSlug] : undefined;
  const base = args.tenantLimit ?? (typeof plan === 'number' ? plan : args.general);
  return base === null ? null : base + (args.extra ?? 0);
}

/** Límites por plan guardados (`{ slug: n }`): solo los enteros desde 0. */
export function parseAiPlanLimits(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[k] = v;
  }
  return out;
}

/** Qué límite amplía un paquete de IA. */
export type AiPackKind = 'ai' | 'whatsapp' | 'web_chat';

/**
 * Paquete (extra del catálogo) con el que un negocio amplía un límite mensual
 * de IA. Se contrata en Configuración → Suscripción, como cualquier extra.
 */
export interface AiReplyPackDto {
  addonId: string;
  slug: string;
  name: string;
  /** Respuestas (o consultas) al mes que suma cada unidad. */
  replies: number;
  /** Precio de catálogo al mes por unidad. */
  priceMonthly: number;
  /** Unidades que ya tiene contratadas (0 = no lo tiene). */
  quantity: number;
  /** Lo tiene suspendido por un pago pendiente (no suma). */
  suspended: boolean;
}

/** Dónde se contrata un paquete (Suscripción, con el extra señalado). */
export function aiPackHref(pack: { slug: string }): string {
  return `/settings/saas-billing?extra=${encodeURIComponent(pack.slug)}#extras`;
}

/**
 * Cómo se amplía con ese paquete: contratándolo en Suscripción o, si ya lo
 * tiene, pidiendo más unidades a soporte (la cantidad no se cambia sola). null
 * si lo tiene suspendido por un pago pendiente: primero se regulariza.
 */
export function aiPackOffer(
  pack: AiReplyPackDto,
  unit = 'respuestas',
): { href: string; label: string; text: string } | null {
  if (pack.suspended) return null;
  if (pack.quantity > 0) {
    return {
      href: '/support',
      label: 'Pedir más',
      text: `Ya tienes «${pack.name}» (+${pack.replies * pack.quantity} ${unit} al mes). Para añadir más unidades, escribe a soporte.`,
    };
  }
  return {
    href: aiPackHref(pack),
    label: 'Ampliar',
    text: `Puedes ampliarlas con el extra «${pack.name}» (+${pack.replies} ${unit} al mes) en Configuración → Suscripción.`,
  };
}

/**
 * ¿Toca ofrecer ampliar? Desde el 80 % del límite (o con el límite a 0 y el
 * negocio sin respuestas). Sin tope no hay nada que ampliar.
 */
export function aiPackWorthOffering(used: number, limit: number | null): boolean {
  if (limit === null) return false;
  return used >= Math.ceil(limit * AI_LIMIT_WARNING_RATIO);
}

/**
 * Lee un campo de límite de un formulario: vacío = null; un entero desde 0.
 * Cualquier otra cosa («-1», «abc», «2,5») no vale: nunca se convierte en 0.
 */
export function parseAiLimitInput(
  raw: string,
  max = 1_000_000,
): { ok: true; value: number | null } | { ok: false } {
  const v = raw.trim();
  if (v === '') return { ok: true, value: null };
  if (!/^\d{1,7}$/.test(v)) return { ok: false };
  const n = Number(v);
  return n <= max ? { ok: true, value: n } : { ok: false };
}

/**
 * De dónde sale la clave que se usa: el panel, las variables, el simulador
 * (solo pruebas y desarrollo con `AI_PROVIDER=stub`) o ninguna (la IA no
 * responde).
 */
export type AiKeySource = 'panel' | 'env' | 'demo' | 'none';

export interface PlatformAiSettingsDto {
  source: AiKeySource;
  /** Modelo que se usa ahora. */
  model: string;
  /** Lo guardado en el panel. */
  panelKeyConfigured: boolean;
  panelKeyLast4: string | null;
  panelModel: string | null;
  /** Hay una clave guardada que no se puede descifrar (no se usa). */
  panelKeyUnreadable: boolean;
  /** Lo que hay en las variables de entorno (respaldo). */
  envKeyConfigured: boolean;
  envModel: string | null;
  /** Modelo que se usa si ni el panel ni las variables dicen otro. */
  defaultModel: string;
  /** 0 = bloqueado; null = sin tope. */
  monthlyQueryLimit: number | null;
  dailyUserLimit: number | null;
  portalDailyLimit: number | null;
  /** Chat de la web: modelo que se usa, el guardado y los límites. */
  webModel: string;
  panelWebModel: string | null;
  webMonthlyLimit: number | null;
  webVisitorDailyLimit: number | null;
  /** Aviso de gasto del mes (USD); null = sin aviso. */
  monthlyCostAlertUsd: number | null;
  /** Tope duro del gasto del mes (USD): null = sin tope (por defecto); 0 = bloqueada. */
  monthlyCostCapUsd: number | null;
  /** Modelo guardado para el área de clientes y las redacciones; null = el general. */
  panelPortalModel: string | null;
  panelDraftModel: string | null;
  /** Consultas al mes por plan (slug → n). */
  planLimits: Record<string, number>;
  updatedAt: string | null;
}

/** Uso y coste del asistente IA en el mes (panel admin). */
export interface PlatformAiUsageDto {
  /** AAAA-MM. */
  month: string;
  /** Preguntas con la clave de la plataforma y con las claves de los tenants. */
  queries: number;
  ownKeyQueries: number;
  /** Respuestas del chat de la web con la clave de la plataforma (tienen su propio límite). */
  webReplies: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Gasto previsto a final de mes al ritmo actual. */
  projectedCostUsd: number;
  alertUsd: number | null;
  overAlert: boolean;
  /** Tope duro (null = sin tope) y si ya se ha alcanzado (la IA está pausada). */
  capUsd: number | null;
  capReached: boolean;
  /** Los tenants que más gastan este mes. */
  topTenants: { tenantId: string; name: string; queries: number; costUsd: number }[];
  /**
   * Uso propio de la plataforma (asistente de SEO del panel admin, resumen de
   * cuentas de los comerciales y las pruebas), sin tenant: llamadas al modelo y
   * su coste, que ya va sumado en `costUsd`.
   */
  platformOwn: { calls: number; costUsd: number };
  /**
   * IA de WhatsApp con la clave de la plataforma: va aparte, NO está en
   * `costUsd` ni en la previsión.
   */
  whatsapp: { calls: number; costUsd: number };
}

/** Modelos de Claude que se proponen en el panel (se puede escribir otro). */
export const SUGGESTED_AI_MODELS = [
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-fable-5-2',
] as const;

const AiModelIdSchema = z
  .string()
  .trim()
  .max(100)
  .regex(/^[a-zA-Z0-9._:-]*$/, 'Modelo no válido');

/** Un límite: entero desde 0 (bloqueado) o null (sin tope). */
const aiLimit = (max: number) => z.number().int().min(0).max(max).nullable().optional();

export const UpdatePlatformAiSettingsSchema = z.object({
  /** Clave nueva; `''` la quita (vuelve a las variables de entorno). */
  apiKey: AiApiKeySchema.optional().or(z.literal('')),
  /** Modelo; `''` = el de las variables o el de por defecto. */
  model: AiModelIdSchema.optional(),
  monthlyQueryLimit: aiLimit(1_000_000),
  dailyUserLimit: aiLimit(100_000),
  portalDailyLimit: aiLimit(100_000),
  /** Modelo del chat de la web; `''` = el de por defecto. */
  webModel: AiModelIdSchema.optional(),
  webMonthlyLimit: aiLimit(1_000_000),
  webVisitorDailyLimit: aiLimit(1000),
  monthlyCostAlertUsd: z.number().min(0).max(1_000_000).nullable().optional(),
  /** Tope duro del gasto del mes (USD): null = sin tope; 0 = bloqueada. */
  monthlyCostCapUsd: z.number().min(0).max(1_000_000).nullable().optional(),
  /** Modelo del área de clientes; `''` = el general. */
  portalModel: AiModelIdSchema.optional(),
  /** Modelo de las redacciones y sugerencias; `''` = el general. */
  draftModel: AiModelIdSchema.optional(),
  planLimits: z.record(z.string().max(60), z.number().int().min(0).max(1_000_000)).optional(),
});
export type UpdatePlatformAiSettingsInput = z.infer<typeof UpdatePlatformAiSettingsSchema>;

/**
 * Probar la IA de la plataforma sin guardar nada: la clave y el modelo escritos
 * (si no llegan, los que se usan ahora) y, opcionalmente, una pregunta.
 */
export const TestAiPromptSchema = z.object({
  prompt: z.string().trim().max(2000, 'La pregunta admite como mucho 2.000 caracteres').optional(),
  apiKey: AiApiKeySchema.optional(),
  model: AiModelIdSchema.optional(),
});
export type TestAiPromptInput = z.infer<typeof TestAiPromptSchema>;

export interface AiConnectionTestDto {
  ok: boolean;
  model: string;
  source: AiKeySource;
  message: string;
  /** Respuesta del modelo a la pregunta de prueba (si se mandó una). */
  answer?: string | null;
  /** Cuánto ha tardado en responder (o en fallar); null si no se llegó a llamar. */
  latencyMs: number | null;
  /** Lo consumido por la prueba y su coste estimado. */
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

/** Consumo del asistente IA de un tenant en el mes (hora de Madrid). */
export interface AiUsageDto {
  /** AAAA-MM. */
  month: string;
  used: number;
  /** Límite efectivo: el del tenant o el general + extras. 0 = bloqueado; null = sin tope. */
  limit: number | null;
  /** Del límite, cuánto viene de extras contratados. */
  extra: number;
  /** El super admin le puso un límite propio. */
  customLimit: boolean;
  /** Consultas del usuario que pregunta hoy y su tope diario. */
  dailyUsed: number | null;
  dailyLimit: number | null;
  /** Día en que se reinicia (YYYY-MM-DD, primer día del mes siguiente). */
  resetsOn: string;
  /** platform = la IA de TrasterOS (con límite); own = siempre su clave. */
  mode: AiKeyMode;
  /** Tiene su propia clave (se usa sola al gastar las consultas del mes). */
  ownKeyConfigured: boolean;
  /** Consultas del mes hechas con su propia clave (no cuentan para el límite). */
  ownQueries: number;
  /** Chat de la web pública: respuestas del mes (con la IA de TrasterOS) y su límite. */
  webUsed: number;
  /** Límite efectivo: el suyo o el general + paquetes. 0 = bloqueado; null = sin tope. */
  webLimit: number | null;
  webCustomLimit: boolean;
  /** Del límite del chat de la web, cuánto viene de paquetes contratados. */
  webExtra: number;
  /** Paquete con el que puede ampliar el chat de la web (null = no se le ofrece). */
  webPack: AiReplyPackDto | null;
}

export const AiKeyModeEnum = z.enum(['platform', 'own']);
export type AiKeyMode = z.infer<typeof AiKeyModeEnum>;

export const UpdateTenantAiLimitSchema = z.object({
  /** null = el general + extras; 0 = bloqueado; sin enviar = no cambia. */
  monthlyLimit: z.number().int().min(0).max(1_000_000).nullable().optional(),
  /** Respuestas al mes del chat de la web (null = el general). */
  webMonthlyLimit: z.number().int().min(0).max(1_000_000).nullable().optional(),
  mode: AiKeyModeEnum.optional(),
});
export type UpdateTenantAiLimitInput = z.infer<typeof UpdateTenantAiLimitSchema>;

/** Clave propia del tenant para el asistente del panel (Configuración → Asistente IA). */
export interface TenantAiSettingsDto {
  mode: AiKeyMode;
  ownKeyConfigured: boolean;
  ownKeyLast4: string | null;
  ownModel: string | null;
  /** Modelo que se usa con su clave si no pone otro. */
  defaultModel: string;
}

export const UpdateTenantAiSettingsSchema = z.object({
  /** Clave de Anthropic; `''` la quita. */
  apiKey: AiApiKeySchema.optional().or(z.literal('')),
  model: z
    .string()
    .trim()
    .max(100)
    .regex(/^[a-zA-Z0-9._:-]*$/, 'Modelo no válido')
    .optional(),
});
export type UpdateTenantAiSettingsInput = z.infer<typeof UpdateTenantAiSettingsSchema>;

/** Probar una clave escrita sin guardarla (sin `apiKey`, se prueba la guardada). */
export const TestTenantAiSettingsSchema = z.object({
  apiKey: AiApiKeySchema.optional(),
  model: z
    .string()
    .trim()
    .max(100)
    .regex(/^[a-zA-Z0-9._:-]*$/, 'Modelo no válido')
    .optional(),
});
export type TestTenantAiSettingsInput = z.infer<typeof TestTenantAiSettingsSchema>;

/** Resultado de probar la clave propia del tenant. */
export interface TenantAiTestDto {
  ok: boolean;
  model: string;
  message: string;
}
