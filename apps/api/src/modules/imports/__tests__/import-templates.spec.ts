import { IMPORT_FIELDS_BY_IMPORTER, matchImportColumns } from '@storageos/shared';

import {
  buildTemplateCsv,
  buildTemplateXlsx,
  importAliases,
  parseRaw,
  resolveColumns,
  xlsxBase64ToCsv,
} from '../import-engine';

describe('plantillas de importación', () => {
  it.each(Object.entries(IMPORT_FIELDS_BY_IMPORTER))(
    'la plantilla de %s se vuelve a importar entera (CSV y Excel)',
    async (_importer, fields) => {
      for (const csv of [
        buildTemplateCsv(fields),
        await xlsxBase64ToCsv(await buildTemplateXlsx(fields, 'Prueba')),
      ]) {
        const { columns, records } = parseRaw(csv);
        expect(columns).toEqual(fields.map((f) => f.label));
        expect(records).toHaveLength(1);
        const { mapping } = matchImportColumns({
          columns,
          records,
          fields,
          aliases: importAliases(fields, {}),
        });
        expect(mapping.unusedColumns).toEqual([]);
        expect(mapping.missingRequired).toEqual([]);
      }
    },
  );
});

describe('resolveColumns', () => {
  const aliases = { codigo: 'code', local: 'facility', notas: 'notes' } as const;

  it('casa por alias, también con signos y mayúsculas', () => {
    const map = resolveColumns(['Código', 'LOCAL', 'Notas.'], aliases);
    expect([...map.entries()]).toEqual([
      ['Código', 'code'],
      ['LOCAL', 'facility'],
      ['Notas.', 'notes'],
    ]);
  });

  it('el columnMap manda: asigna, ignora y no repite un campo', () => {
    const map = resolveColumns(['Ref', 'Código', 'LOCAL'], aliases, {
      Ref: 'code',
      LOCAL: '__ignore',
    });
    expect([...map.entries()]).toEqual([['Ref', 'code']]);
  });
});
