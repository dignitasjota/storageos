/** Trozo de un paso de guía con su formato. */
export type HelpStepPart =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'link'; text: string; href: string };

const STEP_TOKEN_RE = /\*\*([^*]+)\*\*|\[([^\]]+)\]\((\/[^)\s]*)\)/g;

/**
 * Trocea un paso: `**negrita**` y `[texto](/pantalla)` (solo a pantallas del
 * panel). Todo lo demás es texto plano; nunca se interpreta HTML.
 */
export function helpStepParts(step: string): HelpStepPart[] {
  const parts: HelpStepPart[] = [];
  let last = 0;
  for (const m of step.matchAll(STEP_TOKEN_RE)) {
    const index = m.index ?? 0;
    if (index > last) parts.push({ kind: 'text', text: step.slice(last, index) });
    if (m[1] !== undefined) parts.push({ kind: 'bold', text: m[1] });
    else parts.push({ kind: 'link', text: m[2] ?? '', href: m[3] ?? '/' });
    last = index + m[0].length;
  }
  if (last < step.length) parts.push({ kind: 'text', text: step.slice(last) });
  return parts.length > 0 ? parts : [{ kind: 'text', text: step }];
}
