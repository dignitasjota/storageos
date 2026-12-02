import { dayHoursText, isAllDay } from '../facilities/opening-hours';
import { WEEKDAYS, type OpeningHours, type Weekday } from '../facilities/schemas';

/**
 * Variables de dato real en los textos SEO del negocio (títulos, descripciones,
 * H1) y en los textos de las páginas de zona (SEO web F5/F6). El negocio escribe
 * «Trasteros en {ciudad} desde {precio_desde}» y la web pone el precio de hoy:
 * así un precio escrito a mano no se queda viejo.
 *
 * Si el dato no existe (todo agotado, local sin horario…), la variable se quita
 * con lo que la acompaña («desde {precio_desde}/mes» entero) y, si no se puede
 * quitar limpia, se quita la frase o el trozo que la contiene. Nunca quedan
 * llaves en la web.
 */
export const SEO_TEXT_VARIABLES = [
  {
    key: 'precio_desde',
    label: 'Precio más bajo con IVA de los tamaños disponibles (p. ej. «48,40 €»)',
  },
  { key: 'horario', label: 'Horario resumido del local (p. ej. «lun.–vie. 09:00–20:00»)' },
  { key: 'ciudad', label: 'Ciudad o zona de la página (en la portada, la del local)' },
  { key: 'local', label: 'Nombre del local de la página o del más cercano' },
] as const;

export type SeoTextVariableKey = (typeof SEO_TEXT_VARIABLES)[number]['key'];
export type SeoTextVariables = Partial<Record<SeoTextVariableKey, string | null>>;

const KNOWN = new Set<string>(SEO_TEXT_VARIABLES.map((v) => v.key));
// Sin distinguir mayúsculas ni espacios dentro de las llaves: `{Ciudad}` y
// `{ ciudad }` son `{ciudad}`.
const VAR_RE = /\{\s*([A-Za-z_]+)\s*\}/g;
const keyOf = (raw: string | undefined): string => (raw ?? '').toLowerCase();

/** El texto lleva alguna variable conocida (`{precio_desde}`…). */
export function hasSeoVariables(text: string | null | undefined): boolean {
  if (!text) return false;
  for (const m of text.matchAll(VAR_RE)) if (KNOWN.has(keyOf(m[1]))) return true;
  return false;
}

/**
 * Lo que parece una variable pero no lo es (`{precio}`, `{promo}`…): se queda
 * tal cual en la web, así que el panel avisa al escribirlo.
 */
export function unknownSeoVariables(text: string | null | undefined): string[] {
  if (!text) return [];
  const out = new Set<string>();
  for (const m of text.matchAll(VAR_RE)) if (!KNOWN.has(keyOf(m[1]))) out.add(m[0]);
  return [...out];
}

/** «48,40 €» (con céntimos siempre y punto de millar). */
export function formatEuroEs(n: number): string {
  const [int, dec] = (Math.round(n * 100) / 100).toFixed(2).split('.');
  return `${(int ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${dec} €`;
}

const DAY_SHORT: Record<Weekday, string> = {
  mon: 'lun.',
  tue: 'mar.',
  wed: 'mié.',
  thu: 'jue.',
  fri: 'vie.',
  sat: 'sáb.',
  sun: 'dom.',
};

/**
 * Horario de la semana en una línea corta, sin los días cerrados:
 * «lun.–vie. 09:00–20:00; sáb. 10:00–14:00». «24 horas, todos los días» con
 * acceso 24 h. Null sin horario.
 */
export function openingHoursLineEs(
  hours: OpeningHours | null | undefined,
  features: readonly string[] = [],
): string | null {
  if (features.includes('24h')) return '24 horas, todos los días';
  if (!hours || !WEEKDAYS.some((d) => !!hours[d])) return null;
  if (WEEKDAYS.every((d) => isAllDay(hours[d]))) return '24 horas, todos los días';
  const labels = { closed: '', allDay: '24 horas', and: 'y' };
  const groups: { from: Weekday; to: Weekday; text: string }[] = [];
  for (const d of WEEKDAYS) {
    const text = hours[d] ? dayHoursText(hours[d], labels) : '';
    const last = groups[groups.length - 1];
    if (last && last.text === text) last.to = d;
    else groups.push({ from: d, to: d, text });
  }
  const open = groups.filter((g) => g.text);
  if (open.length === 0) return null;
  if (open.length === 1 && open[0]?.from === 'mon' && open[0].to === 'sun') {
    return `todos los días ${open[0].text}`;
  }
  return open
    .map(
      (g) =>
        `${g.from === g.to ? DAY_SHORT[g.from] : `${DAY_SHORT[g.from]}–${DAY_SHORT[g.to]}`} ${g.text}`,
    )
    .join('; ');
}

