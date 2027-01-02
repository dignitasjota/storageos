'use client';

import { Columns3, Download, Loader2, Upload } from 'lucide-react';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { toast } from 'sonner';

import { ColumnMappingCard } from './column-mapping-card';

import type {
  ImportColumnMap,
  ImportCommitDto,
  ImportDuplicatePolicy,
  ImportFormat,
  ImportPreviewDto,
  ImportUndoResultDto,
  ImportRowStatus,
} from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { BackLink } from '@/components/layout/back-link';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ApiError, apiFetch } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';
import { decodeText } from '@/lib/import-file';
import {
  downloadImportTemplate,
  useImportCommit,
  useImportPreview,
  type ImportApi,
  type ImportEntity,
} from '@/lib/imports/hooks';

const STATUS_LABEL: Record<ImportRowStatus, string> = {
  valid: 'Válido',
  duplicate: 'Duplicado',
  error: 'Error',
};

/** Mensaje del API si lo hay. */
function errorMessage(err: unknown): string | null {
  return err instanceof ApiError && err.message ? err.message : null;
}

function StatusBadge({ status }: { status: ImportRowStatus }) {
  const variant =
    status === 'valid' ? 'default' : status === 'duplicate' ? 'secondary' : 'destructive';
  return <Badge variant={variant}>{STATUS_LABEL[status]}</Badge>;
}

interface ImportWizardProps {
  entity: ImportEntity;
  title: string;
  description: string;
  templateFilename: string;
  backHref: string;
  /** Texto de la vuelta («← Inquilinos»); por defecto, el de la lista. */
  backLabel?: string;
  doneHref: string;
  doneLabel: string;
  /** Texto informativo extra (p. ej. "los contratos se importan como borradores"). */
  note?: string;
  /** Contenido extra tras importar (p. ej. activar los contratos creados). */
  afterCommit?: (result: ImportCommitDto) => ReactNode;
  /**
   * Campo «Programa de origen» (importadores de la migración): se manda como
   * `source` al analizar y al importar, y queda guardado en el lote.
   */
  sourceProgram?: { defaultValue: string };
  /** Opciones del importador junto al botón de importar (p. ej. casillas). */
  commitOptions?: ReactNode;
  /** Campos extra que se mandan al importar (p. ej. `{ createBalances: true }`). */
  extraCommitBody?: Record<string, unknown>;
  /** Manda también el nombre del fichero al importar (`fileName`). */
  sendFileName?: boolean;
  /** Otra ruta y otra sesión (p. ej. el panel admin); por defecto, la del negocio. */
  api?: ImportApi;
  /**
   * Las filas repetidas se saltan siempre (no se ofrece «Crear igualmente»);
   * el texto explica por qué.
   */
  skipDuplicatesNote?: string;
}

const BACK_LABELS: Record<string, string> = {
  '/customers': 'Inquilinos',
  '/units': 'Trasteros',
  '/contracts': 'Contratos',
  '/sepa-remittances': 'Remesas SEPA',
};

