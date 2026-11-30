import { HtmlLangSync } from './html-lang-sync';
import { intlLocaleFor, type PublicWebLocale } from './i18n/messages';

/**
 * Idioma del documento en la web del negocio (SEO web D6). El `<html lang>` lo
 * pone el layout raíz en español sin leer la petición (si la leyera, todas las
 * páginas estáticas de la plataforma pasarían a dinámicas): en las páginas en
 * inglés un script lo corrige al empezar a pintar (antes de que Google lea la
 * página renderizada) y `HtmlLangSync` lo mantiene al navegar sin recargar.
 * Además, `next.config.mjs` manda `Content-Language: en-GB` en `/l/en`.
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
