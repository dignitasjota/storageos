import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { isStaffPushType } from '@storageos/shared';

/**
 * El push y Telegram solo salen desde `NotificationsService.create`. Un aviso
 * guardado a mano en la base se queda en la campana: si su tipo va al móvil,
 * hay que emitir `domain.staff_notice` o usar el servicio.
 */
const SRC = join(__dirname, '../..');

/** Ficheros que escriben avisos a mano a propósito. */
const ALLOWED: Record<string, string> = {
  'modules/notifications/notifications.service.ts': 'es quien reparte',
  'modules/admin/sales/sales-demo-data.ts': 'la demo nunca envía nada',
};

/** Escriben el tipo fuera de la llamada: no va al móvil (`platform.message`). */
const TYPE_ELSEWHERE = new Set(['modules/admin/admin-comms.service.ts']);

const WRITE = /\bnotification\s*\.\s*(?:create|createMany|createManyAndReturn|upsert)\s*\(/g;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sources(path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

/** El texto de la llamada, hasta su paréntesis de cierre. */
function callAt(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) return code.slice(open, i + 1);
  }
  return code.slice(open);
}

function problems(code: string): string[] {
  return [...code.matchAll(WRITE)].flatMap((match) => {
    const call = callAt(code, match.index + match[0].length - 1);
    const types = [...call.matchAll(/\btype:\s*'([^']+)'/g)].map((m) => m[1]!);
    // Sin un tipo escrito tal cual no se puede saber si va al móvil.
    if (types.length === 0) return ['(tipo no literal)'];
    return types.filter(isStaffPushType);
  });
}

describe('avisos del equipo escritos a mano', () => {
  it('detecta el que se salta el móvil', () => {
    const bad = `await this.admin.notification
      .create({ data: { tenantId, type: 'invoice.first_invoice_failed', title: 'x' } })`;
    expect(problems(bad)).toEqual(['invoice.first_invoice_failed']);
    expect(problems(`tx.notification.createMany({ data: rows })`)).toEqual(['(tipo no literal)']);
    expect(problems(`tx.notification.create({ data: { type: 'platform.message' } })`)).toEqual([]);
  });

  it('nadie crea a mano un aviso de un tipo que va al móvil', () => {
    const found = sources(SRC).flatMap((path) => {
      const file = relative(SRC, path);
      if (ALLOWED[file]) return [];
      return problems(readFileSync(path, 'utf8'))
        .filter((type) => !(type === '(tipo no literal)' && TYPE_ELSEWHERE.has(file)))
        .map((type) => `${file}: ${type}`);
    });
    expect(found).toEqual([]);
  });
});
