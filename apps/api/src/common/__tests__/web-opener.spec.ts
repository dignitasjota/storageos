import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Una pestaña abierta en blanco para ponerle luego una dirección (así Safari no
 * la bloquea) conserva `window.opener`: hay que anularlo antes de navegar.
 */
const WEB_SRC = join(__dirname, '../../../../web/src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe('pestañas abiertas desde la web', () => {
  it("toda `window.open('', '_blank')` anula `opener`", () => {
    const offenders: string[] = [];
    let found = 0;
    for (const file of sources(WEB_SRC)) {
      const code = readFileSync(file, 'utf8');
      for (const match of code.matchAll(/(\w+) = window\.open\(\s*'',\s*'_blank'\s*\)/g)) {
        found += 1;
        const name = match[1]!;
        const after = code.slice(match.index, match.index + 600);
        if (!new RegExp(`\\b${name}\\.opener = null`).test(after)) {
          offenders.push(`${relative(WEB_SRC, file)} (${name})`);
        }
      }
    }
    expect(found).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
