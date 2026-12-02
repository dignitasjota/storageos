/**
 * Formato del editor de Markdown del blog: envolver la selección (negrita,
 * cursiva) o poner un prefijo a cada línea (subtítulos, listas, cita). Puro:
 * recibe el texto y la selección y devuelve el cambio que hay que aplicar.
 */

/** Cambio a aplicar: sustituir `[start, end)` por `text` y dejar seleccionado `[selStart, selEnd)`. */
export interface EditorEdit {
  start: number;
  end: number;
  text: string;
  selStart: number;
  selEnd: number;
}

export type InlineFormat = 'bold' | 'italic';
export type LineFormat = 'h2' | 'h3' | 'ul' | 'ol' | 'quote';

const INLINE: Record<InlineFormat, { marker: string; sample: string }> = {
  bold: { marker: '**', sample: 'texto en negrita' },
  italic: { marker: '*', sample: 'texto en cursiva' },
};

const LINE: Record<LineFormat, { sample: string }> = {
  h2: { sample: 'Subtítulo' },
  h3: { sample: 'Apartado' },
  ul: { sample: 'Elemento de la lista' },
  ol: { sample: 'Primer paso' },
  quote: { sample: 'Cita' },
};

/**
 * Negrita o cursiva. Con texto seleccionado lo envuelve (o lo desenvuelve si
 * ya lo estaba); sin selección inserta una muestra seleccionada para escribir
 * encima.
 */
export function inlineEdit(
  value: string,
  start: number,
  end: number,
  format: InlineFormat,
): EditorEdit {
  const { marker, sample } = INLINE[format];
  const m = marker.length;
  const selected = value.slice(start, end);
  // Ya envuelto por fuera: `**|texto|**` → se quitan las marcas.
  if (
    selected &&
    value.slice(start - m, start) === marker &&
    value.slice(end, end + m) === marker &&
    // `*` dentro de `**`: no es cursiva, es la negrita.
    !(format === 'italic' && value.slice(start - 2, start) === '**')
  ) {
    return {
      start: start - m,
      end: end + m,
      text: selected,
      selStart: start - m,
      selEnd: end - m,
    };
  }
  // Los espacios de los bordes se quedan fuera (`** hola**` no es negrita).
  const lead = selected.match(/^\s*/)![0];
  const trail = selected.slice(lead.length).match(/\s*$/)![0];
  const core = selected.slice(lead.length, selected.length - trail.length) || sample;
  const text = `${lead}${marker}${core}${marker}${trail}`;
  const selStart = start + lead.length + m;
  return { start, end, text, selStart, selEnd: selStart + core.length };
}

const LINE_PREFIX_RE = /^(#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s?)/;

/**
 * Subtítulo, lista o cita: el prefijo va al principio de cada línea de la
 * selección (sustituyendo el que tuviera). Si todas las líneas ya lo llevan,
 * se quita. Sin selección, en una línea vacía inserta una muestra.
 */
export function lineEdit(
  value: string,
  start: number,
  end: number,
  format: LineFormat,
): EditorEdit {
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  // Una selección que acaba justo al principio de una línea no la incluye.
  const effectiveEnd = end > start && value[end - 1] === '\n' ? end - 1 : end;
  const nl = value.indexOf('\n', effectiveEnd);
  const lineEnd = nl === -1 ? value.length : nl;
  const lines = value.slice(lineStart, lineEnd).split('\n');
  const prefixFor = (i: number) =>
    format === 'h2'
      ? '## '
      : format === 'h3'
        ? '### '
        : format === 'ul'
          ? '- '
          : format === 'ol'
            ? `${i + 1}. `
            : '> ';
  const has = (line: string, i: number) =>
    format === 'ol' ? /^\d+\.\s/.test(line) : line.startsWith(prefixFor(i));
  const nonEmpty = lines.filter((l) => l.trim());
  const removing = nonEmpty.length > 0 && lines.every((l, i) => !l.trim() || has(l, i));
  const isEmpty = !lines.some((l) => l.trim());
  if (isEmpty) {
    const prefix = prefixFor(0);
    const sample = LINE[format].sample;
    const text = `${prefix}${sample}`;
    return {
      start: lineStart,
      end: lineEnd,
      text,
      selStart: lineStart + prefix.length,
      selEnd: lineStart + text.length,
    };
  }
  let n = 0;
  const out = lines.map((line) => {
    if (!line.trim()) return line;
    const bare = line.replace(LINE_PREFIX_RE, '');
    if (removing) return bare;
    return `${prefixFor(n++)}${bare}`;
  });
  const text = out.join('\n');
  return {
    start: lineStart,
    end: lineEnd,
    text,
    selStart: lineStart,
    selEnd: lineStart + text.length,
  };
}
