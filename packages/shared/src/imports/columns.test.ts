import { describe, expect, it } from 'vitest';

import {
  IMPORT_COLUMN_IGNORE,
  ImportColumnMapError,
  buildImportAliases,
  importHeadersKey,
  looseImportHeader,
  matchImportColumns,
  normalizeImportHeader,
  type ImportFieldDef,
} from './columns';
import { IMPORT_FIELDS_BY_IMPORTER } from './fields';

const FIELDS: ImportFieldDef[] = [
  { key: 'code', label: 'Código', required: true },
  { key: 'facility', label: 'Local', required: true },
  { key: 'email', label: 'Email', required: false, anyOf: 'Email o documento' },
  { key: 'document', label: 'Documento', required: false, anyOf: 'Email o documento' },
  { key: 'notes', label: 'Notas', required: false },
];
const ALIASES = buildImportAliases(FIELDS, {
  codigo: 'code',
  referencia: 'code',
  sede: 'facility',
  correo: 'email',
} as Record<string, string>);

describe('cabeceras', () => {
  it('normaliza acentos, espacios y signos', () => {
    expect(normalizeImportHeader(' Código Postal ')).toBe('codigopostal');
    expect(looseImportHeader('Nº Contrato')).toBe('ncontrato');
    expect(looseImportHeader('E-mail')).toBe('email');
    expect(looseImportHeader('Ancho (m)')).toBe('anchom');
  });

  it('la huella no depende del orden ni de mayúsculas', () => {
    expect(importHeadersKey(['Email', 'Código'])).toBe(importHeadersKey(['codigo', 'EMAIL']));
    expect(importHeadersKey(['Email'])).not.toBe(importHeadersKey(['Email', 'Notas']));
  });
});

describe('matchImportColumns', () => {
  const records = [
    { Ref: 'A-1', Sede: 'Centro', 'E-mail': 'a@x.es', Raro: 'x' },
    { Ref: 'A-2', Sede: 'Centro', 'E-mail': 'b@x.es', Raro: '' },
  ];
  const columns = ['Ref', 'Sede', 'E-mail', 'Raro'];

  it('casa por alias y avisa de lo que falta y sobra', () => {
    const { fieldByColumn, mapping } = matchImportColumns({
      columns,
      records,
      fields: FIELDS,
      aliases: ALIASES,
    });
    expect([...fieldByColumn.entries()]).toEqual([
      ['Sede', 'facility'],
      ['E-mail', 'email'],
    ]);
    expect(mapping.unusedColumns).toEqual(['Ref', 'Raro']);
    expect(mapping.missingRequired).toEqual([{ label: 'Código', fields: ['code'] }]);
    expect(mapping.columns[0]!.samples).toEqual(['A-1', 'A-2']);
    expect(mapping.columnMap).toEqual({
      Ref: IMPORT_COLUMN_IGNORE,
      Sede: 'facility',
      'E-mail': 'email',
      Raro: IMPORT_COLUMN_IGNORE,
    });
  });

  it('el columnMap manda sobre los alias', () => {
    const { fieldByColumn, mapping } = matchImportColumns({
      columns,
      records,
      fields: FIELDS,
      aliases: ALIASES,
      columnMap: { Ref: 'code', 'E-mail': IMPORT_COLUMN_IGNORE, Raro: 'email' },
    });
    expect(fieldByColumn.get('Ref')).toBe('code');
    expect(fieldByColumn.get('Raro')).toBe('email');
    expect(fieldByColumn.has('E-mail')).toBe(false);
    expect(fieldByColumn.get('Sede')).toBe('facility');
    expect(mapping.missingRequired).toEqual([]);
    expect(mapping.columns.find((c) => c.column === 'Ref')!.source).toBe('manual');
    expect(mapping.columns.find((c) => c.column === 'Sede')!.source).toBe('alias');
  });

  it('un alias no toma un campo ya asignado en el columnMap', () => {
    const { fieldByColumn } = matchImportColumns({
      columns,
      records,
      fields: FIELDS,
      aliases: ALIASES,
      columnMap: { Raro: 'facility' },
    });
    expect(fieldByColumn.get('Raro')).toBe('facility');
    expect(fieldByColumn.has('Sede')).toBe(false);
  });

  it('dos columnas que casan con el mismo campo: se queda la primera', () => {
    const { fieldByColumn, mapping } = matchImportColumns({
      columns: ['Código', 'Referencia'],
      records: [],
      fields: FIELDS,
      aliases: ALIASES,
    });
    expect(fieldByColumn.get('Código')).toBe('code');
    expect(mapping.unusedColumns).toEqual(['Referencia']);
  });

  it('el grupo «uno de» se cumple con cualquiera', () => {
    const { mapping } = matchImportColumns({
      columns: ['Código', 'Local', 'Documento'],
      records: [],
      fields: FIELDS,
      aliases: ALIASES,
    });
    expect(mapping.missingRequired).toEqual([]);
    const none = matchImportColumns({
      columns: ['Código', 'Local'],
      records: [],
      fields: FIELDS,
      aliases: ALIASES,
    });
    expect(none.mapping.missingRequired).toEqual([
      { label: 'Email o documento', fields: ['email', 'document'] },
    ]);
  });

  it('rechaza campos que no existen y un campo en dos columnas', () => {
    expect(() =>
      matchImportColumns({
        columns,
        records,
        fields: FIELDS,
        aliases: ALIASES,
        columnMap: { Ref: 'nope' },
      }),
    ).toThrow(ImportColumnMapError);
    try {
      matchImportColumns({
        columns,
        records,
        fields: FIELDS,
        aliases: ALIASES,
        columnMap: { Ref: 'code', Raro: 'code' },
      });
      throw new Error('debía fallar');
    } catch (err) {
      expect((err as ImportColumnMapError).code).toBe('duplicate_column_map');
    }
  });

  it('marca como guardada la relación que viene de una importación anterior', () => {
    const { mapping } = matchImportColumns({
      columns,
      records,
      fields: FIELDS,
      aliases: ALIASES,
      columnMap: { Ref: 'code' },
      mapSource: 'saved',
    });
    expect(mapping.savedApplied).toBe(true);
    expect(mapping.columns[0]!.source).toBe('saved');
  });
});

describe('catálogos', () => {
  it('cada etiqueta vuelve a su campo (la plantilla se puede reimportar)', () => {
    for (const fields of Object.values(IMPORT_FIELDS_BY_IMPORTER)) {
      const aliases = buildImportAliases(fields, {});
      const { mapping } = matchImportColumns({
        columns: fields.map((f) => f.label),
        records: [],
        fields,
        aliases,
      });
      expect(mapping.unusedColumns).toEqual([]);
      expect(mapping.missingRequired).toEqual([]);
      expect(mapping.columns.map((c) => c.field)).toEqual(fields.map((f) => f.key));
    }
  });

  it('no hay claves ni etiquetas repetidas en un catálogo', () => {
    for (const fields of Object.values(IMPORT_FIELDS_BY_IMPORTER)) {
      expect(new Set(fields.map((f) => f.key)).size).toBe(fields.length);
      expect(new Set(fields.map((f) => looseImportHeader(f.label))).size).toBe(fields.length);
    }
  });
});
