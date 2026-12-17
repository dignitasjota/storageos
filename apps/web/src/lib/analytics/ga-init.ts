import {
  type ConsentCategories,
  consentModeState,
  EMAIL_QUERY_SOURCE,
  GTM_GA4_READY_EVENT,
  NO_CONSENT,
  PERSONAL_QUERY_SOURCE,
  SECRET_PATH_SOURCE,
  SECRET_QUERY_SOURCE,
} from '@storageos/shared';

/** Limpia una dirección de enlaces secretos y datos personales (en el navegador). */
const CLEAN_FN = `var clean = function (u) {
    return String(u || '')
      .replace(new RegExp(${JSON.stringify(SECRET_PATH_SOURCE)}, 'g'), '/$1/enlace')
      .replace(new RegExp(${JSON.stringify(SECRET_QUERY_SOURCE)}, 'gi'), '$1enlace')
      .replace(new RegExp(${JSON.stringify(PERSONAL_QUERY_SOURCE)}, 'gi'), '$1x')
      .replace(new RegExp(${JSON.stringify(EMAIL_QUERY_SOURCE)}, 'gi'), '$1x');
  };`;

/**
 * Arranque de Google Analytics 4 (`gtag`). Si la dirección o la página de la
 * que se viene llevan un enlace secreto (firma del contrato, invitación,
 * cambio de contraseña…), se le manda sin él: quien vea los informes de
 * Analytics podría firmar o entrar en una cuenta con ese enlace. Tampoco van
 * los datos personales que traiga la dirección (el enlace de una propuesta
 * comercial lleva `/register?email=…&name=…`): se cambian por `x`.
 */
export function gaInitScript(
  measurementId: string,
  extra: Record<string, unknown> = {},
  consent?: ConsentCategories,
  /** Con Google Tag Manager en la página, `gtag` usa su propia capa para no mezclarse. */
  layer: string = 'dataLayer',
): string {
  // Consent Mode v2: todo denegado y, acto seguido, lo que eligió el visitante.
  // Tiene que ir antes de `config`. En modo básico esto solo se carga con permiso.
  const consentCommands = consent
    ? `gtag('consent', 'default', ${JSON.stringify(consentModeState(NO_CONSENT))});
gtag('consent', 'update', ${JSON.stringify(consentModeState(consent))});
gtag('set', 'ads_data_redaction', ${!consent.ads});
`
    : '';
  return `window.${layer} = window.${layer} || [];
function gtag(){window.${layer}.push(arguments);}
${consentCommands}gtag('js', new Date());
(function () {
  ${CLEAN_FN}
  var cfg = ${JSON.stringify(extra)};
  var loc = clean(location.href);
  if (loc !== location.href) cfg.page_location = loc;
  var ref = clean(document.referrer);
  if (ref !== document.referrer) cfg.page_referrer = ref;
  gtag('config', ${JSON.stringify(measurementId)}, cfg);
})();`;
}

/**
 * Arranque de Google Tag Manager. Antes que nada, el estado del permiso
 * (Consent Mode v2): solo se carga con alguna categoría aceptada, y cada
 * etiqueta comprueba la suya. No lleva el `<noscript>` de Google: sin
 * JavaScript no se puede dar permiso.
 *
 * Con `ga4MeasurementId`, GA4 va por el contenedor: se le pasa el ID del
 * negocio y la dirección limpia, y la web no lo carga por su cuenta.
 */
export function gtmInitScript(
  containerId: string,
  consent: ConsentCategories,
  ids: { ga4MeasurementId: string | null; googleAdsId: string | null },
): string {
  return `window.dataLayer = window.dataLayer || [];
(function () {
  var consent = function () { window.dataLayer.push(arguments); };
  consent('consent', 'default', ${JSON.stringify(consentModeState(NO_CONSENT))});
  consent('consent', 'update', ${JSON.stringify(consentModeState(consent))});
  consent('set', 'ads_data_redaction', ${!consent.ads});
  ${CLEAN_FN}
  window.dataLayer.push({ 'gtm.start': new Date().getTime(), event: 'gtm.js', google_ads_id: ${JSON.stringify(
    ids.googleAdsId ?? undefined,
  )} });
  var id = ${JSON.stringify(ids.ga4MeasurementId)};
  if (id) {
    var loc = clean(location.href);
    var ref = clean(document.referrer);
    window.dataLayer.push({
      event: ${JSON.stringify(GTM_GA4_READY_EVENT)},
      ga4_measurement_id: id,
      page_location: loc !== location.href ? loc : undefined,
      page_referrer: ref !== document.referrer ? ref : undefined
    });
  }
  var s = document.createElement('script');
  s.async = true;
  s.src = 'https://www.googletagmanager.com/gtm.js?id=' + ${JSON.stringify(
    encodeURIComponent(containerId),
  )};
  document.head.appendChild(s);
})();`;
}
