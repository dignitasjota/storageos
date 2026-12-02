import { isFramedTemplate } from './framed-template-names';
import { FramedTemplate } from './framed-templates';
import { HtmlLang } from './html-lang';
import { getLanding } from './landing-shared';
import { TenantWebChrome } from './tenant-web-chrome';

import type { PublicWebLocale } from './i18n/messages';
import type { ComponentProps, ReactNode } from 'react';

type Brand = ComponentProps<typeof TenantWebChrome>['data'];

/**
 * Plantilla con la que `TenantSiteChrome` pintará el marco de la página (la de
 * la portada; null si no se puede cargar). La usa cada página para mandar al
 * navegador solo los textos de esa plantilla (`publicWebClientMessages`).
 */
export async function siteChromeTemplate(slug: string): Promise<string | null> {
  const landing = await getLanding(slug).catch(() => null);
  return landing?.webTemplate ?? null;
}

/**
 * La misma cabecera y el mismo pie que la portada del tenant, para las páginas
 * de su web que no son la portada (reserva, firma y blog). Las plantillas con marco
 * propio (Onepage, Escaparate, Corporativa, OnePageMovil, Trstrom y Cabe) lo
 * pintan alrededor del contenido; el resto usa `TenantWebChrome` con la
 * plantilla y el color de la cabecera de la portada. Si la portada no se puede
 * cargar, el marco genérico con los datos de marca que traiga la página.
 */
export async function TenantSiteChrome({
  slug,
  fallback,
  locale,
  googleAnalyticsId,
  languageHrefBuilder,
  hideReserve = true,
  children,
}: {
  slug: string;
  fallback: Brand;
  locale: PublicWebLocale;
  googleAnalyticsId?: string | null;
  languageHrefBuilder?: (locale: PublicWebLocale) => string;
  /** Sin «Reservar» en el marco genérico (en la propia reserva y en la firma). */
  hideReserve?: boolean;
  children: ReactNode;
}) {
  const full = await getLanding(slug).catch(() => null);
  // El texto de las páginas de zona no viaja al navegador (el marco es un
  // componente del navegador y recibe la portada entera).
  const landing = full ? { ...full, areaPages: [] } : null;
  if (landing) {
    // El selector de idioma de la cabecera lleva a esta misma página en el
    // otro idioma, no a la portada.
    const otherLocale: PublicWebLocale = locale === 'es' ? 'en' : 'es';
    const otherLocaleHref = languageHrefBuilder?.(otherLocale);
    const props = {
      data: landing,
      locale,
      children,
      ...(otherLocaleHref ? { otherLocaleHref } : {}),
    };
    if (isFramedTemplate(landing.webTemplate)) {
      // Las plantillas con marco propio no ponen el idioma del documento (el
      // marco genérico sí, en `TenantWebChrome`): en inglés, `lang="en-GB"`.
      return (
        <>
          <HtmlLang locale={locale} />
          <FramedTemplate template={landing.webTemplate} {...props} />
        </>
      );
    }
  }
  return (
    <TenantWebChrome
      hideReserve={hideReserve}
      locale={locale}
      data={landing ?? fallback}
      hasBlog={landing?.hasBlog}
      googleAnalyticsId={landing?.googleAnalyticsId ?? googleAnalyticsId}
      {...(languageHrefBuilder ? { languageHrefBuilder } : {})}
    >
      {children}
    </TenantWebChrome>
  );
}
