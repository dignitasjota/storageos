/**
 * Plantillas con marco propio (cabecera y pie suyos). Va aparte de
 * `framed-templates.tsx` (componente cliente) para poder usarlo en el servidor.
 */
export const FRAMED_TEMPLATES = [
  'cabe',
  'trstrom',
  'onepagemovil',
  'onepage',
  'escaparate',
  'corporate',
] as const;

export type FramedTemplateName = (typeof FRAMED_TEMPLATES)[number];

export function isFramedTemplate(
  template: string | null | undefined,
): template is FramedTemplateName {
  return (FRAMED_TEMPLATES as readonly string[]).includes(template ?? '');
}
