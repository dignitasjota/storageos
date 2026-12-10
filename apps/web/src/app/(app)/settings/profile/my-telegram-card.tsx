'use client';

import { Loader2, Send } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';
import {
  useExpiringLink,
  useMyTelegram,
  useMyTelegramLink,
  useTestMyTelegram,
  useUnlinkMyTelegram,
} from '@/lib/telegram/hooks';

/** Conectar el Telegram personal. No sale si el negocio no lo tiene encendido. */
export function MyTelegramCard() {
  const { url, expired, set: setUrl } = useExpiringLink();
  const mine = useMyTelegram(url !== null);
  const link = useMyTelegramLink();
  const unlink = useUnlinkMyTelegram();
  const test = useTestMyTelegram();

  if (mine.isError && !mine.data) {
    return (
      <Card>
        <CardContent className="space-y-2 pt-6 text-sm">
          <p className="text-muted-foreground">No se ha podido comprobar tu Telegram.</p>
          <Button variant="outline" size="sm" onClick={() => void mine.refetch()}>
            Reintentar
          </Button>
        </CardContent>
      </Card>
    );
  }
  if (!mine.data || (!mine.data.available && !mine.data.linked)) return null;
  const { linked, chat } = mine.data;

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
            <p className="text-muted-foreground">
              {chat
                ? `Conectado con «${chat.name}» desde el ${formatDate(chat.linkedAt)}.`
                : 'Tu Telegram está conectado.'}{' '}
              Escribe /hoy al bot para ver lo pendiente.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={test.isPending}
                onClick={() =>
                  test.mutate(undefined, {
                    onSuccess: () => toast.success('Prueba enviada a tu Telegram.'),
                    onError: fail,
                  })
                }
              >
                {test.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
                Enviarme una prueba
              </Button>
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
            </div>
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
          <>
            {expired && <p className="text-muted-foreground">El enlace ha caducado. Pide otro.</p>}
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
          </>
        )}
      </CardContent>
    </Card>
  );
}
