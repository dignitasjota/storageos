/**
 * Comparación de dos textos legales para el panel: por líneas (en Markdown cada
 * línea es un párrafo) y, dentro de un párrafo cambiado, palabra a palabra.
 */
export interface LegalDiffPart {
  text: string;
  changed: boolean;
}

export interface LegalDiffLine {
  type: 'same' | 'add' | 'del' | 'edit';
  text: string;
  /** Solo en `edit`: el párrafo anterior y el nuevo, con lo cambiado marcado. */
  before?: LegalDiffPart[];
  after?: LegalDiffPart[];
}

/** Marca qué elementos de cada lista forman parte de la secuencia común más larga. */
function commonItems(x: string[], y: string[]): { x: boolean[]; y: boolean[] } {
  const n = x.length;
  const m = y.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = x[i] === y[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const inX = new Array<boolean>(n).fill(false);
  const inY = new Array<boolean>(m).fill(false);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      inX[i++] = true;
      inY[j++] = true;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return { x: inX, y: inY };
}

const words = (line: string): string[] => line.split(/(\s+)/).filter((w) => w !== '');

function parts(list: string[], common: boolean[]): LegalDiffPart[] {
  const out: LegalDiffPart[] = [];
  list.forEach((text, i) => {
    const changed = !common[i] && text.trim() !== '';
    const last = out[out.length - 1];
    if (last && last.changed === changed) last.text += text;
    else out.push({ text, changed });
  });
  return out;
}

export function legalDiff(before: string, after: string): LegalDiffLine[] {
  const x = before.split('\n').filter((l) => l.trim() !== '');
  const y = after.split('\n').filter((l) => l.trim() !== '');
  const common = commonItems(x, y);
  const out: LegalDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && common.x[i] && common.y[j]) {
      out.push({ type: 'same', text: x[i]! });
      i++;
      j++;
      continue;
    }
    const dels: string[] = [];
    const adds: string[] = [];
    while (i < x.length && !common.x[i]) dels.push(x[i++]!);
    while (j < y.length && !common.y[j]) adds.push(y[j++]!);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
      const a = dels[k];
      const b = adds[k];
      if (a !== undefined && b !== undefined) {
        const wa = words(a);
        const wb = words(b);
        const w = commonItems(wa, wb);
        out.push({ type: 'edit', text: b, before: parts(wa, w.x), after: parts(wb, w.y) });
      } else if (a !== undefined) out.push({ type: 'del', text: a });
      else out.push({ type: 'add', text: b! });
    }
  }
  return out;
}

/** Párrafos distintos (uno cambiado cuenta una vez). */
export function legalDiffCount(lines: LegalDiffLine[]): number {
  return lines.filter((l) => l.type !== 'same').length;
}
