'use client';

import {
  DUNNING_TEMPLATE_KINDS,
  DUNNING_TEMPLATE_LABELS,
  DUNNING_TEMPLATE_STARTERS,
  DUNNING_TEMPLATE_VARIABLES,
  dunningTemplateUnknownVariables,
} from '@storageos/shared';
import { FileText } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { DunningTemplateKind, DunningTemplatePreviewDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import {
  useDunningTemplates,
  usePreviewDunningTemplate,
  useRestoreDunningTemplate,
  useSaveDunningTemplate,
} from '@/lib/admin/dunning-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';

/**
 * Textos de los correos del escalado: cada paso con su asunto y su texto
 * propios (con variables), vista previa con la marca y «Restaurar» al de por
 * defecto. Sin texto propio se envía el de siempre.
 */
export function DunningTemplatesCard() {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const templates = useDunningTemplates();
  const save = useSaveDunningTemplate();
  const restore = useRestoreDunningTemplate();
  const preview = usePreviewDunningTemplate();
  const [kind, setKind] = useState<DunningTemplateKind>('reminder_1');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [shown, setShown] = useState<DunningTemplatePreviewDto | null>(null);

  const current = templates.data?.templates.find((t) => t.kind === kind);
  const custom = current?.custom ?? null;
  const loadedKey = `${kind}:${current?.updatedAt ?? 'default'}`;
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    if (!templates.data || loaded === loadedKey) return;
    const start = custom ?? DUNNING_TEMPLATE_STARTERS[kind];
    setSubject(start.subject);
    setBody(start.body);
    setShown(null);
    setLoaded(loadedKey);
  }, [templates.data, loadedKey, loaded, custom, kind]);

  const unknown = [
    ...new Set([
      ...dunningTemplateUnknownVariables(subject),
      ...dunningTemplateUnknownVariables(body),
    ]),
  ];
  const tooShort = subject.trim().length < 3 || body.trim().length < 10;
  const base = custom ?? DUNNING_TEMPLATE_STARTERS[kind];
  const dirty = subject !== base.subject || body !== base.body;

  function insert(variable: string) {
    setBody((b) => `${b}${b.endsWith(' ') || b === '' ? '' : ' '}{${variable}}`);
  }

  async function onPreview() {
    try {
      const res = await preview.mutateAsync({ kind, subject, body });
      setShown(res);
    } catch (err) {
      toast.error(
        err instanceof ApiError ? err.body.message : 'No se pudo generar la vista previa.',
      );
    }
  }

  async function onSave() {
    try {
      await save.mutateAsync({ kind, subject, body });
      toast.success('Texto guardado: los próximos correos de este paso saldrán con él.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  async function onRestore() {
    const ok = await confirm({
      title: 'Restaurar el texto de por defecto',
      description: `«${DUNNING_TEMPLATE_LABELS[kind]}» volverá a salir con el texto de TrasterOS. Se pierde el texto propio.`,
      confirmLabel: 'Restaurar',
      destructive: true,
    });
    if (!ok) return;
    try {
      await restore.mutateAsync(kind);
      toast.success('Texto restaurado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo restaurar.');
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <FileText className="size-4" aria-hidden /> Textos de los correos
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          Si no escribes un texto propio, se envía el de siempre (con «cómo pagar» según la forma de
          cobro de cada tenant). Separa los párrafos con una línea en blanco.
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        {templates.isError ? (
          <AdminError onRetry={() => void templates.refetch()} />
        ) : !templates.data ? (
          <Skeleton className="h-40 w-full" />
        ) : (
          <>
            <div className="flex flex-wrap gap-2" role="tablist" aria-label="Correo">
              {DUNNING_TEMPLATE_KINDS.map((k) => {
                const t = templates.data.templates.find((x) => x.kind === k);
                return (
                  <Button
                    key={k}
                    type="button"
                    size="sm"
                    role="tab"
                    aria-selected={kind === k}
                    variant={kind === k ? 'default' : 'outline'}
                    onClick={() => setKind(k)}
                  >
                    {DUNNING_TEMPLATE_LABELS[k]}
                    {t?.custom ? ' · propio' : ''}
                  </Button>
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              {custom
                ? `Texto propio${current?.updatedAt ? `, guardado el ${formatDate(current.updatedAt)}` : ''}.`
                : 'Ahora se envía el texto de por defecto. Este es un punto de partida para escribir el tuyo.'}
            </p>
            <fieldset disabled={!canEdit} className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="dunning-subject">Asunto</Label>
                <Input
                  id="dunning-subject"
                  value={subject}
                  maxLength={200}
                  onChange={(e) => setSubject(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="dunning-body">Texto</Label>
                <Textarea
                  id="dunning-body"
                  rows={10}
                  maxLength={5000}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
              </div>
              <div className="flex flex-wrap gap-1.5">
                {DUNNING_TEMPLATE_VARIABLES.map((v) => (
                  <button
                    key={v.key}
                    type="button"
                    title={v.label}
                    onClick={() => insert(v.key)}
                    className="rounded-md border px-2 py-0.5 font-mono text-xs hover:bg-muted"
                  >
                    {`{${v.key}}`}
                  </button>
                ))}
              </div>
              {unknown.length > 0 && (
                <p className="text-xs text-destructive">
                  Variable desconocida: {unknown.map((u) => `{${u}}`).join(', ')}.
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                El párrafo que lleva {'{fecha_suspension}'} no se envía si no hay fecha (escalado
                apagado o cuenta ya suspendida). El botón «Pagar ahora» se añade siempre al final.
              </p>
            </fieldset>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  onClick={() => void onPreview()}
                  disabled={preview.isPending || unknown.length > 0}
                >
                  Vista previa
                </Button>
                {canEdit && custom && (
                  <Button
                    variant="ghost"
                    onClick={() => void onRestore()}
                    disabled={restore.isPending}
                  >
                    Restaurar
                  </Button>
                )}
              </div>
              {canEdit && (
                <Button
                  onClick={() => void onSave()}
                  disabled={
                    save.isPending || unknown.length > 0 || tooShort || (!dirty && !!custom)
                  }
                >
                  {save.isPending ? 'Guardando…' : 'Guardar el texto'}
                </Button>
              )}
            </div>
            {shown && (
              <div className="space-y-2 rounded-md border p-3">
                <p className="text-xs text-muted-foreground">
                  Con datos de ejemplo (Trasteros Ribera, 79 €, pago a mano).
                </p>
                <p className="text-sm font-medium">Asunto: {shown.subject}</p>
                <iframe
                  title="Vista previa del correo"
                  sandbox=""
                  srcDoc={shown.html}
                  className="h-96 w-full rounded border bg-white"
                />
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
