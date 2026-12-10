'use client';

import { type MyNoticePrefsDto, type NoticeGroup } from '@storageos/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { ApiError, apiFetch } from '@/lib/auth/api';

const KEY = ['me', 'notification-prefs'];

/** Qué avisos llegan al móvil u ordenador; cada usuario elige los suyos. */
export function NoticePrefsCard() {
  const queryClient = useQueryClient();
  const prefs = useQuery({
    queryKey: KEY,
    queryFn: () => apiFetch<MyNoticePrefsDto>('/me/notification-prefs'),
  });
  const update = useMutation({
    mutationFn: ({ group, on }: { group: NoticeGroup; on: boolean }) =>
      apiFetch<MyNoticePrefsDto>('/me/notification-prefs', {
        method: 'PATCH',
        json: { push: { [group]: on } },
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
          Lo que marques te llega a los dispositivos donde tengas los avisos activados. La campana
          del panel lo sigue mostrando todo.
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
              <li key={g.key}>
                <label className="flex cursor-pointer items-start gap-3 py-3">
                  <Checkbox
                    checked={g.push}
                    disabled={update.isPending}
                    onCheckedChange={(on) => update.mutate({ group: g.key, on: on === true })}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block font-medium">{g.label}</span>
                    <span className="block text-muted-foreground">{g.description}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
