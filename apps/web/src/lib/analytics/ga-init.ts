import {
  EMAIL_QUERY_SOURCE,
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
export function gaInitScript(measurementId: string, extra: Record<string, unknown> = {}): string {
  return `window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('js', new Date());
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
