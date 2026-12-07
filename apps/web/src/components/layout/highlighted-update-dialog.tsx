'use client';

import { productUpdateHref } from '@storageos/shared';
import { Sparkles } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';

import { MarkdownView } from '@/components/public/markdown-view';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { getImpersonation } from '@/lib/auth/impersonation';
import { PLANS_HREF, useRouteAccess } from '@/lib/navigation/route-access';
import {
  trackProductUpdateEvent,
  useDismissHighlightedUpdate,
  useHighlightedProductUpdate,
  useProductUpdatesUnread,
} from '@/lib/product-updates/hooks';

/**
 * Aviso al entrar al panel con la novedad destacada reciente aún sin ver (una
 * vez por usuario, en cualquier dispositivo: el servidor recuerda que la
 * cerró). El servidor solo la da si se publicó hace pocos días, después del
 * alta del usuario o de la última vez que abrió «Novedades», y no la ha
 * cerrado; al cerrarla sale la siguiente destacada, si queda otra.
 */
export function HighlightedUpdateDialog() {
  const unread = useProductUpdatesUnread();
  const highlighted = useHighlightedProductUpdate((unread.data?.count ?? 0) > 0);
  const access = useRouteAccess();
  const dismissMutation = useDismissHighlightedUpdate();
  // Las cerradas en esta pestaña (en una sesión de soporte el servidor no las
  // recuerda, pero tampoco deben volver a salir mientras dura).
  const [closed, setClosed] = useState<string[]>([]);

  const update =
    highlighted.data && !closed.includes(highlighted.data.id) ? highlighted.data : null;
  if (!update) return null;

  const dismiss = () => {
    setClosed((c) => [...c, update.id]);
    if (!getImpersonation()) dismissMutation.mutate(update.id);
  };

  // «Probarlo» solo si puede abrir la página y su plan la incluye; si le falta
  // la función, a los planes (si puede verlos); si no, a la lista de novedades.
  const link = update.link ? access(update.link) : null;
  const featureMissing =
    (update.feature && update.featureIncluded === false) || !!link?.missingFeature;
  const action =
    update.link && link?.allowed && !featureMissing
      ? { href: update.link, label: 'Probarlo', kind: 'view' as const }
      : featureMissing && access(PLANS_HREF).allowed
        ? { href: PLANS_HREF, label: 'Ver planes y extras', kind: 'plans' as const }
        : { href: productUpdateHref(update.id), label: 'Ver novedades', kind: null };

  return (
    <Dialog open onOpenChange={(v) => !v && dismiss()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="size-5 text-primary" />
            {update.title}
          </DialogTitle>
        </DialogHeader>
        {update.imageUrl && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={update.imageUrl} alt="" className="w-full rounded-md border" />
        )}
        <MarkdownView content={update.body} />
        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={dismiss}>
            Cerrar
          </Button>
          <Button
            asChild
            onClick={() => {
              if (action.kind) trackProductUpdateEvent(update.id, action.kind);
              dismiss();
            }}
          >
            <Link href={action.href}>{action.label}</Link>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
