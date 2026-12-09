import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { PANEL_ROUTES, isPanelRoute } from './panel-routes';
import { HELP_EXEMPT_ROUTES, ROUTE_GUIDES, guideForPath, helpHrefForPath } from './route-guides';
import { HelpTopicContentSchema } from './schemas';
import { helpStepParts } from './steps';
import { HELP_TOPICS } from './topics';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const APP_DIR = join(REPO, 'apps/web/src/app/(app)');
const ids = new Set(HELP_TOPICS.map((t) => t.id));

/** Rutas de las páginas de `(app)`: `[id]` queda como parámetro. */
function appRoutes(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name === 'page.tsx') {
        const rel = relative(APP_DIR, dir).split('/').filter(Boolean);
        out.push(`/${rel.join('/')}`.replace(/\/$/, '') || '/');
      }
    }
  };
  walk(APP_DIR);
  return out.sort();
}

describe.skipIf(!existsSync(APP_DIR))('contenido de las guías', () => {
  const routes = appRoutes();

  it('la lista de pantallas del panel es la real', () => {
    expect([...PANEL_ROUTES].sort()).toEqual(routes.filter((r) => r !== '/'));
  });

  it('toda pantalla del panel tiene guía (salvo las exentas)', () => {
    const missing = routes.filter(
      (r) =>
        r !== '/' && !HELP_EXEMPT_ROUTES.includes(r) && !guideForPath(r.replace(/\[\w+\]/g, 'x')),
    );
    expect(missing).toEqual([]);
  });

  it('las páginas de Configuración tienen su propia guía, no solo la general', () => {
    const generic = routes.filter(
      (r) =>
        r.startsWith('/settings/') &&
        !ROUTE_GUIDES.some(
          (rule) =>
            rule.prefix !== '/settings' &&
            (r === rule.prefix || r.startsWith(`${rule.prefix}/`) || rule.prefix.includes('*')),
        ),
    );
    expect(generic).toEqual([]);
  });
});

describe('guías y enlaces', () => {
  it('los identificadores no se repiten y todas las guías cumplen el esquema', () => {
    expect(ids.size).toBe(HELP_TOPICS.length);
    for (const t of HELP_TOPICS) {
      const { id: _id, ...content } = t;
      const parsed = HelpTopicContentSchema.safeParse(content);
      expect(parsed.success, `${t.id}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true);
    }
  });

  it('todos los enlaces de las guías llevan a pantallas que existen', () => {
    for (const t of HELP_TOPICS) {
      for (const l of t.links) expect(isPanelRoute(l.href), `${t.id}: ${l.href}`).toBe(true);
      for (const s of t.steps)
        for (const p of helpStepParts(s))
          if (p.kind === 'link') expect(isPanelRoute(p.href), `${t.id}: ${p.href}`).toBe(true);
    }
  });

  it('todas las guías de las pantallas existen', () => {
    for (const rule of ROUTE_GUIDES) expect(ids.has(rule.guide), rule.guide).toBe(true);
  });

  it('las guías citadas con /help#id desde el código existen', () => {
    const refs = new Set<string>();
    const scan = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist' || name === '.next') continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) scan(full);
        else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\./.test(name)) {
          const code = readFileSync(full, 'utf8')
            .split('\n')
            .filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
            .join('\n');
          for (const m of code.matchAll(/\/help#([a-z0-9-]+)/g)) refs.add(m[1]!);
          for (const m of code.matchAll(/guide=["']([a-z0-9-]+)["']/g)) refs.add(m[1]!);
        }
      }
    };
    for (const sub of ['apps/web/src', 'apps/api/src']) {
      if (existsSync(join(REPO, sub))) scan(join(REPO, sub));
    }
    const unknown = [...refs].filter((r) => !ids.has(r));
    expect(unknown).toEqual([]);
  });

  it('el «?» abre la guía de su pantalla y cae en «Cómo funciona» si está oculta', () => {
    expect(helpHrefForPath('/contracts/abc/move-out')).toBe('/help#bajas');
    expect(helpHrefForPath('/contracts/abc')).toBe('/help#cambios-contrato');
    expect(helpHrefForPath('/contracts/new')).toBe('/help#alquilar');
    expect(helpHrefForPath('/invoices/import-legacy')).toBe('/help#saldos-historico');
    expect(helpHrefForPath('/settings/dunning')).toBe('/help#impagos');
    expect(helpHrefForPath('/dashboard')).toBe('/help');
    expect(helpHrefForPath('/contracts', new Set(['bajas']))).toBe('/help');
    expect(helpHrefForPath('/contracts', new Set(['alquilar']))).toBe('/help#alquilar');
  });
});
