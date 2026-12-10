'use client';

import {
  LEGAL_SLUGS,
  fillLegalPlaceholders,
  legalDiff,
  legalDiffCount,
  legalPlaceholdersIn,
  type LegalDiffPart,
  type LegalDocumentDto,
  type LegalSlug,
  type LegalVersionDto,
} from '@storageos/shared';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { MarkdownView } from '@/components/public/markdown-view';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  fetchLegalVersion,
  useAdminLegalDoc,
  useLegalFill,
  useLegalVersionAction,
  useLegalVersions,
  useUpdateLegalDoc,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { useUnsavedChangesGuard } from '@/lib/unsaved-changes';

const SLUG_LABEL: Record<LegalSlug, string> = {
  terms: 'Términos y Condiciones',
  privacy: 'Política de Privacidad',
  cookies: 'Política de Cookies',
  'data-deletion': 'Eliminación de datos',
};

export default function AdminLegalPage() {
  const confirm = useConfirm();
  const [tab, setTab] = useState<LegalSlug>('terms');
  const [dirty, setDirty] = useState<Partial<Record<LegalSlug, boolean>>>({});
  const anyDirty = Object.values(dirty).some(Boolean);

  // Aviso al cerrar o recargar la pestaña y al salir por el menú.
  useUnsavedChangesGuard(anyDirty);

  async function changeTab(next: string) {
    if (
      dirty[tab] &&
      !(await confirm({ title: 'Tienes cambios sin guardar. ¿Salir igualmente?' }))
    ) {
      return;
    }
    setDirty((d) => ({ ...d, [tab]: false }));
    setTab(next as LegalSlug);
  }

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Páginas legales</h1>
        <p className="text-sm text-muted-foreground">
          El texto (en Markdown) de las páginas legales de trasteros.pro. La web las muestra en un
          minuto tras guardar. Completa los datos entre corchetes (razón social, NIF, domicilio,
          correo…).
        </p>
      </div>

      <Tabs value={tab} onValueChange={(v) => void changeTab(v)}>
        <TabsList className="flex h-auto flex-wrap">
          {LEGAL_SLUGS.map((slug) => (
            <TabsTrigger key={slug} value={slug}>
              {SLUG_LABEL[slug]}
              {dirty[slug] && <span className="ml-1 text-amber-600">•</span>}
            </TabsTrigger>
          ))}
        </TabsList>
        {LEGAL_SLUGS.map((slug) => (
          <TabsContent key={slug} value={slug} className="mt-4">
            <LegalEditor
              slug={slug}
              onDirtyChange={(v) => setDirty((d) => (d[slug] === v ? d : { ...d, [slug]: v }))}
            />
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}

function LegalEditor({
  slug,
  onDirtyChange,
}: {
  slug: LegalSlug;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const canEdit = useIsSuperadmin();
  const doc = useAdminLegalDoc(slug);
  const update = useUpdateLegalDoc(slug);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  // El texto guardado sobre el que se está editando.
  const [base, setBase] = useState<LegalDocumentDto | null>(null);
  const [preview, setPreview] = useState(false);
  const [notifyTenants, setNotifyTenants] = useState(false);
  const [viewing, setViewing] = useState<LegalVersionDto | null>(null);
  const versions = useLegalVersions(slug);
  const fill = useLegalFill();
  const confirm = useConfirm();

  const dirty = !!base && (title !== base.title || content !== base.content);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  function load(next: LegalDocumentDto) {
    setBase(next);
    setTitle(next.title);
    setContent(next.content);
  }

  // Precargar cuando llegan los datos. Una recarga en segundo plano no pisa lo
  // que se está escribiendo.
  useEffect(() => {
    if (doc.data && !dirtyRef.current) load(doc.data);
  }, [doc.data]);

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const holes = legalPlaceholdersIn(content);
  const fillable = holes.filter((h) => fill.data?.values[h]);
  const changedElsewhere = dirty && !!doc.data && doc.data.updatedAt !== base?.updatedAt;

  function fillHoles() {
    setContent(fillLegalPlaceholders(content, fill.data?.values ?? {}));
    toast.success('Rellenado con los datos de Facturación SaaS. Revísalo y guarda.');
  }

  async function openVersion(id: string) {
    try {
      setViewing(await fetchLegalVersion(slug, id));
    } catch {
      toast.error('No se pudo abrir la versión.');
    }
  }

  async function save() {
    try {
      if (
        holes.length > 0 &&
        !(await confirm({
          title: 'Quedan datos por rellenar. ¿Publicar igualmente?',
          description: `Se verán tal cual en la web: ${holes.join(', ')}.`,
          confirmLabel: 'Publicar así',
        }))
      ) {
        return;
      }
      if (
        notifyTenants &&
        !(await confirm({
          title: 'Se avisará por correo a todos los tenants y tendrán que aceptarla en su panel.',
        }))
      ) {
        return;
      }
      const saved = await update.mutateAsync({
        title: title.trim(),
        content,
        notifyTenants,
        baseUpdatedAt: base?.updatedAt ?? null,
      });
      load(saved);
      setNotifyTenants(false);
      void versions.refetch();
      toast.success(
        notifyTenants
          ? 'Guardado. Los tenants recibirán el aviso para aceptarla.'
          : 'Guardado. La página pública lo mostrará en un minuto.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
      if (err instanceof ApiError && err.body.code === 'legal_document_changed') {
        void doc.refetch();
      }
    }
  }

  if (doc.isLoading) {
    return <p className="text-sm text-muted-foreground">Cargando…</p>;
  }
  if (!doc.data) {
    return <AdminError onRetry={() => void doc.refetch()} />;
  }
  const defaultUpdate = doc.data.defaultUpdate;

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="text-base">{SLUG_LABEL[slug]}</CardTitle>
          <p className="text-xs text-muted-foreground">
            {doc.data?.updatedAt
              ? `Última actualización: ${formatDateTime(doc.data.updatedAt)}`
              : 'Texto de serie: aún no se ha guardado ninguna versión propia.'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setPreview((p) => !p)}>
            {preview ? 'Editar' : 'Vista previa'}
          </Button>
          <Button
            size="sm"
            onClick={save}
            disabled={
              update.isPending || !title.trim() || content.trim().length < 20 || !canEdit || !dirty
            }
          >
            {update.isPending ? 'Guardando…' : 'Guardar'}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {changedElsewhere && (
          <div className="space-y-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            <p>
              Alguien ha guardado este texto mientras lo editabas. Copia tus cambios antes de cargar
              el nuevo.
            </p>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => doc.data && load(doc.data)}
            >
              Descartar mis cambios y cargar el guardado
            </Button>
          </div>
        )}
        {defaultUpdate && (
          <div className="space-y-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            <p>
              El texto de serie cambió el {formatDate(defaultUpdate.updatedOn)}, después de tu
              última edición: la página publicada sigue con el tuyo. Compáralo y añade lo que falte.
            </p>
            {canEdit && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                onClick={() => {
                  setTitle(defaultUpdate.title);
                  setContent(defaultUpdate.content);
                  setPreview(false);
                  toast.info('Texto de serie cargado en el editor. Revísalo antes de guardar.');
                }}
              >
                Cargar el texto de serie en el editor
              </Button>
            )}
            <details>
              <summary className="cursor-pointer">Ver en qué se diferencia del publicado</summary>
              <DiffView before={doc.data.content} after={defaultUpdate.content} />
            </details>
          </div>
        )}
        {holes.length > 0 && (
          <div className="space-y-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            <p>Quedan datos por rellenar y se publican tal cual: {holes.join(', ')}.</p>
            {fillable.length > 0 && canEdit && (
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={fillHoles}>
                Rellenar con los datos de Facturación SaaS
              </Button>
            )}
            {(fill.data?.missing.length ?? 0) > 0 && (
              <p>
                Faltan en Facturación SaaS: {fill.data?.missing.join(', ')}.{' '}
                <a href="/admin/platform-billing" className="underline">
                  Completarlos
                </a>
              </p>
            )}
          </div>
        )}
        {(slug === 'terms' || slug === 'privacy') && canEdit && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={notifyTenants}
              onChange={(e) => setNotifyTenants(e.target.checked)}
            />
            <span>
              Es un cambio importante: avisar a los tenants por correo y pedirles que lo acepten en
              su panel (queda registrado quién y cuándo).
            </span>
          </label>
        )}
        {preview ? (
          <div className="rounded-lg border border-border p-4">
            <h2 className="mb-4 text-xl font-semibold tracking-tight">{title}</h2>
            <MarkdownView content={content} />
          </div>
        ) : (
          <>
            <div className="space-y-1.5">
              <Label htmlFor={`title-${slug}`}>Título</Label>
              <Input
                id={`title-${slug}`}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={200}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`content-${slug}`}>Contenido (Markdown)</Label>
              <textarea
                id={`content-${slug}`}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                spellCheck={false}
                className="h-[60vh] w-full rounded-md border border-input bg-background p-3 font-mono text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <p className="text-xs text-muted-foreground">
                Markdown: <code># Título</code>, <code>## Sección</code>, <code>- lista</code>,{' '}
                <code>**negrita**</code>, <code>[texto](/enlace)</code>.
              </p>
            </div>
          </>
        )}
        {versions.isError ? (
          <AdminError onRetry={() => void versions.refetch()} />
        ) : (
          <VersionsList
            slug={slug}
            canEdit={canEdit}
            versions={versions.data ?? []}
            onOpen={(id) => void openVersion(id)}
          />
        )}
        {viewing && (
          <VersionView
            version={viewing}
            current={content}
            onClose={() => setViewing(null)}
            onRestore={() => {
              setTitle(viewing.title);
              setContent(viewing.content ?? '');
              setViewing(null);
              setPreview(false);
              toast.info('Versión cargada en el editor. Guarda para volver a publicarla.');
            }}
          />
        )}
      </CardContent>
    </Card>
  );
}

