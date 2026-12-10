'use client';

import { Loader2, RotateCcw, Send } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import type { LifecycleEmailPreviewDto, LifecycleEmailTemplateDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { LifecycleMapCard } from '@/components/admin/comms/lifecycle-map-card';
import { LifecycleSettingsCard } from '@/components/admin/comms/lifecycle-settings-card';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  useLifecyclePreview,
  useLifecycleTemplates,
  useLifecycleTestSend,
  useLifecycleVersions,
  useRestoreLifecycleVersion,
  useSaveLifecycleTemplate,
} from '@/lib/admin/comms-hooks';
import { useAdminTenants } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

export default function AdminEmailTemplatesPage() {
  const templates = useLifecycleTemplates();
  const confirm = useConfirm();
  const [selected, setSelected] = useState<string | null>(null);
  // Lo que hay sin guardar en el editor abierto (para no perderlo al cambiar de correo).
  const dirtyRef = useRef(false);
  const list = templates.data ?? [];
  const current = list.find((t) => t.code === (selected ?? list[0]?.code));

  async function pick(code: string) {
    if (code === current?.code) return;
    if (
      dirtyRef.current &&
      !(await confirm({
        title: '¿Descartar los cambios sin guardar?',
        description: 'Has cambiado el texto de este correo y no lo has guardado.',
        confirmLabel: 'Descartar',
        destructive: true,
      }))
    ) {
      return;
    }
    dirtyRef.current = false;
    setSelected(code);
  }

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Correos automáticos</h1>
        <p className="text-sm text-muted-foreground">
          Los textos de los correos que la plataforma manda sola a los tenants. Sin cambios, sale el
          texto de serie.
        </p>
      </div>
      <LifecycleSettingsCard />
      <LifecycleMapCard onEdit={(code) => void pick(code)} />
      {templates.isError ? (
        <AdminError
          message="No se pudieron cargar los textos."
          onRetry={() => void templates.refetch()}
        />
      ) : templates.isLoading ? (
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[240px_1fr]">
          <ul className="space-y-1">
            {list.map((t) => (
              <li key={t.code}>
                <button
                  type="button"
                  onClick={() => void pick(t.code)}
                  className={`w-full rounded-md border px-3 py-2 text-left text-sm ${current?.code === t.code ? 'border-primary bg-primary/5' : 'hover:bg-muted'}`}
                >
                  <span className="flex items-center gap-2 font-medium">
                    {t.label}
                    {t.custom && <Badge variant="secondary">Cambiado</Badge>}
                  </span>
                  <span className="text-xs text-muted-foreground">{t.description}</span>
                </button>
              </li>
            ))}
          </ul>
          {current && (
            <TemplateEditor
              key={`${current.code}-${current.updatedAt ?? 'default'}`}
              template={current}
              onDirty={(d) => {
                dirtyRef.current = d;
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}

function TemplateEditor({
  template,
  onDirty,
}: {
  template: LifecycleEmailTemplateDto;
  onDirty: (dirty: boolean) => void;
}) {
  const save = useSaveLifecycleTemplate();
  const { mutate: runPreview } = useLifecyclePreview();
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const [subject, setSubject] = useState(template.subject);
  const [body, setBody] = useState(template.body);
  const [preview, setPreview] = useState<LifecycleEmailPreviewDto | null>(null);
  const [previewError, setPreviewError] = useState(false);
  const [tenantSearch, setTenantSearch] = useState('');
  const [tenantId, setTenantId] = useState('');
  const tenants = useAdminTenants(
    tenantSearch.trim().length >= 2 ? { search: tenantSearch.trim() } : undefined,
  );
  const tenantOptions = tenants.data?.pages.flatMap((p) => p.items).slice(0, 15) ?? [];
  const testSend = useLifecycleTestSend();
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  // Qué campo tuvo el cursor al pulsar una variable.
  const lastField = useRef<'subject' | 'body'>('body');
  const dirty = subject !== template.subject || body !== template.body;

  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  // La vista previa la calcula el servidor: es el mismo render que el correo real.
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      runPreview(
        { code: template.code, input: { subject, body, ...(tenantId ? { tenantId } : {}) } },
        {
          onSuccess: (data) => {
            if (cancelled) return;
            setPreview(data);
            setPreviewError(false);
          },
          onError: () => {
            if (!cancelled) setPreviewError(true);
          },
        },
      );
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [template.code, subject, body, tenantId, runPreview]);

  function insertVariable(key: string) {
    const field = lastField.current;
    const el = field === 'subject' ? subjectRef.current : bodyRef.current;
    const value = field === 'subject' ? subject : body;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const next = `${value.slice(0, start)}${key}${value.slice(end)}`;
    if (field === 'subject') setSubject(next);
    else setBody(next);
    // El cursor se queda detrás de lo insertado.
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + key.length, start + key.length);
    });
  }

  async function onSave() {
    if (save.isPending) return;
    try {
      await save.mutateAsync({ code: template.code, input: { subject, body } });
      toast.success('Texto guardado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  async function onReset() {
    if (
      !(await confirm({
        title: '¿Volver al texto de serie?',
        description: 'Se pierde el texto que has escrito para este correo.',
        confirmLabel: 'Volver al de serie',
      }))
    ) {
      return;
    }
    try {
      await save.mutateAsync({ code: template.code, input: null });
      toast.success('Vuelve a salir el texto de serie.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo restaurar.');
    }
  }

  const unknown = preview?.unknownVariables ?? [];
  const broken = preview?.brokenLinks ?? [];

  async function onTest() {
    try {
      const res = await testSend.mutateAsync({
        code: template.code,
        input: { subject, body, ...(tenantId ? { tenantId } : {}) },
      });
      toast.success(`Prueba enviada a ${res.to}.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo enviar la prueba.');
    }
  }

  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{template.label}</CardTitle>
          {template.updatedAt && (
            <p className="text-xs text-muted-foreground">
              Cambiado el {formatDateTime(template.updatedAt)}
            </p>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {!canEdit && (
            <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              Solo lectura: el rol de soporte puede ver los textos, pero no cambiarlos.
            </p>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="tpl-subject">Asunto</Label>
            <Input
              id="tpl-subject"
              ref={subjectRef}
              value={subject}
              maxLength={200}
              readOnly={!canEdit}
              onFocus={() => {
                lastField.current = 'subject';
              }}
              onChange={(e) => setSubject(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="tpl-body">Texto</Label>
            <Textarea
              id="tpl-body"
              ref={bodyRef}
              rows={16}
              value={body}
              readOnly={!canEdit}
              onFocus={() => {
                lastField.current = 'body';
              }}
              onChange={(e) => setBody(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Admite **negrita**, [texto](https://…) para un enlace y una línea «[[boton: Texto |
              https://…]]» para un botón. Cada variable se sustituye al enviar.
            </p>
          </div>
          <div className="space-y-1">
            <p className="text-xs font-medium">Variables (se insertan donde está el cursor)</p>
            <div className="flex flex-wrap gap-1">
              {template.variables.map((v) => (
                <button
                  key={v.key}
                  type="button"
                  title={v.label}
                  disabled={!canEdit}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertVariable(v.key)}
                  className="rounded border px-2 py-0.5 font-mono text-xs hover:bg-muted disabled:opacity-50"
                >
                  {v.key}
                </button>
              ))}
            </div>
          </div>
          {unknown.length > 0 && (
            <p
              role="alert"
              className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
            >
              Este correo no admite {unknown.map((u) => `{${u}}`).join(', ')}: saldría tal cual, con
              las llaves. Usa solo las variables de la lista.
            </p>
          )}
          {broken.length > 0 && (
            <p
              role="alert"
              className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
            >
              Estos enlaces no funcionarían: {broken.map((b) => b || '(vacío)').join(', ')}. Deben
              empezar por https:// (o ser una variable como {'{enlace_pago}'}).
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              disabled={testSend.isPending || unknown.length > 0}
              onClick={() => void onTest()}
            >
              <Send className="mr-1.5 size-4" /> Enviarme una prueba
            </Button>
            {template.custom && (
              <Button
                variant="outline"
                disabled={!canEdit || save.isPending}
                onClick={() => void onReset()}
              >
                <RotateCcw className="mr-1.5 size-4" /> Texto de serie
              </Button>
            )}
            <Button
              disabled={
                !dirty || !canEdit || save.isPending || unknown.length > 0 || broken.length > 0
              }
              onClick={() => void onSave()}
            >
              Guardar
            </Button>
          </div>
        </CardContent>
      </Card>
      <div className="space-y-2">
        <Label>
          Vista previa (tal como saldría, con{' '}
          {preview?.tenantName ? `los datos de ${preview.tenantName}` : 'un tenant de ejemplo'})
        </Label>
        <div className="flex flex-wrap gap-2">
          <Input
            aria-label="Buscar un tenant para la vista previa"
            placeholder="Buscar un tenant real…"
            value={tenantSearch}
            onChange={(e) => setTenantSearch(e.target.value)}
            className="max-w-[220px]"
          />
          <select
            aria-label="Tenant de la vista previa"
            value={tenantId}
            onChange={(e) => setTenantId(e.target.value)}
            className="h-9 max-w-[260px] rounded-md border bg-background px-2 text-sm"
          >
            <option value="">Datos de ejemplo</option>
            {tenantOptions.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </div>
        {previewError ? (
          <p className="text-sm text-muted-foreground">No se pudo calcular la vista previa.</p>
        ) : (
          <div className="overflow-hidden rounded-md border">
            <div className="border-b bg-muted/40 px-3 py-2 text-sm">
              <span className="text-muted-foreground">Asunto: </span>
              {preview?.subject ?? '…'}
            </div>
            <iframe
              title="Vista previa del correo"
              sandbox=""
              srcDoc={preview?.html ?? ''}
              className="h-[460px] w-full bg-white"
            />
          </div>
        )}
        <VersionHistory code={template.code} canEdit={canEdit} />
      </div>
    </div>
  );
}

function VersionHistory({ code, canEdit }: { code: string; canEdit: boolean }) {
  const versions = useLifecycleVersions(code);
  const restore = useRestoreLifecycleVersion();
  const confirm = useConfirm();
  const list = versions.data ?? [];
  if (versions.isError)
    return <p className="text-xs text-muted-foreground">No se pudo cargar el historial.</p>;
  if (list.length === 0) return null;

  async function onRestore(id: string) {
    if (
      !(await confirm({
        title: '¿Restaurar esta versión?',
        description: 'El texto actual pasa al historial y esta versión vuelve a ser la que sale.',
        confirmLabel: 'Restaurar',
      }))
    ) {
      return;
    }
    try {
      await restore.mutateAsync({ code, versionId: id });
      toast.success('Versión restaurada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo restaurar.');
    }
  }

  return (
    <div className="space-y-1">
      <Label>Versiones anteriores</Label>
      <ul className="divide-y rounded-md border text-sm">
        {list.map((v) => (
          <li key={v.id} className="flex items-center justify-between gap-2 px-3 py-2">
            <span className="min-w-0">
              <span className="block truncate">{v.subject}</span>
              <span className="text-xs text-muted-foreground">
                {formatDateTime(v.replacedAt)}
                {v.adminName ? ` · ${v.adminName}` : ''}
                {v.reason === 'reset' ? ' · antes de volver al de serie' : ''}
              </span>
            </span>
            {canEdit && (
              <Button
                size="sm"
                variant="outline"
                disabled={restore.isPending}
                onClick={() => void onRestore(v.id)}
              >
                Restaurar
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
