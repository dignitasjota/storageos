import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import {
  emailEquals,
  escapeLike,
  insensitiveContains,
  insensitiveEndsWith,
  insensitiveEquals,
  insensitiveStartsWith,
  literalContains,
  literalStartsWith,
  normalizeEmail,
  sameEmail,
  sameText,
  withSameEmail,
} from '../insensitive-match';

/**
 * Traduce un patrón de `LIKE` (con `\` de escape, como Postgres) a una
 * expresión regular, para comprobar aquí qué casaría en la base de datos.
 */
function likeToRegExp(pattern: string, insensitive: boolean): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      i += 1;
      out += (pattern[i] ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (ch === '%') out += '[\\s\\S]*';
    else if (ch === '_') out += '[\\s\\S]';
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, insensitive ? 'i' : '');
}

describe('insensitive-match', () => {
  describe('escapeLike', () => {
    it('escapa el guion bajo, el porcentaje y la barra invertida', () => {
      expect(escapeLike('maria_lopez@x.com')).toBe('maria\\_lopez@x.com');
      expect(escapeLike('50%')).toBe('50\\%');
      expect(escapeLike('a\\b')).toBe('a\\\\b');
      expect(escapeLike('%_\\')).toBe('\\%\\_\\\\');
    });

    it('no toca el resto del texto (puntos, guiones, mayúsculas, espacios)', () => {
      expect(escapeLike('Ana.García-López @x.com')).toBe('Ana.García-López @x.com');
      expect(escapeLike('')).toBe('');
    });

    it.each([
      ['maria_lopez@x.com', 'maria.lopez@x.com'],
      ['maria_lopez@x.com', 'mariaXlopez@x.com'],
      ['%@x.com', 'cualquiera@x.com'],
      ['m%', 'maria.lopez@x.com'],
      ['a\\_b', 'a_b'],
      ['ab\\', 'ab'],
    ])('el patrón escapado de «%s» ya no casa con «%s»', (typed, other) => {
      // Sin escapar, el texto tecleado casa con la otra dirección…
      const raw = typed.endsWith('\\') ? typed.slice(0, -1) : typed;
      expect(likeToRegExp(raw, true).test(other)).toBe(true);
      // …y escapado solo casa consigo mismo.
      const escaped = likeToRegExp(escapeLike(typed), true);
      expect(escaped.test(other)).toBe(false);
      expect(escaped.test(typed)).toBe(true);
      expect(escaped.test(typed.toUpperCase())).toBe(true);
    });
  });

  describe('insensitiveEquals / emailEquals', () => {
    it('no genera ningún LIKE: Prisma lo traduce a LOWER(col) IN (LOWER($1))', () => {
      expect(insensitiveEquals('maria_lopez@x.com')).toEqual({
        in: ['maria_lopez@x.com'],
        mode: 'insensitive',
      });
      expect(insensitiveEquals('%')).toEqual({ in: ['%'], mode: 'insensitive' });
      expect(insensitiveEquals('a\\b')).toEqual({ in: ['a\\b'], mode: 'insensitive' });
    });

    it('nunca devuelve un filtro con equals, contains ni comodines', () => {
      const filter = insensitiveEquals('m%') as Record<string, unknown>;
      expect(Object.keys(filter).sort()).toEqual(['in', 'mode']);
    });

    it('emailEquals quita los espacios de alrededor y conserva el resto', () => {
      expect(emailEquals('  Maria_Lopez@X.com ')).toEqual({
        in: ['Maria_Lopez@X.com'],
        mode: 'insensitive',
      });
    });
  });

  describe('buscadores', () => {
    it('escapan los comodines: buscar «_» o «%» busca ese carácter', () => {
      expect(insensitiveContains('50%_')).toEqual({ contains: '50\\%\\_', mode: 'insensitive' });
      expect(insensitiveStartsWith('a_b')).toEqual({ startsWith: 'a\\_b', mode: 'insensitive' });
      expect(insensitiveEndsWith('a%')).toEqual({ endsWith: 'a\\%', mode: 'insensitive' });
      expect(literalContains('a_b')).toEqual({ contains: 'a\\_b' });
      expect(literalStartsWith('auth_')).toEqual({ startsWith: 'auth\\_' });
    });

    it('un texto normal pasa tal cual', () => {
      expect(insensitiveContains('García')).toEqual({ contains: 'García', mode: 'insensitive' });
    });
  });

  describe('sameEmail', () => {
    it('misma dirección sin distinguir mayúsculas ni espacios de alrededor', () => {
      expect(sameEmail('Maria.Lopez@Hotmail.com', ' maria.lopez@hotmail.com ')).toBe(true);
    });

    it.each([
      ['maria_lopez@hotmail.com', 'maria.lopez@hotmail.com'],
      ['maria%@hotmail.com', 'maria.lopez@hotmail.com'],
      ['%', 'maria.lopez@hotmail.com'],
      ['maria\\.lopez@hotmail.com', 'maria.lopez@hotmail.com'],
      ['maria.lopez@hotmail.com ', 'maria.lopez@hotmail.co'],
      // Para Postgres «İ» en minúsculas es «i»; para JavaScript, no.
      ['marİa@hotmail.com', 'maria@hotmail.com'],
      ['ma ria@hotmail.com', 'maria@hotmail.com'],
    ])('«%s» no es «%s»', (a, b) => {
      expect(sameEmail(a, b)).toBe(false);
      expect(sameEmail(b, a)).toBe(false);
    });

    it('dos direcciones vacías no son la misma', () => {
      expect(sameEmail(null, null)).toBe(false);
      expect(sameEmail('', '  ')).toBe(false);
      expect(sameEmail(undefined, 'a@b.com')).toBe(false);
    });

    it('normalizeEmail: minúsculas y sin espacios de alrededor', () => {
      expect(normalizeEmail('  Ana@X.COM ')).toBe('ana@x.com');
      expect(normalizeEmail(null)).toBe('');
    });
  });

  describe('withSameEmail', () => {
    it('de lo que devuelva la consulta solo deja las fichas de esa dirección', () => {
      const rows = [
        { id: 'real', email: 'maria.lopez@hotmail.com' },
        { id: 'mayus', email: 'MARIA_LOPEZ@hotmail.com' },
        { id: 'otra', email: 'mariaXlopez@hotmail.com' },
        { id: 'sin', email: null },
      ];
      expect(withSameEmail(rows, 'maria_lopez@hotmail.com').map((r) => r.id)).toEqual(['mayus']);
      expect(withSameEmail(rows, 'maria.lopez@hotmail.com').map((r) => r.id)).toEqual(['real']);
      expect(withSameEmail(rows, '%')).toEqual([]);
      expect(withSameEmail(rows, null)).toEqual([]);
    });
  });

  describe('sameText', () => {
    it('compara sin mayúsculas y sin comodines', () => {
      expect(sameText('04A1B2C3', '04a1b2c3')).toBe(true);
      expect(sameText('04A1B2C3', '%')).toBe(false);
      expect(sameText('04A1B2C3', '04A1B2C_')).toBe(false);
      expect(sameText(null, null)).toBe(false);
    });
  });
});

