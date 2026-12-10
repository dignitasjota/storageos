'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { AdminTelegramSettingsDto } from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { adminApiFetch } from '@/lib/admin/api';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

const KEY = ['admin', 'telegram'];

/** El bot de Telegram con el que se envían los avisos a todos los negocios. */
export default function AdminTelegramPage() {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [token, setToken] = useState('');
  const settings = useQuery({
    queryKey: KEY,
    queryFn: () => adminApiFetch<AdminTelegramSettingsDto>('/admin/telegram'),
  });
  const save = useMutation({
    mutationFn: (botToken: string) =>
      adminApiFetch<AdminTelegramSettingsDto>('/admin/telegram', {
        method: 'PUT',
        json: { botToken },
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(KEY, data);
      setToken('');
      toast.success(data.configured ? 'Bot guardado' : 'Bot quitado');
    },
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido guardar'),
  });
  const data = settings.data;

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Bot de Telegram</h1>
        <p className="text-sm text-muted-foreground">
          Envía los avisos a los negocios que tienen «Avisos por Telegram».
        </p>
      </div>
      {settings.isLoading ? (
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      ) : !data ? (
        <Button variant="outline" size="sm" onClick={() => void settings.refetch()}>
          No se ha podido cargar. Reintentar
        </Button>
      ) : (
        <Card className="max-w-2xl">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              {data.configured ? `@${data.botUsername}` : 'Sin bot configurado'}
            </CardTitle>
            <CardDescription>
              En Telegram, habla con @BotFather, escribe /newbot y pega aquí el token que te dé.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            {data.webhookError && (
              <p className="rounded-md border border-destructive p-3 text-destructive">
                Telegram no ha aceptado la dirección {data.webhookUrl}: {data.webhookError}. Vuelve
                a guardar el token cuando esté resuelto.
              </p>
            )}
            <div className="space-y-1">
              <Label htmlFor="bot-token">
                {data.configured ? 'Cambiar el token' : 'Token del bot'}
              </Label>
              <Input
                id="bot-token"
                type="password"
                autoComplete="off"
                value={token}
                disabled={!canEdit}
                onChange={(e) => setToken(e.target.value)}
                placeholder="123456789:AA…"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={!canEdit || !token.trim() || save.isPending}
                onClick={async () => {
                  if (data.configured) {
                    const ok = await confirm({
                      title:
                        '¿Cambiar el token? Si es de otro bot, todos los negocios tendrán que volver a conectar su Telegram.',
                      destructive: true,
                    });
                    if (!ok) return;
                  }
                  save.mutate(token.trim());
                }}
              >
                Guardar
              </Button>
              {data.configured && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!canEdit || save.isPending}
                  onClick={async () => {
                    const ok = await confirm({
                      title: '¿Quitar el bot? Dejarán de salir todos los avisos.',
                      destructive: true,
                    });
                    if (ok) save.mutate('');
                  }}
                >
                  Quitar el bot
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
