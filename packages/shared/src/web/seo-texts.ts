import { fillAreaContent } from './area-pages';
import { fillSeoVariables, seoVariablesFor, type SeoTextVariables } from './seo-variables';

import type { WebSeo } from './index';
import type { PublicFacilityLandingDto, PublicLandingDto } from '../landing/types';

/**
 * Textos del negocio con sus variables de dato real puestas (SEO web F6), en
 * la respuesta de la web pública: así cada página, plantilla y dato
 * estructurado los recibe ya con el precio y el horario de hoy.
 */

const filled = (text: string | null | undefined, vars: SeoTextVariables): string | null => {
  const out = fillSeoVariables(text ?? null, vars);
  return out && out.trim() ? out : null;
};

function fillWebSeo(seo: WebSeo, vars: SeoTextVariables): WebSeo {
  const out: WebSeo = {};
  for (const [k, v] of Object.entries(seo)) {
    const value = filled(v, vars);
    if (value) out[k as keyof WebSeo] = value;
  }
  return out;
}

/**
 * Portada: títulos y descripciones para Google, titular y «quiénes somos» con
 * los datos de todos los locales (`{local}` y `{horario}`, solo con un local;
 * `{ciudad}`, si todos están en la misma), y la ficha de cada local con los
 * suyos. Las páginas de zona se rellenan al servirlas (dependen de la página).
 */
export function fillLandingTexts(data: PublicLandingDto): PublicLandingDto {
  const vars = seoVariablesFor(data.facilities);
  return {
    ...data,
    webHeadline: filled(data.webHeadline, vars),
    webAbout: filled(data.webAbout, vars),
    webSeo: data.webSeo ? fillWebSeo(data.webSeo, vars) : null,
    facilities: data.facilities.map((f) => {
      if (!f.seoTitle && !f.seoDescription) return f;
      const own = seoVariablesFor([f]);
      return {
        ...f,
        seoTitle: filled(f.seoTitle, own),
        seoDescription: filled(f.seoDescription, own),
      };
    }),
  };
}

/** Ficha de un local: su título y descripción y el texto de su ciudad. */
export function fillFacilityTexts(data: PublicFacilityLandingDto): PublicFacilityLandingDto {
  const f = data.facility;
  const vars = seoVariablesFor([f], { city: data.areaPage?.name ?? f.city });
  return {
    ...data,
    facility: {
      ...f,
      seoTitle: filled(f.seoTitle, vars),
      seoDescription: filled(f.seoDescription, vars),
    },
    areaPage: data.areaPage
      ? {
          ...data.areaPage,
          content: data.areaPage.content ? fillAreaContent(data.areaPage.content, vars) : null,
        }
      : null,
  };
}
