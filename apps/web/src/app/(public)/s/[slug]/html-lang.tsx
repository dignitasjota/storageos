import { HtmlLangSync } from './html-lang-sync';
import { intlLocaleFor, type PublicWebLocale } from './i18n/messages';

/**
 * Idioma del documento en la web del negocio (SEO web D6). El layout raíz ya
 * pone `<html lang>` en inglés en `/l/en/…` desde el servidor; este script lo
 * mantiene si se llega navegando sin recargar (`HtmlLangSync` al cambiar de
 * página). Además, `next.config.mjs` manda `Content-Language: en-GB` en `/l/en`.
 */
export function HtmlLang({ locale }: { locale: PublicWebLocale }) {
  const lang = intlLocaleFor(locale);
  return (
    <>
      {locale === 'en' ? (
        <script dangerouslySetInnerHTML={{ __html: `document.documentElement.lang='${lang}'` }} />
      ) : null}
      <HtmlLangSync lang={lang} />
    </>
  );
}
