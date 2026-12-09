import { redactSecretPaths } from './secret-paths';

/**
 * Eventos de Google Analytics 4 de la web de TrasterOS (trasteros.pro). Solo
 * se mandan si el visitante aceptó la analítica y hay un ID de GA4
 * configurado, y nunca llevan datos personales: ni email, ni nombre, ni
 * empresa, ni teléfono, ni enlaces secretos. La contratación del plan no se
 * mide aquí (va con el sistema propio de la plataforma).
 */
export type PlatformEvent =
  /** Formulario de contacto, de demo o informe de la calculadora enviado. */
  | {
      name: 'generate_lead';
      form: 'contact' | 'demo' | 'calculator' | 'blog' | 'success_story';
      place?: string;
    }
  /** Clic en una llamada a la acción de una entrada del blog de trasteros.pro. */
  | { name: 'blog_cta_click'; postSlug: string; ctaType: string; destination: string }
  /** Clic en «Pide una demo», «Prueba gratis» o «Visitar su web» de un caso de éxito. */
  | { name: 'success_story_click'; storySlug: string; ctaType: 'demo' | 'trial' | 'website' }
  /** Cuenta creada (falta verificar el correo). */
  | { name: 'sign_up'; method: 'email'; plan?: string }
  /** Correo de la cuenta verificado. */
  | { name: 'email_verified' };

export type PlatformEventName = PlatformEvent['name'];

/** Valores que se admiten en un parámetro: identificadores cortos, nunca texto libre. */
const SAFE_VALUE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function safeValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim().toLowerCase();
  return SAFE_VALUE.test(v) ? v : undefined;
}

/**
 * ¿Se puede mandar el evento? Solo con «Aceptar todas» y con GA4 cargado
 * (sin ID configurado no hay `gtag`).
 */
export function shouldSendPlatformEvent(args: {
  consent: string | null;
  hasGtag: boolean;
}): boolean {
  return args.consent === 'all' && args.hasGtag;
}

/**
 * Parámetros del evento para `gtag('event', name, params)`. Solo pasan las
 * claves conocidas de cada evento y con valores de identificador (un email o
 * un nombre se descartan). La página y la de origen van sin enlaces secretos
 * (`/verify-email/<token>` → `/verify-email/enlace`).
 */
export function platformEventParams(
  event: PlatformEvent,
  page: { href?: string; referrer?: string } = {},
): Record<string, string> {
  const params: Record<string, string> = {};
  const put = (key: string, value: string | undefined) => {
    const v = safeValue(value);
    if (v) params[key] = v;
  };
  switch (event.name) {
    case 'generate_lead':
      put('form', event.form);
      put('place', event.place);
      break;
    case 'sign_up':
      put('method', event.method);
      put('plan', event.plan);
      break;
    case 'email_verified':
      break;
    case 'success_story_click':
      put('story_slug', event.storySlug);
      put('cta_type', event.ctaType);
      break;
    case 'blog_cta_click':
      put('post_slug', event.postSlug);
      put('cta_type', event.ctaType);
      put('destination', event.destination);
      break;
  }
  if (page.href) params.page_location = cleanPageUrl(page.href);
  if (page.referrer) params.page_referrer = cleanPageUrl(page.referrer);
  return params;
}

/**
 * Parámetros de la dirección con datos personales: el enlace de una propuesta
 * comercial lleva `/register?email=…&company=…&name=…` y el del asistente del
 * panel `?label=<nombre del inquilino>`. Se cambian por `x`.
 */
export const PERSONAL_QUERY_SOURCE =
  '([?&](?:email|name|nombre|phone|telefono|company|empresa|label)=)[^&#]*';
/** Cualquier valor con forma de email (`@` o `%40`), se llame como se llame el parámetro. */
export const EMAIL_QUERY_SOURCE = '([?&][^=&#]+=)[^&#]*(?:@|%40)[^&#]*';

/** La dirección sin enlaces secretos ni datos personales. */
export function cleanPageUrl(url: string): string {
  return redactSecretPaths(url)
    .replace(new RegExp(PERSONAL_QUERY_SOURCE, 'gi'), '$1x')
    .replace(new RegExp(EMAIL_QUERY_SOURCE, 'gi'), '$1x');
}
