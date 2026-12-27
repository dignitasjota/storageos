import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ENCRYPTED_COLUMNS } from '../encrypted-columns';

/** Cifradas cuyo nombre no lo dice. */
const OTHERS = [
  'webhooks.secret',
  'webhooks.previous_secret',
  'platform_sepa_remittances.xml',
  // La trata aparte el recifrado (admite el valor antiguo en claro).
];

function schemaColumns(): string[] {
  const schema = readFileSync(
    join(__dirname, '../../../../../../packages/database/prisma/schema.prisma'),
    'utf8',
  );
  const found: string[] = [];
  for (const [, model, body] of schema.matchAll(/^model (\w+) \{(.*?)^\}/gms)) {
    const table = /@@map\("(\w+)"\)/.exec(body as string)?.[1] ?? (model as string);
    for (const line of (body as string).split('\n')) {
      const field = /^\s+(\w+)\s+(String|Bytes)\??\s/.exec(line)?.[1];
      if (!field) continue;
      const column = /@map\("(\w+)"\)/.exec(line)?.[1] ?? field;
      if (/encrypt/i.test(field) || /encrypt/i.test(column)) found.push(`${table}.${column}`);
    }
  }
  return found;
}

describe('columnas cifradas', () => {
  it('todas las del esquema se pueden pasar a otra clave', () => {
    const listed = ENCRYPTED_COLUMNS.map((c) => `${c.table}.${c.column}`).sort();
    expect(listed).toEqual([...schemaColumns(), ...OTHERS].sort());
  });
});
