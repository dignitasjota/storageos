import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ADMIN_CRON_INFO } from '@storageos/shared';

const SRC = join(__dirname, '..', '..', '..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

/** El texto de cada `@Cron(...)`, con sus paréntesis equilibrados. */
function cronDecorators(code: string): string[] {
  const found: string[] = [];
  for (const match of code.matchAll(/^\s*@Cron\(/gm)) {
    let depth = 1;
    let i = match.index + match[0].length;
    for (; i < code.length && depth > 0; i++) {
      if (code[i] === '(') depth += 1;
      if (code[i] === ')') depth -= 1;
    }
    found.push(code.slice(match.index, i));
  }
  return found;
}

describe('Tareas programadas en español', () => {
  const decorators = sources(SRC).flatMap((file) => cronDecorators(readFileSync(file, 'utf8')));
  const names = decorators.map((d) => d.match(/name:\s*'([^']+)'/)?.[1]);

  it('toda tarea tiene un nombre escrito en su @Cron', () => {
    expect(decorators.length).toBeGreaterThan(100);
    expect(decorators.filter((_, i) => !names[i])).toEqual([]);
  });

  it('toda tarea tiene nombre y descripción en el catálogo (ADMIN_CRON_INFO)', () => {
    expect(names.filter((n) => n && !ADMIN_CRON_INFO[n])).toEqual([]);
  });

  it('el catálogo no guarda tareas que ya no existen', () => {
    expect(Object.keys(ADMIN_CRON_INFO).filter((n) => !names.includes(n))).toEqual([]);
  });
});