/** Quita lo que creó la importación (lo que ya se esté usando se queda). */
function UndoImport({ batchId }: { batchId: string }) {
  const ask = useConfirm();
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState<ImportUndoResultDto | null>(null);

  async function undo() {
    const ok = await ask({
      title: '¿Deshacer esta importación?',
      description: 'Se quita lo que acaba de crear. Lo que ya se esté usando se queda.',
      confirmLabel: 'Deshacer',
    });
    if (!ok) return;
    setPending(true);
    try {
      setDone(
        await apiFetch<ImportUndoResultDto>(`/imports/batches/${batchId}/undo`, {
          method: 'POST',
          json: {},
        }),
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido deshacer');
    } finally {
      setPending(false);
    }
  }

  if (done) {
    return (
      <p className="text-sm text-muted-foreground">
        Deshecho: {done.undone}.
        {done.kept.length > 0 && ` Se quedan ${done.kept.length}: ${done.kept[0]!.reason}`}
      </p>
    );
  }
  return (
    <Button variant="outline" size="sm" disabled={pending} onClick={() => void undo()}>
      {pending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
      Deshacer esta importación
    </Button>
  );
}

export function ImportWizard({
  entity,
  title,
  description,
  templateFilename,
  backHref,
  backLabel,
  doneHref,
  doneLabel,
  note,
  afterCommit,
  sourceProgram,
  commitOptions,
  extraCommitBody,
  sendFileName,
  api,
  skipDuplicatesNote,
}: ImportWizardProps) {
  const [csv, setCsv] = useState('');
  const [source, setSource] = useState(sourceProgram?.defaultValue ?? '');
  const sourceBody = sourceProgram && source.trim() ? { source: source.trim() } : {};
  const [format, setFormat] = useState<ImportFormat>('csv');
  const [fileName, setFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportPreviewDto | null>(null);
  const [onDuplicate, setOnDuplicate] = useState<ImportDuplicatePolicy>('skip');
  const [result, setResult] = useState<ImportCommitDto | null>(null);
  /** Relación de columnas enviada en el último análisis (la del usuario). */
  const [appliedMap, setAppliedMap] = useState<ImportColumnMap | null>(null);
  const [mappingOpen, setMappingOpen] = useState(false);

  const previewMutation = useImportPreview(entity, api);
  const commitMutation = useImportCommit(entity, api);

  function handleFile(file: File) {
    const isXlsx = /\.xlsx?$/i.test(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      if (isXlsx) {
        // XLSX: enviamos el fichero en base64; el backend lo convierte a CSV.
        const bytes = new Uint8Array(reader.result as ArrayBuffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
        setCsv(btoa(binary));
        setFormat('xlsx');
      } else {
        setCsv(decodeText(reader.result as ArrayBuffer));
        setFormat('csv');
      }
      setFileName(file.name);
      setPreview(null);
      setResult(null);
      setAppliedMap(null);
      setMappingOpen(false);
    };
    reader.readAsArrayBuffer(file);
  }

  async function analyze(columnMap: ImportColumnMap | null = appliedMap) {
    try {
      setResult(null);
      const res = await previewMutation.mutateAsync({
        csv,
        format,
        ...(columnMap ? { columnMap } : {}),
        ...sourceBody,
      });
      setPreview(res);
      setAppliedMap(columnMap);
      const m = res.mapping;
      // Se abre solo si falta un obligatorio o hay columnas sin relacionar que
      // nadie ha decidido todavía (ni el usuario ni una relación guardada).
      setMappingOpen(
        !!m &&
          (m.missingRequired.length > 0 ||
            (!columnMap && !m.savedApplied && m.unusedColumns.length > 0)),
      );
    } catch (err) {
      toast.error(errorMessage(err) ?? 'No se pudo analizar el archivo.');
    }
  }

  async function commit() {
    try {
      const res = await commitMutation.mutateAsync({
        csv,
        format,
        onDuplicate,
        ...(appliedMap ? { columnMap: appliedMap } : {}),
        ...sourceBody,
        ...(sendFileName && fileName ? { fileName: fileName.slice(0, 200) } : {}),
        ...(extraCommitBody ?? {}),
      });
      setResult(res);
      toast.success(`Importación completada: ${res.summary.created} creados.`);
    } catch {
      toast.error('No se pudo completar la importación.');
    }
  }

  const importableCount = preview
    ? preview.summary.valid + (onDuplicate === 'create' ? preview.summary.duplicates : 0)
    : 0;

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <BackLink href={backHref} label={backLabel ?? BACK_LABELS[backHref] ?? 'Volver'} />
        <h1 className="mt-3 text-2xl font-semibold tracking-tight">{title}</h1>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>

      {note && (
        <p className="rounded-md border border-dashed bg-muted/30 p-3 text-sm text-muted-foreground">
          {note}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">1. Archivo (CSV o Excel)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <label className="cursor-pointer">
                <Upload className="mr-1 h-4 w-4" /> Seleccionar archivo
                <input
                  type="file"
                  accept=".csv,text/csv,.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleFile(f);
                    e.target.value = '';
                  }}
                />
              </label>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                void downloadImportTemplate(entity, templateFilename, 'xlsx', api);
              }}
            >
              <Download className="mr-1 h-4 w-4" /> Plantilla Excel
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                void downloadImportTemplate(entity, templateFilename, 'csv', api);
              }}
            >
              <Download className="mr-1 h-4 w-4" /> Plantilla CSV
            </Button>
            {fileName && (
              <span className="text-sm text-muted-foreground">
                {fileName}
                {format === 'xlsx' && <Badge className="ml-2 text-[10px]">Excel</Badge>}
              </span>
            )}
          </div>
          {sourceProgram && (
            <div className="max-w-xs space-y-1">
              <Label htmlFor="import-source">Programa de origen</Label>
              <Input
                id="import-source"
                value={source}
                maxLength={60}
                onChange={(e) => setSource(e.target.value)}
                placeholder={sourceProgram.defaultValue}
              />
              <p className="text-xs text-muted-foreground">
                El programa del que vienen los datos. Se guarda con la importación.
              </p>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            Admite CSV y Excel (.xlsx). En Excel se usa la primera hoja; la primera fila son las
            cabeceras. Si vienes de otro programa, sube su exportación tal cual: después podrás
            decir qué es cada columna.{' '}
            <Link href="/settings/migration" className="underline underline-offset-2">
              Guía para migrar desde otro programa
            </Link>
          </p>
          <Button
            onClick={() => {
              void analyze(null);
            }}
            disabled={!csv || previewMutation.isPending}
          >
            {previewMutation.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            Analizar archivo
          </Button>
        </CardContent>
      </Card>

      {preview?.mapping && mappingOpen && (
        <ColumnMappingCard
          key={JSON.stringify(preview.mapping.columnMap)}
          mapping={preview.mapping}
          pending={previewMutation.isPending}
          onApply={(map) => {
            void analyze(map);
          }}
          onClose={() => setMappingOpen(false)}
        />
      )}

      {preview && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {preview.mapping && mappingOpen ? '3' : '2'}. Vista previa
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {preview.mapping && !mappingOpen && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md bg-muted/40 p-3 text-sm">
                <span>
                  {preview.mapping.columns.length - preview.mapping.unusedColumns.length} de{' '}
                  {preview.mapping.columns.length} columnas relacionadas
                  {preview.mapping.unusedColumns.length > 0 &&
                    ` · sin importar: ${preview.mapping.unusedColumns.join(', ')}`}
                </span>
                {preview.mapping.savedApplied && !appliedMap && (
                  <span className="text-muted-foreground">
                    Se ha usado la relación de columnas que guardaste la última vez.
                  </span>
                )}
                <Button variant="outline" size="sm" onClick={() => setMappingOpen(true)}>
                  <Columns3 className="mr-1 h-4 w-4" /> Relacionar columnas
                </Button>
              </div>
            )}

            <div className="flex flex-wrap gap-4 text-sm">
              <span>
                Total: <strong>{preview.summary.total}</strong>
              </span>
              <span className="text-green-600">
                Válidos: <strong>{preview.summary.valid}</strong>
              </span>
              <span className="text-amber-600">
                Duplicados: <strong>{preview.summary.duplicates}</strong>
              </span>
              <span className="text-destructive">
                Con error: <strong>{preview.summary.invalid}</strong>
              </span>
            </div>

            {preview.summary.duplicates > 0 && skipDuplicatesNote && (
              <p className="text-sm text-muted-foreground">{skipDuplicatesNote}</p>
            )}
            {preview.summary.duplicates > 0 && !skipDuplicatesNote && (
              <div className="flex flex-wrap items-center gap-4 text-sm">
                <span className="text-muted-foreground">Duplicados:</span>
                <label className="flex items-center gap-1">
                  <input
                    type="radio"
                    name="onDuplicate"
                    checked={onDuplicate === 'skip'}
                    onChange={() => setOnDuplicate('skip')}
                  />
                  Omitir
                </label>
                <label className="flex items-center gap-1">
                  <input
                    type="radio"
                    name="onDuplicate"
                    checked={onDuplicate === 'create'}
                    onChange={() => setOnDuplicate('create')}
                  />
                  Crear igualmente
                </label>
              </div>
            )}

            <div className="max-h-[50vh] overflow-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-12">#</TableHead>
                    <TableHead>Estado</TableHead>
                    {preview.columns.slice(0, 5).map((c) => (
                      <TableHead key={c}>{c}</TableHead>
                    ))}
                    <TableHead>Errores</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.rows.map((row) => (
                    <TableRow key={row.index}>
                      <TableCell className="text-muted-foreground">{row.index}</TableCell>
                      <TableCell>
                        <StatusBadge status={row.status} />
                      </TableCell>
                      {preview.columns.slice(0, 5).map((c) => (
                        <TableCell key={c} className="max-w-[180px] truncate">
                          {row.raw[c] ?? ''}
                        </TableCell>
                      ))}
                      <TableCell className="text-xs text-destructive">
                        {row.errors.join('; ')}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            {preview.repeatedFile && (
              <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
                Este fichero ya se importó el {formatDateTime(preview.repeatedFile.createdAt)} (
                {preview.repeatedFile.created} creados). Si lo repites pueden quedar duplicados.
              </p>
            )}
            {commitOptions}

            <Button
              onClick={commit}
              disabled={
                importableCount === 0 ||
                commitMutation.isPending ||
                (preview.mapping?.missingRequired.length ?? 0) > 0
              }
            >
              {commitMutation.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Importar {importableCount} registro{importableCount === 1 ? '' : 's'}
            </Button>
          </CardContent>
        </Card>
      )}

      {result && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {preview?.mapping && mappingOpen ? '4' : '3'}. Resultado
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap gap-4 text-sm">
              <span className="text-green-600">
                Creados: <strong>{result.summary.created}</strong>
              </span>
              <span className="text-amber-600">
                Omitidos: <strong>{result.summary.skipped}</strong>
              </span>
              <span className="text-destructive">
                Errores: <strong>{result.summary.errors}</strong>
              </span>
            </div>
            {result.summary.errors > 0 && (
              <div className="max-h-[40vh] overflow-auto rounded-md border p-3 text-xs">
                {result.rows
                  .filter((r) => r.status === 'error')
                  .map((r) => (
                    <p key={r.index}>
                      Fila {r.index}: {(r.errors ?? []).join('; ')}
                    </p>
                  ))}
              </div>
            )}
            {result.undoBatchId && (
              <UndoImport key={result.undoBatchId} batchId={result.undoBatchId} />
            )}
            {afterCommit?.(result)}
            <Button asChild>
              <Link href={doneHref}>{doneLabel}</Link>
            </Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
