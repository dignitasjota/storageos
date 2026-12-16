import {
  type ConsentCategories,
  consentModeState,
  EMAIL_QUERY_SOURCE,
  NO_CONSENT,
  PERSONAL_QUERY_SOURCE,
  SECRET_PATH_SOURCE,
  SECRET_QUERY_SOURCE,
} from '@storageos/shared';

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
): string {
  // Consent Mode v2: todo denegado y, acto seguido, lo que eligió el visitante.
  // Tiene que ir antes de `config`. En modo básico esto solo se carga con permiso.
  const consentCommands = consent
    ? `gtag('consent', 'default', ${JSON.stringify(consentModeState(NO_CONSENT))});
gtag('consent', 'update', ${JSON.stringify(consentModeState(consent))});
gtag('set', 'ads_data_redaction', ${!consent.ads});
`
    : '';
  return `window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
${consentCommands}gtag('js', new Date());
(function () {
  var clean = function (u) {
    return String(u || '')
      .replace(new RegExp(${JSON.stringify(SECRET_PATH_SOURCE)}, 'g'), '/$1/enlace')
      .replace(new RegExp(${JSON.stringify(SECRET_QUERY_SOURCE)}, 'gi'), '$1enlace')
      .replace(new RegExp(${JSON.stringify(PERSONAL_QUERY_SOURCE)}, 'gi'), '$1x')
      .replace(new RegExp(${JSON.stringify(EMAIL_QUERY_SOURCE)}, 'gi'), '$1x');
  };
  var cfg = ${JSON.stringify(extra)};
  var loc = clean(location.href);
  if (loc !== location.href) cfg.page_location = loc;
  var ref = clean(document.referrer);
  if (ref !== document.referrer) cfg.page_referrer = ref;
  gtag('config', ${JSON.stringify(measurementId)}, cfg);
})();`;
}
