'use client';

import {
  successStoryCheckOf,
  successStoryPath,
  successStoryPublishIssues,
  type SuccessStoryDto,
} from '@storageos/shared';
import { ExternalLink, Eye, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';

import { useSuccessStoryPreview } from './preview';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  useAdminSuccessStories,
  useCreateSuccessStory,
  useDeleteSuccessStory,
} from '@/lib/admin/success-stories-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';

const SITE = (process.env.NEXT_PUBLIC_SITE_URL ?? 'https://trasteros.pro').replace(/\/$/, '');

/** Panel admin → Casos de éxito: los casos de trasteros.pro/casos-de-exito. */
export default function AdminSuccessStoriesPage() {
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const stories = useAdminSuccessStories();
  const remove = useDeleteSuccessStory();
  const preview = useSuccessStoryPreview();
  const [creating, setCreating] = useState(false);

  async function onDelete(s: SuccessStoryDto) {
    if (
      !(await confirm({
        title: `¿Borrar el caso «${s.name}»?`,
        description: 'Se borran también sus imágenes. No se puede deshacer.',
        confirmLabel: 'Borrar',
        destructive: true,
      }))
    )
      return;
    try {
      await remove.mutateAsync(s.id);
      toast.success('Caso borrado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo borrar.');
    }
  }

  if (stories.isError) return <AdminError onRetry={() => void stories.refetch()} />;

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Casos de éxito</h1>
          <p className="text-sm text-muted-foreground">
            Cómo trabajan los clientes con TrasterOS, en trasteros.pro/casos-de-exito. Solo se ven
            los publicados; el listado no existe hasta que haya uno.
          </p>
        </div>
        <Button size="sm" onClick={() => setCreating(true)} disabled={!canEdit}>
          <Plus className="mr-1 size-4" />
          Nuevo caso
        </Button>
      </div>

      {stories.isLoading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : (stories.data ?? []).length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            Aún no hay casos. Crea el primero con «Nuevo caso».
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3">
          {(stories.data ?? []).map((s) => {
            const { errors } = successStoryPublishIssues(successStoryCheckOf(s));
            const active = s.blocks.filter((b) => b.enabled).length;
            return (
              <Card key={s.id}>
                <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/admin/success-stories/${s.id}`}
                        className="font-semibold hover:underline"
                      >
                        {s.name}
                      </Link>
                      {s.isPublished ? (
                        <Badge>Publicado</Badge>
                      ) : (
                        <Badge variant="secondary">Borrador</Badge>
                      )}
                      {!s.isPublished && errors.length > 0 && (
                        <Badge
                          variant="outline"
                          className="border-amber-500 text-amber-700 dark:text-amber-300"
                        >
                          {errors.length === 1
                            ? '1 cosa por resolver'
                            : `${errors.length} cosas por resolver`}
                        </Badge>
                      )}
                    </div>
                    <p className="mt-1 truncate text-xs text-muted-foreground">
                      {successStoryPath(s.slug)} · {active} de {s.blocks.length} bloques activos ·{' '}
                      {s.publishedAt
                        ? `publicado el ${formatDate(s.publishedAt)}`
                        : `creado el ${formatDate(s.createdAt)}`}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button asChild size="sm" variant="outline">
                      <Link href={`/admin/success-stories/${s.id}`}>
                        <Pencil className="mr-1 size-4" />
                        {canEdit ? 'Editar' : 'Ver'}
                      </Link>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={preview.pending}
                      onClick={() => void preview.open(s.id)}
                    >
                      <Eye className="mr-1 size-4" />
                      Vista previa
                    </Button>
                    {s.isPublished && (
                      <Button asChild size="sm" variant="ghost">
                        <a
                          href={`${SITE}${successStoryPath(s.slug)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <ExternalLink className="mr-1 size-4" />
                          Ver en la web
                        </a>
                      </Button>
                    )}
                    {canEdit && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Borrar ${s.name}`}
                        onClick={() => void onDelete(s)}
                      >
                        <Trash2 className="size-4 text-destructive" />
                      </Button>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
      <CreateDialog open={creating} onOpenChange={setCreating} />
    </div>
  );
}

function CreateDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const create = useCreateSuccessStory();
  const [name, setName] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    try {
      const story = await create.mutateAsync({ name: name.trim() });
      onOpenChange(false);
      setName('');
      router.push(`/admin/success-stories/${story.id}`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo crear el caso.');
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={(e) => void onSubmit(e)}>
          <DialogHeader>
            <DialogTitle>Nuevo caso de éxito</DialogTitle>
            <DialogDescription>
              Empieza con el nombre del cliente. El caso se crea en borrador con los siete bloques
              apagados para que los rellenes.
            </DialogDescription>
          </DialogHeader>
          <div className="my-4 space-y-1">
            <Label htmlFor="new-story-name">Nombre del cliente</Label>
            <Input
              id="new-story-name"
              required
              maxLength={120}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancelar
            </Button>
            <Button type="submit" disabled={create.isPending || !name.trim()}>
              {create.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
              Crear caso
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
