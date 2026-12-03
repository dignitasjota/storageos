'use client';

import {
  IMPORT_COLUMN_IGNORE,
  missingImportRequirements,
  type ImportColumnMap,
  type ImportColumnMappingDto,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useMemo, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';

interface ColumnMappingCardProps {
  mapping: ImportColumnMappingDto;
  pending: boolean;
  onApply: (columnMap: ImportColumnMap) => void;
  onClose: () => void;
}

const SOURCE_LABEL = {
  alias: 'Reconocida',
  saved: 'Como la última vez',
  manual: 'Elegida',
} as const;

/**
 * Paso «Relaciona las columnas»: cada columna del fichero con unos valores de
 * muestra y el campo al que va. Un campo no se puede asignar a dos columnas.
 */
export function ColumnMappingCard({ mapping, pending, onApply, onClose }: ColumnMappingCardProps) {
  const [draft, setDraft] = useState<ImportColumnMap>(() => ({ ...mapping.columnMap }));

  const usedBy = useMemo(() => {
    const out = new Map<string, string>();
    for (const [column, field] of Object.entries(draft)) {
      if (field !== IMPORT_COLUMN_IGNORE) out.set(field, column);
    }
    return out;
  }, [draft]);

  const missing = useMemo(
    () => missingImportRequirements(mapping.fields, new Set(usedBy.keys())),
    [mapping.fields, usedBy],
  );

  const changed = mapping.columns.some((c) => draft[c.column] !== mapping.columnMap[c.column]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">2. Relaciona las columnas</CardTitle>
        <p className="text-sm text-muted-foreground">
          Di qué es cada columna de tu fichero. Hemos propuesto lo que hemos reconocido por el
          nombre; lo que no vayas a importar déjalo en «No importar». La próxima vez que subas un
          fichero con estas mismas columnas se usará esta relación.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {missing.length > 0 ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
            <p className="font-medium">Falta relacionar:</p>
            <ul className="mt-1 list-disc pl-5">
              {missing.map((m) => (
                <li key={m.label}>{m.label}</li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-sm text-green-700 dark:text-green-400">
            Están todos los campos obligatorios.
          </p>
        )}

        <div className="divide-y rounded-md border">
          {mapping.columns.map((col) => {
            const value = draft[col.column] ?? IMPORT_COLUMN_IGNORE;
            const unchanged = value === mapping.columnMap[col.column];
            return (
              <div
                key={col.column}
                className="grid gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:items-center sm:gap-4"
              >
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <span className="truncate">{col.column}</span>
                    {unchanged && col.source && (
                      <Badge variant="secondary" className="text-[10px]">
                        {SOURCE_LABEL[col.source]}
                      </Badge>
                    )}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {col.samples.length > 0 ? col.samples.join(' · ') : 'Columna vacía'}
                  </p>
                </div>
                <Select
                  value={value}
                  onValueChange={(next) => setDraft((d) => ({ ...d, [col.column]: next }))}
                >
                  <SelectTrigger
                    aria-label={`Campo de la columna ${col.column}`}
                    className={cn(value === IMPORT_COLUMN_IGNORE && 'text-muted-foreground')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={IMPORT_COLUMN_IGNORE}>No importar</SelectItem>
                    {mapping.fields.map((f) => {
                      const other = usedBy.get(f.key);
                      const takenElsewhere = !!other && other !== col.column;
                      return (
                        <SelectItem key={f.key} value={f.key} disabled={takenElsewhere}>
                          {f.label}
                          {f.required || f.anyOf ? ' *' : ''}
                          {takenElsewhere ? ` (en «${other}»)` : ''}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">* Obligatorio (o uno de su grupo).</p>

        <div className="flex flex-wrap gap-2">
          <Button onClick={() => onApply(draft)} disabled={pending}>
            {pending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {changed ? 'Aplicar y volver a analizar' : 'Usar esta relación'}
          </Button>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Cerrar
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
