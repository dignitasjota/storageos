'use client';

import dynamic from 'next/dynamic';

import type { FramedTemplateName } from './framed-template-names';
import type { PublicWebLocale } from './i18n/messages';
import type { PublicLandingDto } from '@storageos/shared';
import type { ComponentType, ReactNode } from 'react';

interface FramedTemplateProps {
  data: PublicLandingDto;
  locale: PublicWebLocale;
  children?: ReactNode;
  otherLocaleHref?: string;
}

/**
 * Plantillas con marco propio, cada una en su propio fichero (SEO web M5).
 * Importadas tal cual desde el servidor, el navegador se descargaba el código
 * de las seis en cada página de la web aunque solo se pinte una. Cargadas con
 * `next/dynamic` desde aquí (un componente cliente), solo llega el fichero de
 * la plantilla del negocio. Se siguen pintando en el servidor: el HTML no cambia.
 */
const TEMPLATES: Record<FramedTemplateName, ComponentType<FramedTemplateProps>> = {
  cabe: dynamic(() => import('./cabe-template').then((m) => m.CabeTemplate)),
  trstrom: dynamic(() => import('./trstrom-template').then((m) => m.TrstromTemplate)),
  onepagemovil: dynamic(() =>
    import('./onepagemovil-template').then((m) => m.OnePageMovilTemplate),
  ),
  onepage: dynamic(() => import('./onepage-template').then((m) => m.OnePageTemplate)),
  escaparate: dynamic(() => import('./escaparate-template').then((m) => m.EscaparateTemplate)),
  corporate: dynamic(() => import('./corporate-template').then((m) => m.CorporateTemplate)),
};

/** La plantilla con marco propio `template` (ver `isFramedTemplate`). */
export function FramedTemplate({
  template,
  ...props
}: FramedTemplateProps & { template: FramedTemplateName }) {
  const Template = TEMPLATES[template];
  return <Template {...props} />;
}
