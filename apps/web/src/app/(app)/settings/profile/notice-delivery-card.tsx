'use client';

import { type MyNoticePrefsDto, type NoticeDelivery } from '@storageos/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { ApiError, apiFetch } from '@/lib/auth/api';

const KEY = ['me', 'notification-prefs'];

/** Cuándo suenan los avisos: agrupados y horas de silencio. */
export function NoticeDeliveryCard() {
  const queryClient = useQueryClient();
  const prefs = useQuery({
    queryKey: KEY,
    queryFn: () => apiFetch<MyNoticePrefsDto>('/me/notification-prefs'),
  });
  const save = useMutation({
    mutationFn: (delivery: Partial<NoticeDelivery>) =>
      apiFetch<MyNoticePrefsDto>('/me/notification-prefs', {
        method: 'PATCH',
        json: { delivery },
      }),
    onSuccess: (data) => queryClient.setQueryData(KEY, data),
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido guardar'),
  });

  const delivery = prefs.data?.delivery;
  const [hours, setHours] = useState<{ from: string; to: string } | null>(null);
  useEffect(() => {
    if (delivery) setHours({ from: delivery.quiet.from, to: delivery.quiet.to });
  }, [delivery?.quiet.from, delivery?.quiet.to]); // eslint-disable-line react-hooks/exhaustive-deps

  // Los errores de carga ya los enseña la tarjeta de qué avisos.
  if (!delivery || !hours) return null;
  const hoursChanged = hours.from !== delivery.quiet.from || hours.to !== delivery.quiet.to;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Cuándo quieres que suenen</CardTitle>
        <CardDescription>
          Vale para el móvil y para tu Telegram. Las alarmas de cámaras y puertas llegan siempre al
          momento.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <label className="flex cursor-pointer items-start gap-3">
          <Checkbox
            checked={delivery.grouping}
            disabled={save.isPending}
            onCheckedChange={(on) => save.mutate({ grouping: on === true })}
            className="mt-0.5"
          />
          <span>
            <span className="block font-medium">Agrupar los avisos seguidos</span>
            <span className="block text-muted-foreground">
              El primero llega al momento; los de los diez minutos siguientes, juntos en uno.
            </span>
          </span>
        </label>
        <label className="flex cursor-pointer items-start gap-3">
          <Checkbox
            checked={delivery.quiet.enabled}
            disabled={save.isPending}
            onCheckedChange={(on) => save.mutate({ quiet: { ...hours, enabled: on === true } })}
            className="mt-0.5"
          />
          <span>
            <span className="block font-medium">Horas de silencio</span>
            <span className="block text-muted-foreground">
              No suena nada; al terminar te llega un resumen.
            </span>
          </span>
        </label>
        {delivery.quiet.enabled && (
          <div className="flex flex-wrap items-center gap-2 pl-7">
            <span>De</span>
            <Input
              type="time"
              aria-label="Silencio desde"
              className="w-32"
              value={hours.from}
              onChange={(e) => setHours({ ...hours, from: e.target.value })}
            />
            <span>a</span>
            <Input
              type="time"
              aria-label="Silencio hasta"
              className="w-32"
              value={hours.to}
              onChange={(e) => setHours({ ...hours, to: e.target.value })}
            />
            {hoursChanged && (
              <Button
                size="sm"
                disabled={save.isPending || !hours.from || !hours.to}
                onClick={() => save.mutate({ quiet: { ...hours, enabled: true } })}
              >
                Guardar
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
