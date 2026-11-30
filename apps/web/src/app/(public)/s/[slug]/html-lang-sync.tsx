'use client';

import { useEffect } from 'react';

/**
 * Mantiene `<html lang>` al navegar dentro de la web del negocio: el script de
 * `HtmlLang` solo corre al cargar la página, y al pasar de una página inglesa a
 * una española (o al revés) sin recargar, el idioma quedaría el anterior.
 */
export function HtmlLangSync({ lang }: { lang: string }) {
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  return null;
}
