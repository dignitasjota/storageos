'use client';

import { FileText, Loader2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { PendingLegalVersionDto } from '@storageos/shared';

import { DiffView } from '@/components/legal/diff-view';
import { MarkdownView } from '@/components/public/markdown-view';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ApiError } from '@/lib/auth/api';
import { useMe } from '@/lib/auth/hooks';
import { useAcceptLegal, usePendingLegal, usePendingLegalText } from '@/lib/platform/hooks';

/** Avisos que quien no puede aceptar ha cerrado en este navegador. */
const DISMISSED_KEY = 'storageos.legal-notice-dismissed';

function readDismissed(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Aviso de que hay que leer y aceptar los términos o la privacidad de
 * TrasterOS. El propietario abre el texto exacto de esa versión y lo acepta
 * (queda registrado); los demás usuarios pueden leerlo y cerrar el aviso.
 */
export function LegalAcceptanceBanner() {
  const { data: me } = useMe();
  const pending = usePendingLegal();
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [reading, setReading] = useState<PendingLegalVersionDto | null>(null);
  useEffect(() => setDismissed(readDismissed()), []);

  const isOwner = me?.user.role === 'owner';
  const items = (pending.data ?? []).filter((v) => isOwner || !dismissed.includes(v.id));
  if (items.length === 0) return null;

  function dismiss(id: string) {
    const next = [...readDismissed(), id].slice(-20);
    setDismissed(next);
    try {
      localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
    } catch {
      /* sin localStorage: vale para esta visita */
    }
  }

  return (
    <div className="space-y-2 border-b border-sky-200 bg-sky-50 px-4 py-2 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-100">
      {items.map((v) => (
        <div key={v.id} className="flex flex-wrap items-center gap-2">
          <FileText className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">
            {v.initial ? 'Falta aceptar ' : 'Hemos actualizado '}
            <span className="font-medium">{v.title}</span>.{' '}
            {!isOwner && 'El propietario de la cuenta tiene que aceptarlo.'}
          </span>
          <Button size="sm" className="h-7" onClick={() => setReading(v)}>
            {isOwner ? 'Leer y aceptar' : 'Leer'}
          </Button>
          {!isOwner && (
            <Button
              size="sm"
              variant="ghost"
              className="size-7 p-0"
              aria-label="Cerrar aviso"
              onClick={() => dismiss(v.id)}
            >
              <X className="size-4" />
            </Button>
          )}
        </div>
      ))}
      {reading && (
        <LegalDialog version={reading} canAccept={isOwner} onClose={() => setReading(null)} />
      )}
    </div>
  );
}

const longDate = (iso: string) =>
  new Date(iso).toLocaleDateString('es-ES', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Madrid',
  });

function LegalDialog({
  version,
  canAccept,
  onClose,
}: {
  version: PendingLegalVersionDto;
  canAccept: boolean;
  onClose: () => void;
}) {
  const text = usePendingLegalText(version.id);
  const accept = useAcceptLegal();
  const previous = text.data?.previous ?? null;
  const [full, setFull] = useState(false);
  const showChanges = !!previous && !full;

  async function onAccept() {
    try {
      await accept.mutateAsync(version.id);
      toast.success('Aceptado. Gracias.');
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo aceptar.');
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[85vh] max-w-2xl flex-col">
        <DialogHeader>
          <DialogTitle>{text.data?.title ?? version.title}</DialogTitle>
          <DialogDescription>Versión del {longDate(version.createdAt)}.</DialogDescription>
        </DialogHeader>
        {previous && (
          <div className="space-y-1">
            <div className="flex flex-wrap gap-1">
              <Button
                size="sm"
                variant={full ? 'outline' : 'default'}
                onClick={() => setFull(false)}
              >
                Qué ha cambiado
              </Button>
              <Button
                size="sm"
                variant={full ? 'default' : 'outline'}
                onClick={() => setFull(true)}
              >
                Texto completo
              </Button>
            </div>
            {showChanges && (
              <p className="text-xs text-muted-foreground">
                {previous.basis === 'accepted'
                  ? `Comparado con el que aceptaste el ${longDate(previous.acceptedAt)}.`
                  : `Comparado con el publicado cuando te diste de alta, el ${longDate(previous.acceptedAt)}.`}{' '}
                En rojo lo que se quita y en verde lo nuevo.
              </p>
            )}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto rounded-md border p-4">
          {text.data ? (
            showChanges ? (
              <DiffView
                before={previous.content}
                after={text.data.content}
                onlyChanges
                className="text-sm"
              />
            ) : (
              <MarkdownView content={text.data.content} />
            )
          ) : text.isError ? (
            <div className="space-y-2 text-sm">
              <p>No se ha podido cargar el texto.</p>
              <Button size="sm" variant="outline" onClick={() => void text.refetch()}>
                Reintentar
              </Button>
            </div>
          ) : (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          )}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={onClose}>
            Cerrar
          </Button>
          {canAccept && (
            <Button disabled={!text.data || accept.isPending} onClick={() => void onAccept()}>
              He leído y acepto
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
