import { z } from 'zod';

import { TENANT_EVENTS, type TenantEventName, type TenantEventPayload } from './tenant-ecommerce';

/**
 * Analítica y publicidad de la web de un negocio: ajustes, Google Tag Manager y
 * el contenedor de partida que se importa en su cuenta.
 */
export const GTM_CONTAINER_REGEX = /^GTM-[A-Z0-9]{4,12}$/;
export const GOOGLE_ADS_ID_REGEX = /^AW-\d{6,14}$/;

const optionalId = (regex: RegExp, message: string) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .refine((v) => v === '' || regex.test(v), message)
    .optional();

/** PATCH /settings/tenant/web-analytics. Un campo sin enviar no cambia; `''` quita el ID. */
export const UpdateWebAnalyticsSchema = z.object({
  /** Apaga toda la medición de Google sin borrar los identificadores. */
  enabled: z.boolean().optional(),
  googleAnalyticsId: optionalId(/^G-[A-Z0-9]{4,}$/, 'Formato G-XXXXXXXXXX'),
  gtmContainerId: optionalId(GTM_CONTAINER_REGEX, 'Formato GTM-XXXXXXX'),
  /** GA4 lo manda el contenedor de GTM y la web deja de cargarlo por su cuenta. */
  ga4ViaGtm: z.boolean().optional(),
  googleAdsId: optionalId(GOOGLE_ADS_ID_REGEX, 'Formato AW-XXXXXXXXXX'),
  /** Tamaños, importes, contratación pagada y devoluciones. */
  ecommerce: z.boolean().optional(),
  /** De dónde llega cada visitante (campaña, red social, buscador…). */
  attribution: z.boolean().optional(),
});
export type UpdateWebAnalyticsInput = z.infer<typeof UpdateWebAnalyticsSchema>;

export interface WebAnalyticsSettingsDto {
  enabled: boolean;
  googleAnalyticsId: string | null;
  gtmContainerId: string | null;
  ga4ViaGtm: boolean;
  googleAdsId: string | null;
  ecommerce: boolean;
  attribution: boolean;
  /** Dominio propio activo: GTM solo se carga en él. Null = GTM no se carga. */
  customDomain: string | null;
  /**
   * Los contratos se mandan además directamente a Google Ads (Marketing →
   * Canales): importar también `purchase` de GA4 contaría dos veces la venta.
   */
  directAdsConversions: boolean;
}

/** Lo que necesita la web pública (sin secretos: son identificadores públicos). */
export interface PublicWebAnalyticsDto {
  /** Null si no tiene, si la analítica está apagada o si no hay dominio propio activo. */
  gtmContainerId: string | null;
  ga4ViaGtm: boolean;
  googleAdsId: string | null;
  ecommerce: boolean;
  attribution: boolean;
}

/**
 * ¿Se puede cargar el contenedor en esta dirección? Un contenedor ejecuta
 * código de quien lo administra: solo en el dominio propio del negocio, nunca
 * en el de la plataforma, donde conviviría con las sesiones de los demás.
 */
export function gtmAllowedOnHost(hostname: string, customDomain: string | null): boolean {
  const bare = (h: string) =>
    h
      .trim()
      .toLowerCase()
      .replace(/^www\./, '');
  return !!customDomain && bare(hostname) === bare(customDomain);
}

/** Eventos de comercio electrónico: no salen con esa opción apagada. */
const ECOMMERCE_EVENTS: ReadonlySet<TenantEventName> = new Set<TenantEventName>([
  'view_item_list',
  'select_item',
  'view_item',
  'view_promotion',
  'select_promotion',
  'begin_checkout',
  'purchase',
  'refund',
]);

/** Parámetros con importes o artículos. */
const ECOMMERCE_PARAMS = [
  'items',
  'value',
  'currency',
  'tax',
  'coupon',
  'transaction_id',
  'item_list_id',
  'promotion_id',
  'promotion_name',
  'creative_slot',
] as const;
const MONEY_PARAMS = new Set<string>([...ECOMMERCE_PARAMS, 'monthly_rental_price']);