/**
 * Vigila todo `apps/api/src`: nadie vuelve a escribir a mano un filtro de
 * Prisma que acabe en `ILIKE`/`LIKE` con texto sin escapar.
 */
describe('nadie escribe a mano un filtro que trate el texto como patrón', () => {
  const SRC = join(__dirname, '..', '..');
  const HELPER = join(SRC, 'common', 'insensitive-match.ts');

  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== '__tests__' && name !== 'node_modules') walk(path);
      } else if (name.endsWith('.ts') && path !== HELPER) files.push(path);
    }
  };
  walk(SRC);

  /** El objeto `{ … }` más interior que contiene la posición `at`. */
  function enclosingObject(source: string, at: number): string {
    let depth = 0;
    let start = -1;
    for (let i = at; i >= 0; i -= 1) {
      const ch = source[i];
      if (ch === '}') depth += 1;
      else if (ch === '{') {
        if (depth === 0) {
          start = i;
          break;
        }
        depth -= 1;
      }
    }
    if (start < 0) return source.slice(Math.max(0, at - 200), at + 200);
    depth = 0;
    for (let i = start; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    return source.slice(start);
  }

  const lineOf = (source: string, at: number) => source.slice(0, at).split('\n').length;

  it('recorre el código del API', () => {
    expect(files.length).toBeGreaterThan(300);
  });

  it("ningún `mode: 'insensitive'` a mano con equals, not, contains, startsWith o endsWith", () => {
    // Prisma los traduce a `ILIKE` sin escapar: `_` y `%` son comodines. Solo
    // `in` es seguro (`LOWER(col) IN (LOWER($1))`). Usa `insensitiveEquals`,
    // `emailEquals`, `insensitiveContains`… de `common/insensitive-match`.
    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const m of source.matchAll(/\bmode\s*:\s*['"`]insensitive['"`]|\bQueryMode\b/g)) {
        const object = enclosingObject(source, m.index);
        const safe =
          /\bin\s*:/.test(object) &&
          !/\b(equals|not|contains|startsWith|endsWith)\s*:/.test(object);
        if (!safe) offenders.push(`${relative(SRC, file)}:${lineOf(source, m.index)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('ningún contains, startsWith o endsWith con texto que no sea fijo ni vaya escapado', () => {
    // Sin `mode`, Prisma genera `LIKE` igual de literal. Vale un texto fijo
    // (`'Fianza'`), una constante en MAYÚSCULAS o un valor que no viene de
    // fuera y está, con su fichero, en la lista de abajo; lo demás,
    // `literalContains` o `literalStartsWith`.
    const INTERNAL: Record<string, string[]> = {
      // Prefijos que construye el propio código (número de contrato, de
      // justificante de fianza, motivo de suspensión, origen de un envío…).
      'modules/contracts/contracts.service.ts': ['prefix'],
      'modules/billing/invoices.service.ts': ['base'],
      'modules/access/access-credentials.service.ts': ['reasonPrefix'],
      'modules/communications/communications.service.ts': ['p'],
      'modules/marketing/ad-platforms/ad-spend-sync.service.ts': ['prefix'],
      'modules/business-reminders/business-reminders.service.ts': ['`${template.key'],
      'modules/ai/ai-quota.service.ts': ['u.month'],
      // Identificadores de un adeudo o de un pedido generados por la plataforma.
      'modules/billing-saas/platform-sepa/platform-sepa-remittance.service.ts': ['item.endToEndId'],
      'modules/billing-saas/platform-redsys/platform-redsys.service.ts': ['`pedido ${order'],
      'modules/sepa/sepa.service.ts': ['item.endToEndId'],
      // Últimas 9 cifras de un teléfono (solo dígitos).
      'modules/inbound-messages/inbound-messages.service.ts': ['suffix'],
    };
    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(SRC, file).split('\\').join('/');
      const internal = INTERNAL[rel] ?? [];
      const source = readFileSync(file, 'utf8');
      for (const m of source.matchAll(/\b(contains|startsWith|endsWith)\s*:\s*([^,}\n]+)/g)) {
        const value = m[2]!.trim();
        const fixed =
          /^'[^'$]*'$/.test(value) || /^"[^"$]*"$/.test(value) || /^[A-Z][A-Z0-9_]*$/.test(value);
        // Declaraciones de tipo (`contains: string`) y firmas no son filtros.
        const typeOnly = /^(string|boolean|number)\b/.test(value);
        if (fixed || typeOnly || internal.includes(value)) continue;
        offenders.push(`${rel}:${lineOf(source, m.index)} (${value})`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
