'use client';

import { CalendarClock, CalendarX, Eye, EyeOff, Loader2, Plus, Trash2, Upload } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';

import { SettingsHeader } from '../settings-header';

import { BlogPostDialog } from './blog-post-dialog';
import { BlogSettingsCard } from './blog-settings-card';

import type { BlogPostDto, BlogPostStatsDto } from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { SectionError } from '@/components/dashboard/section-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/lib/auth/api';
import { useMe } from '@/lib/auth/hooks';
import { useBlogPosts, useBlogStats, useDeleteBlogPost, useUpdateBlogPost } from '@/lib/blog/hooks';
import { formatZonedDateTime } from '@/lib/promo-landings/dates';

export default function BlogSettingsPage() {
  const ask = useConfirm();
  const posts = useBlogPosts();
  const me = useMe();
  const timeZone = me.data?.tenant.timezone ?? 'Europe/Madrid';
  const update = useUpdateBlogPost();
  const remove = useDeleteBlogPost();
  const [statsDays, setStatsDays] = useState<30 | 90>(30);
  const stats = useBlogStats(statsDays);
  const statsBy = new Map((stats.data?.posts ?? []).map((s) => [s.postId, s]));

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<BlogPostDto | undefined>(undefined);
  // Cada apertura monta el diálogo de cero, también al volver a abrir la misma
  // entrada (si no, conservaba lo de la vez anterior y al guardar lo pisaba).
  const [openCount, setOpenCount] = useState(0);

  function openCreate() {
    setEditing(undefined);
    setOpenCount((n) => n + 1);
    setDialogOpen(true);
  }

  function openEdit(post: BlogPostDto) {
    setEditing(post);
    setOpenCount((n) => n + 1);
    setDialogOpen(true);
  }

  async function togglePublish(post: BlogPostDto) {
    try {
      await update.mutateAsync({ id: post.id, input: { isPublished: !post.isPublished } });
      toast.success(post.isPublished ? 'Entrada despublicada.' : 'Entrada publicada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  async function cancelSchedule(post: BlogPostDto) {
    if (
      !(await ask({
        title: '¿Cancelar la publicación programada?',
        description: `«${post.title}» se quedará en borrador.`,
        confirmLabel: 'Cancelar la programación',
      }))
    )
      return;
    try {
      await update.mutateAsync({ id: post.id, input: { publishAt: null } });
      toast.success('Programación cancelada. La entrada sigue en borrador.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  async function onDelete(post: BlogPostDto) {
    if (
      !(await ask({ title: `¿Borrar «${post.title}»? No se puede deshacer.`, destructive: true }))
    )
      return;
    try {
      await remove.mutateAsync(post.id);
      toast.success('Entrada borrada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  return (
    <div className="max-w-3xl space-y-6">
      <SettingsHeader
        title="Blog"
        description="Entradas de tu blog en la web pública: ayudan a que te encuentren en Google. Incluido en Web Premium."
      />
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle>Blog ({posts.data?.length ?? 0})</CardTitle>
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline">
              <Link href="/settings/blog/import">
                <Upload className="mr-1 h-4 w-4" />
                Importar
              </Link>
            </Button>
            <Button onClick={openCreate}>
              <Plus className="mr-1 h-4 w-4" />
              Nueva entrada
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <p className="mb-4 text-sm text-muted-foreground">
            Publica contenido en la web pública para mejorar tu posicionamiento SEO. Las entradas
            publicadas aparecen en <span className="font-mono">/blog</span> de tu web.
          </p>
          <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>Lo que trae cada entrada en los últimos</span>
            <div className="flex gap-1" role="group" aria-label="Periodo">
              {([30, 90] as const).map((d) => (
                <Button
                  key={d}
                  type="button"
                  size="sm"
                  variant={statsDays === d ? 'default' : 'outline'}
                  className="h-7 px-2 text-xs"
                  aria-pressed={statsDays === d}
                  onClick={() => setStatsDays(d)}
                >
                  {d} días
                </Button>
              ))}
            </div>
          </div>
          {posts.isLoading ? (
            <div className="flex justify-center py-6">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : posts.isError ? (
            <SectionError onRetry={() => void posts.refetch()} />
          ) : (posts.data?.length ?? 0) === 0 ? (
            <p className="py-4 text-sm text-muted-foreground">
              Aún no hay entradas. Crea la primera para empezar a atraer tráfico orgánico.
            </p>
          ) : (
            <ul className="divide-y">
              {posts.data!.map((post) => (
                <BlogRow
                  key={post.id}
                  post={post}
                  onEdit={() => openEdit(post)}
                  onTogglePublish={() => togglePublish(post)}
                  onCancelSchedule={() => void cancelSchedule(post)}
                  onDelete={() => onDelete(post)}
                  timeZone={timeZone}
                  busy={update.isPending || remove.isPending}
                  stats={statsBy.get(post.id) ?? null}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <BlogSettingsCard />

      <BlogPostDialog
        key={`${editing?.id ?? 'new'}-${openCount}`}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        post={editing}
      />
    </div>
  );
}

function BlogRow({
  post,
  onEdit,
  onTogglePublish,
  onCancelSchedule,
  onDelete,
  timeZone,
  busy,
  stats,
}: {
  post: BlogPostDto;
  onEdit: () => void;
  onTogglePublish: () => void;
  onCancelSchedule: () => void;
  onDelete: () => void;
  timeZone: string;
  busy: boolean;
  stats: BlogPostStatsDto | null;
}) {
  const scheduled = !post.isPublished && !!post.publishAt;
  return (
    <li className="flex items-start gap-3 py-3">
      <div className="min-w-0 flex-1 cursor-pointer" onClick={onEdit}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium hover:underline">{post.title}</span>
          {post.isPublished ? (
            <Badge>Publicada</Badge>
          ) : scheduled ? (
            <Badge variant="outline" className="gap-1 whitespace-normal">
              <CalendarClock className="size-3" />
              Programada para el {formatZonedDateTime(post.publishAt, timeZone)}
            </Badge>
          ) : (
            <Badge variant="secondary">Borrador</Badge>
          )}
        </div>
        <p className="text-xs text-muted-foreground">/blog/{post.slug}</p>
        {post.excerpt && (
          <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{post.excerpt}</p>
        )}
        {stats && post.isPublished && (
          <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {(
              [
                ['Visitas', stats.views],
                ['Clics en botones', stats.ctaClicks],
                ['Contactos', stats.contacts],
                ['Reservas', stats.bookings],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="flex gap-1">
                <dt>{label}:</dt>
                <dd className="font-medium text-foreground">{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      <div className="flex items-center gap-1">
        {scheduled && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onCancelSchedule}
            disabled={busy}
            aria-label="Cancelar la publicación programada"
            title="Cancelar la publicación programada"
          >
            <CalendarX className="size-4" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          onClick={onTogglePublish}
          disabled={busy}
          aria-label={post.isPublished ? 'Despublicar' : scheduled ? 'Publicar ahora' : 'Publicar'}
          title={post.isPublished ? 'Despublicar' : scheduled ? 'Publicar ahora' : 'Publicar'}
        >
          {post.isPublished ? <Eye className="size-4" /> : <EyeOff className="size-4" />}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={onDelete}
          disabled={busy}
          aria-label="Borrar"
          title="Borrar"
        >
          <Trash2 className="size-4 text-muted-foreground" />
        </Button>
      </div>
    </li>
  );
}