/** Sin comercio electrónico: null si el evento no sale; si sale, va sin importes. */
export function withEcommerceSetting(
  name: TenantEventName,
  payload: TenantEventPayload,
  ecommerce: boolean,
): TenantEventPayload | null {
  if (ecommerce) return payload;
  if (ECOMMERCE_EVENTS.has(name)) return null;
  return Object.fromEntries(Object.entries(payload).filter(([k]) => !MONEY_PARAMS.has(k)));
}

/** Parámetros que van sueltos (los de comercio electrónico van en `ecommerce`). */
export const GTM_EVENT_PARAMS: string[] = [
  ...new Set(
    Object.values(TENANT_EVENTS)
      .flatMap((p) => [...p] as string[])
      .filter((p) => !(ECOMMERCE_PARAMS as readonly string[]).includes(p)),
  ),
  'page_location',
].sort();

/**
 * Un evento en el formato de `dataLayer`. Los parámetros que no lleva van como
 * `undefined`: GTM recuerda los del evento anterior y los mezclaría.
 * `ga4MeasurementId` solo va si GA4 lo manda el contenedor: sin él, las
 * etiquetas de GA4 del contenedor de partida no se activan.
 */
export function gtmEvent(
  name: TenantEventName,
  payload: TenantEventPayload,
  ga4MeasurementId: string | null,
): Record<string, unknown> {
  const ecommerce: Record<string, unknown> = {};
  const params: Record<string, unknown> = Object.fromEntries(
    GTM_EVENT_PARAMS.map((p) => [p, undefined]),
  );
  for (const [k, v] of Object.entries(payload)) {
    if ((ECOMMERCE_PARAMS as readonly string[]).includes(k)) ecommerce[k] = v;
    else params[k] = v;
  }
  return {
    event: name,
    ga4_measurement_id: ga4MeasurementId ?? undefined,
    ...params,
    ...(Object.keys(ecommerce).length > 0 ? { ecommerce } : {}),
  };
}

/** Evento con el que la web avisa al contenedor de que GA4 va por él. */
export const GTM_GA4_READY_EVENT = 'trasteros_ga4_ready';

// ---------------------------------------------------------------------------
// Contenedor de partida (Administrar → Importar contenedor)
// ---------------------------------------------------------------------------

type GtmParam =
  | { type: 'TEMPLATE' | 'BOOLEAN' | 'INTEGER'; key?: string; value: string }
  | { type: 'LIST'; key?: string; list: GtmParam[] }
  | { type: 'MAP'; map: GtmParam[] };

const text = (key: string, value: string): GtmParam => ({ type: 'TEMPLATE', key, value });
const bool = (key: string, value: boolean): GtmParam => ({
  type: 'BOOLEAN',
  key,
  value: String(value),
});
const settings = (key: string, rows: [string, string][]): GtmParam => ({
  type: 'LIST',
  key,
  list: rows.map(([parameter, value]) => ({
    type: 'MAP',
    map: [text('parameter', parameter), text('parameterValue', value)],
  })),
});
const equals = (type: 'EQUALS' | 'MATCH_REGEX', variable: string, value: string) => ({
  type,
  parameter: [text('arg0', `{{${variable}}}`), text('arg1', value)],
});

/**
 * Los que nunca pasan por el contenedor: la compra y la devolución las manda el
 * servidor, y la firma y el pago van en páginas donde no se carga GTM.
 */
const OUTSIDE_GTM: ReadonlySet<TenantEventName> = new Set<TenantEventName>([
  'purchase',
  'refund',
  'contract_signed',
  'add_payment_info',
  'payment_redirect',
]);

export const GTM_GA4_ID_VARIABLE = 'TrasterOS - ID de medición GA4';

/**
 * Archivo importable: etiqueta de Google, un activador con todos los eventos de
 * la web y una etiqueta de evento de GA4 con su comercio electrónico. No lleva
 * ningún identificador: el de GA4 llega de la web de cada negocio, en una sola
 * variable. Las etiquetas exigen el permiso de analítica.
 */