interface VariableFacility {
  name: string;
  city: string | null;
  openingHours?: OpeningHours | null;
  features?: readonly string[];
  /** Local en «próxima apertura»: aún no tiene horario que anunciar. */
  preOpening?: boolean;
  unitTypes: { available: number; priceMonthly: number; taxRate?: number }[];
}

/** Precio con IVA de un tamaño (21 % si la API no manda el tipo). */
function gross(t: { priceMonthly: number; taxRate?: number }): number {
  return t.priceMonthly * (1 + (t.taxRate ?? 21) / 100);
}

/**
 * Datos reales de una página: precio más bajo con IVA entre los tamaños
 * disponibles de sus locales, horario del local (el primero de la lista: el de
 * la página o el más cercano), ciudad o zona y nombre del local. Un dato que no
 * se sabe va a null y su variable se quita.
 */
export function seoVariablesFor(
  facilities: readonly VariableFacility[],
  opts: { city?: string | null; local?: VariableFacility | null } = {},
): SeoTextVariables {
  // Un tamaño a 0 € no es un precio de verdad (mal configurado): no cuenta.
  const prices = facilities.flatMap((f) =>
    f.unitTypes.filter((u) => u.available > 0 && u.priceMonthly > 0).map((u) => gross(u)),
  );
  const local = opts.local ?? (facilities.length === 1 ? facilities[0] : null) ?? null;
  const cities = [...new Set(facilities.map((f) => f.city?.trim()).filter(Boolean))];
  const city = opts.city?.trim() || (cities.length === 1 ? cities[0] : null) || null;
  return {
    precio_desde: prices.length > 0 ? formatEuroEs(Math.min(...prices)) : null,
    horario:
      local && !local.preOpening
        ? openingHoursLineEs(local.openingHours, local.features ?? [])
        : null,
    ciudad: city,
    local: local?.name ?? null,
  };
}