function noticeText(v: LegalVersionDto): string {
  if (v.withdrawnAt) return 'ya no se pide aceptarla';
  if (v.noticeError) return 'el correo no ha salido';
  if (!v.noticeSentAt) return 'enviando el correo…';
  if (v.noticeRecipients === null) return 'se pidió aceptarla';
  return `correo enviado a ${v.noticeRecipients}`;
}

function VersionsList({
  slug,
  canEdit,
  versions,
  onOpen,
}: {
  slug: LegalSlug;
  canEdit: boolean;
  versions: LegalVersionDto[];
  onOpen: (id: string) => void;
}) {
  const action = useLegalVersionAction(slug);
  const confirm = useConfirm();
  if (versions.length === 0) return null;

  async function run(id: string, kind: 'withdraw' | 'resend-notice') {
    const ok = await confirm(
      kind === 'withdraw'
        ? {
            title: '¿Dejar de pedir que se acepte esta versión?',
            description:
              'El aviso desaparece del panel de los tenants. Las aceptaciones ya registradas se conservan.',
          }
        : {
            title: '¿Reenviar el correo?',
            description: 'Solo a los tenants que todavía no la han aceptado.',
          },
    );
    if (!ok) return;
    try {
      await action.mutateAsync({ id, action: kind });
      toast.success(kind === 'withdraw' ? 'Petición retirada.' : 'Se está reenviando el aviso.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo completar.');
    }
  }

  return (
    <details className="rounded-lg border px-3 py-2 text-sm">
      <summary className="cursor-pointer font-medium">Versiones ({versions.length})</summary>
      <ul className="mt-2 divide-y">
        {versions.map((v, i) => (
          <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
            <span className="min-w-0">
              {formatDateTime(v.createdAt)}
              {i === 0 && <span className="ml-1 text-xs text-emerald-600">vigente</span>}
              <span className="text-xs text-muted-foreground">
                {v.authorName && ` · ${v.authorName}`}
                {(v.notifyTenants || v.acceptedCount > 0) &&
                  ` · aceptada por ${v.acceptedCount} ${v.acceptedCount === 1 ? 'tenant' : 'tenants'}`}
                {v.notifyTenants && ` · ${noticeText(v)}`}
              </span>
              {v.noticeError && !v.withdrawnAt && (
                <span className="block text-xs text-red-600 dark:text-red-400">
                  {v.noticeError}
                </span>
              )}
            </span>
            <span className="flex flex-wrap gap-1">
              {canEdit && v.notifyTenants && !v.withdrawnAt && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs"
                    disabled={action.isPending}
                    onClick={() => void run(v.id, 'resend-notice')}
                  >
                    Reenviar aviso
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs"
                    disabled={action.isPending}
                    onClick={() => void run(v.id, 'withdraw')}
                  >
                    Dejar de pedirla
                  </Button>
                </>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-xs"
                onClick={() => onOpen(v.id)}
              >
                Ver y comparar
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function DiffParts({ parts, mark }: { parts: LegalDiffPart[]; mark: string }) {
  return (
    <>
      {parts.map((p, i) =>
        p.changed ? (
          <mark key={i} className={`rounded-sm text-inherit ${mark}`}>
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

const DEL_LINE = 'bg-red-50 text-red-900 dark:bg-red-950/50 dark:text-red-200';
const ADD_LINE = 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200';

function DiffView({ before, after }: { before: string; after: string }) {
  return (
    <div className="mt-2 max-h-[50vh] overflow-auto rounded border bg-background p-2 font-mono text-xs text-foreground">
      {legalDiff(before, after).map((d, k) =>
        d.type === 'edit' ? (
          <div key={k}>
            <p className={DEL_LINE}>
              - <DiffParts parts={d.before ?? []} mark="bg-red-200 line-through dark:bg-red-800" />
            </p>
            <p className={ADD_LINE}>
              + <DiffParts parts={d.after ?? []} mark="bg-emerald-200 dark:bg-emerald-800" />
            </p>
          </div>
        ) : (
          <p
            key={k}
            className={
              d.type === 'add'
                ? ADD_LINE
                : d.type === 'del'
                  ? `${DEL_LINE} line-through`
                  : 'text-muted-foreground'
            }
          >
            {d.type === 'add' ? '+ ' : d.type === 'del' ? '- ' : '  '}
            {d.text}
          </p>
        ),
      )}
    </div>
  );
}

function VersionView({
  version,
  current,
  onClose,
  onRestore,
}: {
  version: LegalVersionDto;
  current: string;
  onClose: () => void;
  onRestore: () => void;
}) {
  const changed = legalDiffCount(legalDiff(version.content ?? '', current));
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">
          Versión del {formatDateTime(version.createdAt)} frente al editor
          <span className="ml-2 text-xs font-normal text-muted-foreground">
            {changed === 0
              ? 'sin cambios'
              : changed === 1
                ? '1 párrafo distinto'
                : `${changed} párrafos distintos`}
          </span>
        </p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={onRestore}>
            Cargar esta versión
          </Button>
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cerrar
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        En rojo, lo que tenía esa versión y ya no está; en verde, lo nuevo del editor.
      </p>
      <DiffView before={version.content ?? ''} after={current} />
    </div>
  );
}
