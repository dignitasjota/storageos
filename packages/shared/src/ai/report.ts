/**
 * Panel admin → Asistente IA: informe de coste y margen, modelos disponibles e
 * historial de cambios.
 */

/** Nombre de cada función que gasta IA (columna `feature` del consumo). */
export const AI_FEATURE_LABELS: Record<string, string> = {
  chat: 'Asistente del panel',
  portal: 'Área de clientes',
  web_chat: 'Chat de la web',
  suggest_reply: 'Sugerir respuesta',
  ad_campaign: 'Borrador de anuncios',
  suggested_actions: 'Sugerencias de hoy',
  area_page_draft: 'Redactar páginas de zona',
  blog_post_draft: 'Redactar entradas del blog',
  promo_landing_draft: 'Redactar landings',
  competitor_parse: 'Leer la web de la competencia',
  expense_receipt: 'Leer justificantes de gastos',
  seo_assistant: 'Asistente de SEO',
  sales_summary: 'Resúmenes de los comerciales',
  ai_test: 'Pruebas del panel admin',
};

export function aiFeatureLabel(feature: string): string {
  return AI_FEATURE_LABELS[feature] ?? feature;
}

/** Funciones que usan el «modelo para redacciones» si se ha puesto uno. */
export const AI_DRAFT_FEATURES: readonly string[] = [
  'suggest_reply',
  'ad_campaign',
  'suggested_actions',
  'area_page_draft',
  'blog_post_draft',
  'promo_landing_draft',
];

/** Con menos consultas que estas, el coste medio es solo orientativo. */
export const AI_COST_MIN_SAMPLE = 30;

export interface AiCostByFeatureDto {
  feature: string;
  label: string;
  /** Consultas (preguntas) y llamadas al modelo (una pregunta puede hacer varias). */
  queries: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** null si la función no cuenta consultas. */
  avgCostPerQueryUsd: number | null;
}

/** Detalle por día, función y modelo (para el CSV). */
export interface AiCostRowDto {
  /** AAAA-MM-DD, hora de España. */
  date: string;
  feature: string;
  model: string;
  queries: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/**
 * Lo que deja un extra que añade consultas del asistente o respuestas del chat
 * de la web, si el cliente las gasta todas.
 */
export interface AiExtraMarginDto {
  slug: string;
  name: string;
  /** Precio al mes sin IVA. */
  priceEur: number;
  /** Consultas al mes que añade cada unidad. */
  queries: number;
  /** Respuestas al mes del chat de la web que añade cada unidad. */
  webReplies: number;
  /** Coste de gastarlas todas; null sin datos de coste. */
  fullUseCostEur: number | null;
  marginEur: number | null;
  /** Unidades contratadas ahora y lo que se cobra por ellas al mes (sin IVA). */
  unitsContracted: number;
  revenueEur: number;
}

/** Lo que cuesta la IA de un plan frente a su cuota. */
export interface AiPlanMarginDto {
  slug: string;
  name: string;
  /** Cuota mensual del plan, sin IVA. */
  priceEur: number;
  /** Consultas al mes incluidas y respuestas del chat web (null = sin tope). */
  queryLimit: number | null;
  webLimit: number | null;
  /** Tenants activos o en prueba en el plan. */
  tenants: number;
  /** Coste de IA medio por tenant en el mes del informe. */
  avgCostEur: number;
  /** Cuota menos coste medio. */
  marginEur: number;
  /** Coste si un tenant gasta todo lo incluido; null si no hay tope o faltan datos. */
  fullUseCostEur: number | null;
  fullUseMarginEur: number | null;
}

export interface AiCostReportDto {
  /** AAAA-MM (hora de España). */
  month: string;
  /** Euros por dólar (Finanzas → ajustes de costes). */
  usdEurRate: number;
  costUsd: number;
  costEur: number;
  /** La IA de WhatsApp con la clave de la plataforma: aparte, no está en `costUsd`. */
  whatsappCostUsd: number;
  queries: number;
  webReplies: number;
  avgCostPerQueryUsd: number | null;
  avgCostPerWebReplyUsd: number | null;
  /** Pocas consultas: las medias son solo orientativas. */
  lowSample: boolean;
  byFeature: AiCostByFeatureDto[];
  byModel: { model: string; calls: number; costUsd: number; priceKnown: boolean }[];
  /** Un punto por día del mes (hasta hoy). */
  days: { date: string; queries: number; costUsd: number }[];
  rows: AiCostRowDto[];
  extras: AiExtraMarginDto[];
  plans: AiPlanMarginDto[];
}

export interface AiModelOptionDto {
  id: string;
  name: string;
  /** USD por millón de tokens; null si no conocemos el precio. */
  inputPerMTokUsd: number | null;
  outputPerMTokUsd: number | null;
}

export interface AiModelListDto {
  /** true = leída ahora de Anthropic; false = la lista fija de respaldo. */
  live: boolean;
  models: AiModelOptionDto[];
}

/** Nombre de cada ajuste en el historial de cambios. */
export const AI_SETTING_LABELS: Record<string, string> = {
  panelModel: 'Modelo',
  panelPortalModel: 'Modelo del área de clientes',
  panelDraftModel: 'Modelo de las redacciones',
  panelWebModel: 'Modelo del chat de la web',
  monthlyQueryLimit: 'Consultas al mes por tenant',
  dailyUserLimit: 'Consultas al día por persona',
  portalDailyLimit: 'Preguntas al día por inquilino',
  webMonthlyLimit: 'Respuestas del chat web al mes',
  webVisitorDailyLimit: 'Preguntas al día por visitante',
  monthlyCostAlertUsd: 'Aviso de gasto ($)',
  monthlyCostCapUsd: 'Tope de gasto ($)',
  planLimits: 'Límites por plan',
};

export interface AiSettingsChangeDto {
  id: string;
  occurredAt: string;
  /** Quién lo cambió (null si ya no existe). */
  author: string | null;
  changes: { label: string; detail: string }[];
}