// Palabras que acompañan a la variable delante: «desde {precio_desde}», «en {ciudad}».
const CONNECTOR_BEFORE =
  /(^|[\s(])(?:a partir de|por solo|cerca de|junto a|desde|por|en|de|del|con|from|in|near|at)\s+$/i;
// Lo que va detrás de un precio: «/mes», «al mes», «(IVA incl.)».
const SUFFIX_AFTER =
  /^(?:\s*\/\s*(?:mes|month)|\s+(?:al|a|per|por)\s+(?:mes|month))?(?:\s*\(\s*(?:IVA|VAT)\s+incl(?:uido|\.)?\s*\)|\s+(?:con\s+(?:el\s+)?)?(?:IVA|VAT)\s+incl(?:uido|\.)?)?/i;
// Separadores de trozos dentro de una frase (título, H1): «·», «|», «—», « - », «,».
const SEGMENT_SEP = /\s+[·|—–-]\s+|,\s*|;\s*/g;

/**
 * Frases del texto: acaban en «.», «!» o «?» seguidos de mayúscula o del final,
 * o en un salto de línea. Así «(IVA incl.)» o «lun.–vie.» no cortan la frase.
 */
function splitSentences(text: string): { index: number; length: number }[] {
  const out: { index: number; length: number }[] = [];
  const end = /[.!?]+(?=\s+[\p{Lu}¿¡«"]|\s*$)\s*|\n+/gu;
  let start = 0;
  for (const m of text.matchAll(end)) {
    const stop = m.index + m[0].length;
    if (stop > start) out.push({ index: start, length: stop - start });
    start = stop;
  }
  if (start < text.length) out.push({ index: start, length: text.length - start });
  return out.filter((p) => text.slice(p.index, p.index + p.length).trim());
}

/** Quita la variable `[s, e)` y lo que la acompaña, sin dejar frases rotas. */
function removeAt(text: string, s: number, e: number): string {
  const suffix = SUFFIX_AFTER.exec(text.slice(e));
  const end = e + (suffix?.[0].length ?? 0);
  const before = text.slice(0, s);

  const sentences = splitSentences(text);

  // 1. «desde {precio_desde}/mes», «en {ciudad}»: se va con su palabra. Si la
  //    palabra abre una frase de varias («Desde {precio_desde} y reserva…»), se
  //    quita la frase entera (si no, quedaría «y reserva…»).
  const conn = CONNECTOR_BEFORE.exec(before);
  const keep = conn ? before.slice(0, conn.index + (conn[1]?.length ?? 0)) : '';
  const opensSentence = conn != null && /(^|[.!?\n])\s*$/.test(keep);
  if (conn && !(opensSentence && sentences.length > 1)) return keep + text.slice(end);

  // 2. Dentro de un paréntesis: el paréntesis entero.
  const open = before.lastIndexOf('(');
  const close = text.indexOf(')', end);
  if (open >= 0 && close >= 0 && !text.slice(open, s).includes(')')) {
    return text.slice(0, open).replace(/\s+$/, '') + text.slice(close + 1);
  }

  // 3. Varias frases: la frase que la contiene.
  if (sentences.length > 1) {
    const hit = sentences.find((m) => s >= m.index && s < m.index + m.length);
    if (hit) return text.slice(0, hit.index) + text.slice(hit.index + hit.length);
  }

  // 4. Una frase con trozos («Horario: {horario} · Mislata»): el trozo, con su
  //    etiqueta si la lleva («Horario:»).
  const seps = [...text.matchAll(SEGMENT_SEP)];
  if (seps.length > 0) {
    let from = 0;
    let to = text.length;
    let sepBefore: RegExpExecArray | RegExpMatchArray | null = null;
    for (const m of seps) {
      const mEnd = m.index + m[0].length;
      if (mEnd <= s) {
        from = mEnd;
        sepBefore = m;
      } else if (m.index >= end) {
        to = m.index;
        break;
      }
    }
    // Quita también el separador de un lado para no dejar dos seguidos.
    if (sepBefore) return text.slice(0, sepBefore.index) + text.slice(to);
    const sepAfter = seps.find((m) => m.index >= end);
    return text.slice(0, from) + text.slice(sepAfter ? sepAfter.index + sepAfter[0].length : to);
  }

  // 5. Etiqueta suelta («Horario: {horario}»): se va con la etiqueta.
  const label = /(^|\s)[\p{L}\s]{1,30}:\s*$/u.exec(before);
  if (label && label.index === 0) return text.slice(end);

  // 6. Al principio («{ciudad}: trasteros baratos»): la variable y lo que la
  //    separa del resto.
  if (!before.trim()) return text.slice(end).replace(/^\s*[:·|—–,;-]?\s*/, '');

  // 7. Al final de un título sin punto («Trasteros {local}»): solo la variable.
  if (!text.slice(end).trim()) return before;

  // 8. En medio de una frase («Un trastero cuesta {precio_desde} al mes.»): la
  //    frase entera; quitar solo la variable la dejaría rota.
  return '';
}

/** Espacios y puntuación que quedan al quitar trozos. */
function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\(\s*\)/g, '')
        .replace(/\s+([,.;:!?)])/g, '$1')
        .replace(/([(¿¡])\s+/g, '$1')
        .replace(/([,;:])\s*(?=[,;:.])/g, '')
        .replace(/(\s[·|—–-])(\s[·|—–-])+/g, '$1')
        .replace(/^[\s·|—–,;:-]+/, '')
        .replace(/[\s·|—–,;:-]+$/, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim(),
    )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Pone los datos reales en las variables del texto. Una variable sin dato se
 * quita limpia (ver arriba). Lo que no es una variable conocida se deja tal
 * cual (puede ser texto del negocio). Devuelve el mismo texto si no lleva
 * variables.
 */
export function fillSeoVariables(text: string, vars: SeoTextVariables): string;
export function fillSeoVariables(
  text: string | null | undefined,
  vars: SeoTextVariables,
): string | null;
export function fillSeoVariables(
  text: string | null | undefined,
  vars: SeoTextVariables,
): string | null {
  if (text == null) return null;
  if (!hasSeoVariables(text)) return text;
  const value = (key: string): string | null => {
    const v = vars[key as SeoTextVariableKey];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  };
  let out = text;
  // Primero se quitan las que no tienen dato (de una en una: cada quitada cambia
  // los trozos), después se ponen las demás.
  for (let guard = 0; guard < 50; guard++) {
    const missing = [...out.matchAll(VAR_RE)].find(
      (m) => KNOWN.has(keyOf(m[1])) && !value(keyOf(m[1])),
    );
    if (!missing) break;
    out = removeAt(out, missing.index, missing.index + missing[0].length);
  }
  out = tidy(
    out.replace(VAR_RE, (all, raw: string) =>
      KNOWN.has(keyOf(raw)) ? (value(keyOf(raw)) ?? '') : all,
    ),
  );
  // Si al quitar el principio la frase empieza en minúscula, se pone mayúscula
  // (también si el texto empezaba por una variable).
  return /^(\p{Lu}|\{)/u.test(text.trim()) ? out.charAt(0).toUpperCase() + out.slice(1) : out;
}

/**
 * Texto propio con sus variables, o el generado si el propio está vacío o queda
 * vacío al quitar las variables sin dato (p. ej. el H1 de una página).
 */
export function ownOrGenerated(
  own: string | null | undefined,
  generated: string,
  vars: SeoTextVariables,
): string {
  const filled = fillSeoVariables(own?.trim() || null, vars);
  return filled && filled.trim() ? filled : generated;
}
