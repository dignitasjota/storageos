'use client';

import {
  legalDiff,
  legalDiffCount,
  type LegalDiffPart,
  type PlatformBlogPostDto,
  type PlatformBlogVersionDto,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  usePlatformBlogVersion,
  usePlatformBlogVersions,
  useRestorePlatformBlogVersion,
} from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime, formatNumber } from '@/lib/format';

/** Por encima de esto comparar palabra a palabra se atasca: se enseña el texto entero. */
const MAX_DIFF_LINES = 1500;
const MAX_DIFF_LINE_LENGTH = 6000;

/** Versiones anteriores de una entrada: ver qué ha cambiado y volver a una. */
export function PlatformBlogVersionsDialog({
  post,
  canEdit,
  dirty,
  onRestored,
  onClose,
}: {
  post: PlatformBlogPostDto;
  canEdit: boolean;
  /** Hay cambios sin guardar en el editor (restaurar los descarta). */
  dirty: boolean;
  onRestored: (post: PlatformBlogPostDto) => void;
  onClose: () => void;
}) {
  const ask = useConfirm();
  const versions = usePlatformBlogVersions(post.id);
  const [selected, setSelected] = useState<string | null>(null);
  const version = usePlatformBlogVersion(post.id, selected);
  const restore = useRestorePlatformBlogVersion();

  async function onRestore(v: PlatformBlogVersionDto) {
    const ok = await ask({
      title: '¿Volver a esta versión?',
      description: [
        `El texto, el título y los datos para Google vuelven a como estaban el ${formatDateTime(v.savedAt)}.`,
        post.isPublished ? 'La entrada está publicada: se verá así en la web al momento.' : '',
        'Lo de ahora queda guardado en el historial.',
        dirty ? 'Los cambios que no has guardado se pierden.' : '',
      ]
        .filter(Boolean)
        .join(' '),
      confirmLabel: 'Restaurar',
    });
    if (!ok) return;
    try {
      onRestored(
        await restore.mutateAsync({
          postId: post.id,
          versionId: v.id,
          expectedUpdatedAt: post.updatedAt,
        }),
      );
      toast.success('Versión restaurada.');
      onClose();
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.body.code === 'blog_post_changed'
          ? 'La entrada ha cambiado. Cierra el editor y ábrela otra vez.'
          : err instanceof ApiError
            ? err.body.message
            : 'No se pudo restaurar.',
      );
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-4xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Historial de versiones</DialogTitle>
          <DialogDescription>
            Cada vez que se guarda un cambio se conserva cómo estaba antes (las 30 últimas).
          </DialogDescription>
        </DialogHeader>
        {versions.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : versions.isError ? (
          <p role="alert" className="text-sm text-destructive">
            No se ha podido cargar el historial.{' '}
            <button type="button" className="underline" onClick={() => void versions.refetch()}>
              Reintentar
            </button>
          </p>
        ) : (versions.data ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Todavía no hay versiones anteriores: aparecen al guardar cambios.
          </p>
        ) : (
          <div className="grid gap-4 md:grid-cols-[14rem_1fr]">
            <ul className="max-h-48 space-y-1 overflow-y-auto md:max-h-[60vh]">
              {(versions.data ?? []).map((v) => (
                <li key={v.id}>
                  <button
                    type="button"
                    aria-pressed={selected === v.id}
                    onClick={() => setSelected(v.id)}
                    className={`w-full rounded-md border p-2 text-left text-sm ${selected === v.id ? 'border-primary bg-primary/5' : 'hover:bg-muted/50'}`}
                  >
                    <span className="block font-medium">{formatDateTime(v.savedAt)}</span>
                    <span className="block truncate text-xs text-muted-foreground">{v.title}</span>
                    <span className="block text-xs text-muted-foreground">
                      {formatNumber(v.characters, 0)} caracteres
                      {v.wasPublished ? ' · publicada' : ' · borrador'}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="min-w-0 space-y-3">
              {!selected ? (
                <p className="text-sm text-muted-foreground">
                  Elige una versión para compararla con la de ahora.
                </p>
              ) : version.isLoading ? (
                <Loader2 className="size-5 animate-spin text-muted-foreground" />
              ) : !version.data ? (
                <p role="alert" className="text-sm text-destructive">
                  No se ha podido abrir esa versión.
                </p>
              ) : (
                <>
                  <VersionComparison version={version.data} post={post} />
                  <Button
                    size="sm"
                    disabled={!canEdit || restore.isPending}
                    onClick={() => void onRestore(version.data)}
                  >
                    {restore.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
                    Restaurar esta versión
                  </Button>
                </>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Todo lo que se compara, un apartado por línea. */
function asText(p: {
  title: string;
  excerpt: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  coverImageAlt: string | null;
  authorName: string | null;
  categories: string[];
  contentMarkdown: string;
}): string {
  return [
    `Título: ${p.title}`,
    `Entradilla: ${p.excerpt ?? '—'}`,
    `Título para Google: ${p.seoTitle ?? '—'}`,
    `Descripción para Google: ${p.seoDescription ?? '—'}`,
    `Texto de la portada: ${p.coverImageAlt ?? '—'}`,
    `Autor: ${p.authorName ?? '—'}`,
    `Categorías: ${p.categories.join(', ') || '—'}`,
    p.contentMarkdown,
  ].join('\n');
}

function tooBig(text: string): boolean {
  const lines = text.split('\n');
  return lines.length > MAX_DIFF_LINES || lines.some((l) => l.length > MAX_DIFF_LINE_LENGTH);
}

function VersionComparison({
  version,
  post,
}: {
  version: PlatformBlogVersionDto;
  post: PlatformBlogPostDto;
}) {
  const before = asText(version);
  const after = asText(post);
  const lines = useMemo(
    () => (tooBig(before) || tooBig(after) ? null : legalDiff(before, after)),
    [before, after],
  );

  if (!lines) {
    return (
      <>
        <p className="text-xs text-muted-foreground">
          Es demasiado larga para compararla línea a línea. Así estaba:
        </p>
        <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded-md border p-3 text-xs">
          {before}
        </pre>
      </>
    );
  }
  const changes = legalDiffCount(lines);
  return (
    <>
      <p className="text-xs text-muted-foreground">
        {changes === 0
          ? 'El texto es igual al de ahora.'
          : `${changes} ${changes === 1 ? 'párrafo distinto' : 'párrafos distintos'}. Tachado en rojo, lo de esta versión; en verde, lo de ahora.`}
      </p>
      <div className="max-h-[50vh] space-y-1 overflow-y-auto break-words rounded-md border p-3 text-sm">
        {lines.map((l, i) => {
          if (l.type === 'edit') {
            return (
              <div key={i} className="space-y-1">
                <Paragraph parts={l.before ?? []} kind="del" />
                <Paragraph parts={l.after ?? []} kind="add" />
              </div>
            );
          }
          return (
            <p
              key={i}
              className={
                l.type === 'del'
                  ? 'bg-red-100 line-through dark:bg-red-950'
                  : l.type === 'add'
                    ? 'bg-emerald-100 dark:bg-emerald-950'
                    : 'text-muted-foreground'
              }
            >
              {l.text}
            </p>
          );
        })}
      </div>
    </>
  );
}

function Paragraph({ parts, kind }: { parts: LegalDiffPart[]; kind: 'del' | 'add' }) {
  const mark =
    kind === 'del'
      ? 'bg-red-100 line-through dark:bg-red-950'
      : 'bg-emerald-100 dark:bg-emerald-950';
  return (
    <p>
      {parts.map((p, i) => (
        <span key={i} className={p.changed ? mark : undefined}>
          {p.text}
        </span>
      ))}
    </p>
  );
}