export function buildGtmContainer(): Record<string, unknown> {
  const ids = { accountId: '0', containerId: '0' };
  const dlv = (name: string) => `TrasterOS - ${name}`;
  const events = (Object.keys(TENANT_EVENTS) as TenantEventName[]).filter(
    (e) => !OUTSIDE_GTM.has(e),
  );
  const variables: { name: string; key: string }[] = [
    { name: GTM_GA4_ID_VARIABLE, key: 'ga4_measurement_id' },
    { name: dlv('page_referrer'), key: 'page_referrer' },
    ...GTM_EVENT_PARAMS.map((p) => ({ name: dlv(p), key: p })),
  ];
  const needsAnalytics = {
    consentStatus: 'NEEDED',
    consentType: { type: 'LIST', list: [{ type: 'TEMPLATE', value: 'analytics_storage' }] },
  };
  const tag = {
    ...ids,
    tagFiringOption: 'ONCE_PER_EVENT',
    monitoringMetadata: { type: 'MAP' },
    consentSettings: needsAnalytics,
  };
  return {
    exportFormatVersion: 2,
    containerVersion: {
      path: 'accounts/0/containers/0/versions/0',
      ...ids,
      containerVersionId: '0',
      name: 'TrasterOS - GA4',
      container: {
        path: 'accounts/0/containers/0',
        ...ids,
        name: 'TrasterOS - GA4',
        publicId: 'GTM-XXXXXXX',
        usageContext: ['WEB'],
      },
      tag: [
        {
          ...tag,
          tagId: '1',
          name: 'TrasterOS - Etiqueta de Google (GA4)',
          type: 'googtag',
          parameter: [
            text('tagId', `{{${GTM_GA4_ID_VARIABLE}}}`),
            settings('configSettingsTable', [
              ['page_location', `{{${dlv('page_location')}}}`],
              ['page_referrer', `{{${dlv('page_referrer')}}}`],
            ]),
          ],
          firingTriggerId: ['1'],
        },
        {
          ...tag,
          tagId: '2',
          name: 'TrasterOS - Eventos de GA4',
          type: 'gaawe',
          parameter: [
            bool('sendEcommerceData', true),
            text('getEcommerceDataFrom', 'dataLayer'),
            text('eventName', '{{Event}}'),
            text('measurementIdOverride', `{{${GTM_GA4_ID_VARIABLE}}}`),
            text('eventSettingsVariable', `{{${dlv('Parámetros de evento')}}}`),
          ],
          firingTriggerId: ['2'],
        },
      ],
      trigger: [
        {
          ...ids,
          triggerId: '1',
          name: 'TrasterOS - GA4 listo',
          type: 'CUSTOM_EVENT',
          customEventFilter: [equals('EQUALS', '_event', GTM_GA4_READY_EVENT)],
        },
        {
          ...ids,
          triggerId: '2',
          name: 'TrasterOS - Eventos de la web',
          type: 'CUSTOM_EVENT',
          customEventFilter: [equals('MATCH_REGEX', '_event', `^(${events.join('|')})$`)],
          filter: [equals('MATCH_REGEX', GTM_GA4_ID_VARIABLE, '^G-')],
        },
      ],
      variable: [
        ...variables.map((v, i) => ({
          ...ids,
          variableId: String(i + 1),
          name: v.name,
          type: 'v',
          parameter: [
            { type: 'INTEGER', key: 'dataLayerVersion', value: '2' },
            bool('setDefaultValue', false),
            text('name', v.key),
          ],
          formatValue: {},
        })),
        {
          ...ids,
          variableId: String(variables.length + 1),
          name: dlv('Parámetros de evento'),
          type: 'gtes',
          parameter: [
            settings(
              'eventSettingsTable',
              GTM_EVENT_PARAMS.map((p): [string, string] => [p, `{{${dlv(p)}}}`]),
            ),
          ],
        },
      ],
      builtInVariable: [{ ...ids, type: 'EVENT', name: 'Event' }],
    },
  };
}
