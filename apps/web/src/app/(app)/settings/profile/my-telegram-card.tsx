'use client';

import { Loader2, Send } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/lib/auth/api';
import { useMyTelegram, useMyTelegramLink, useUnlinkMyTelegram } from '@/lib/telegram/hooks';

/** Conectar el Telegram personal. No sale si el negocio no lo tiene encendido. */
export function MyTelegramCard() {
  const [url, setUrl] = useState<string | null>(null);
  const mine = useMyTelegram(url !== null);
  const link = useMyTelegramLink();
  const unlink = useUnlinkMyTelegram();

  if (!mine.data || (!mine.data.available && !mine.data.linked)) return null;
  const { linked } = mine.data;

  const fail = (err: unknown) =>
    toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido hacer');

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Send className="size-4 text-primary" aria-hidden />
          Avisos en tu Telegram
        </CardTitle>
        <CardDescription>
          Te llegan aunque no tengas la app instalada. Elige abajo cuáles.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {linked ? (
          <>
            <p className="text-muted-foreground">Tu Telegram está conectado.</p>
            <Button
              variant="outline"
              size="sm"
              disabled={unlink.isPending}
              onClick={() =>
                unlink.mutate(undefined, { onSuccess: () => setUrl(null), onError: fail })
              }
            >
              Desconectar
            </Button>
          </>
        ) : url ? (
          <>
            <p className="text-muted-foreground">
              Abre Telegram con este botón y pulsa «Iniciar». El enlace vale 15 minutos.
            </p>
            <Button asChild size="sm">
              <a href={url} target="_blank" rel="noopener noreferrer">
                Abrir Telegram
              </a>
            </Button>
            <p className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Esperando la confirmación…
            </p>
          </>
        ) : (
          <Button
            size="sm"
            disabled={link.isPending}
            onClick={() =>
              link.mutate(undefined, { onSuccess: (r) => setUrl(r.url), onError: fail })
            }
          >
            {link.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
            Conectar Telegram
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
