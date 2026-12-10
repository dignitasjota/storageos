'use client';

import { type MyNoticePrefsDto, type NoticeChannel, type NoticeGroup } from '@storageos/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { ApiError, apiFetch } from '@/lib/auth/api';
import { useMyTelegram } from '@/lib/telegram/hooks';

const KEY = ['me', 'notification-prefs'];

const CHANNEL_LABELS: Record<NoticeChannel, string> = { push: 'Móvil', telegram: 'Telegram' };

/** Qué avisos llegan al móvil y a Telegram; cada usuario elige los suyos. */
export function NoticePrefsCard() {
  const queryClient = useQueryClient();
  const prefs = useQuery({
    queryKey: KEY,
    queryFn: () => apiFetch<MyNoticePrefsDto>('/me/notification-prefs'),
  });
  const telegram = useMyTelegram();
  const channels: NoticeChannel[] = telegram.data?.linked ? ['push', 'telegram'] : ['push'];
  const update = useMutation({
    mutationFn: ({
      channel,
      group,
      on,
    }: {
      channel: NoticeChannel;
      group: NoticeGroup;
      on: boolean;
    }) =>
      apiFetch<MyNoticePrefsDto>('/me/notification-prefs', {
        method: 'PATCH',
        json: { [channel]: { [group]: on } },
      }),
    onSuccess: (data) => queryClient.setQueryData(KEY, data),
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido guardar'),
  });

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Qué avisos quieres recibir</CardTitle>
        <CardDescription>
          Lo que marques te llega a los dispositivos donde tengas los avisos activados y, si lo
          conectas, a tu Telegram. La campana del panel lo sigue mostrando todo.
        </CardDescription>
      </CardHeader>
      <CardContent className="text-sm">
        {prefs.isLoading ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        ) : !prefs.data ? (
          <div className="space-y-2">
            <p className="text-muted-foreground">No se han podido cargar tus avisos.</p>
            <Button variant="outline" size="sm" onClick={() => void prefs.refetch()}>
              Reintentar
            </Button>
          </div>
        ) : (
          <ul className="divide-y">
            {prefs.data.groups.map((g) => (
              <li
                key={g.key}
                className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-3"
              >
                <div className="min-w-0 flex-1 basis-48">
                  <p className="font-medium">{g.label}</p>
                  <p className="text-muted-foreground">{g.description}</p>
                </div>
                <div className="flex shrink-0 gap-4">
                  {channels.map((channel) => (
                    <label key={channel} className="flex cursor-pointer items-center gap-2 py-1">
                      <Checkbox
                        checked={g[channel]}
                        disabled={update.isPending}
                        onCheckedChange={(on) =>
                          update.mutate({ channel, group: g.key, on: on === true })
                        }
                        aria-label={`${g.label} por ${CHANNEL_LABELS[channel]}`}
                      />
                      <span>{CHANNEL_LABELS[channel]}</span>
                    </label>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
