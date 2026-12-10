'use client';

import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { ApiError } from '@/lib/auth/api';
import {
  useExpiringLink,
  useTelegramGroupLink,
  useTelegramSettings,
  useUnlinkTelegramGroup,
  useUpdateTelegramGroup,
  useUpdateTelegramSettings,
} from '@/lib/telegram/hooks';

const fail = (err: unknown) =>
  toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido guardar');

export default function TelegramSettingsPage() {
  const { url: groupUrl, expired, set: setGroupUrl } = useExpiringLink();
  const settings = useTelegramSettings(groupUrl !== null);
  const update = useUpdateTelegramSettings();
  const groupLink = useTelegramGroupLink();
  const groupPrefs = useUpdateTelegramGroup();
  const unlinkGroup = useUnlinkTelegramGroup();

  const data = settings.data;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Avisos por Telegram</h1>
        <p className="text-sm text-muted-foreground">
          Reservas, mensajes, bajas e impagos al momento, sin necesidad de instalar la app.
        </p>
      </div>

      {settings.isLoading ? (
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      ) : !data ? (
        <div className="space-y-2 text-sm">
          <p className="text-muted-foreground">
            No se han podido cargar los ajustes. Solo el propietario puede verlos.
          </p>
          <Button variant="outline" size="sm" onClick={() => void settings.refetch()}>
            Reintentar
          </Button>
        </div>
      ) : (
        <div className="max-w-2xl space-y-6">
          {!data.available && (
            <p className="rounded-md border p-3 text-sm text-muted-foreground">
              Los avisos por Telegram aún no están disponibles.
            </p>
          )}

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">En tu negocio</CardTitle>
              <CardDescription>
                Telegram es un servicio externo: lo que envíes pasa por sus servidores.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 text-sm">
              <label className="flex cursor-pointer items-start gap-3">
                <Checkbox
                  checked={data.enabled}
                  disabled={update.isPending || (!data.available && !data.enabled)}
                  onCheckedChange={(on) =>
                    update.mutate({ enabled: on === true }, { onError: fail })
                  }
                  className="mt-0.5"
                />
                <span>
                  <span className="block font-medium">Enviar avisos por Telegram</span>
                  <span className="block text-muted-foreground">
                    Al apagarlo no sale nada; las conexiones se conservan.
                  </span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-3">
                <Checkbox
                  checked={data.detail}
                  disabled={update.isPending}
                  onCheckedChange={(on) =>
                    update.mutate({ detail: on === true }, { onError: fail })
                  }
                  className="mt-0.5"
                />
                <span>
                  <span className="block font-medium">Incluir los detalles en el mensaje</span>
                  <span className="block text-muted-foreground">
                    Nombres, importes y trasteros. Sin marcar, solo dice de qué va («Mensaje de un
                    inquilino») y lleva el enlace al panel.
                  </span>
                </span>
              </label>
            </CardContent>
          </Card>

          {data.enabled && (
            <>
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">Grupo del equipo</CardTitle>
                  <CardDescription>
                    Todos los del grupo ven lo que llegue a él, sean cuales sean sus permisos y sus
                    locales. Si alguien escribe /hoy, el bot contesta con lo pendiente de los avisos
                    marcados.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4 text-sm">
                  {data.group ? (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p>
                          Conectado a <strong>{data.group.title}</strong>
                        </p>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={unlinkGroup.isPending}
                          onClick={() =>
                            unlinkGroup.mutate(undefined, {
                              onSuccess: () => setGroupUrl(null),
                              onError: fail,
                            })
                          }
                        >
                          Desconectar el grupo
                        </Button>
                      </div>
                      <ul className="divide-y">
                        {data.group.prefs.map((g) => (
                          <li key={g.key}>
                            <label className="flex cursor-pointer items-start gap-3 py-3">
                              <Checkbox
                                checked={g.telegram}
                                disabled={groupPrefs.isPending}
                                onCheckedChange={(on) =>
                                  groupPrefs.mutate(
                                    { group: g.key, on: on === true },
                                    { onError: fail },
                                  )
                                }
                                className="mt-0.5"
                              />
                              <span>
                                <span className="block font-medium">{g.label}</span>
                                <span className="block text-muted-foreground">{g.description}</span>
                              </span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : groupUrl ? (
                    <>
                      <p className="text-muted-foreground">
                        Crea antes el grupo en Telegram. Abre este enlace, elige el grupo y pulsa
                        «Iniciar». Vale 15 minutos.
                      </p>
                      <Button asChild size="sm">
                        <a href={groupUrl} target="_blank" rel="noopener noreferrer">
                          Abrir Telegram
                        </a>
                      </Button>
                      <p className="flex items-center gap-2 text-muted-foreground">
                        <Loader2 className="size-4 animate-spin" /> Esperando la confirmación…
                      </p>
                    </>
                  ) : (
                    <>
                      {expired && (
                        <p className="text-muted-foreground">El enlace ha caducado. Pide otro.</p>
                      )}
                      <Button
                        size="sm"
                        disabled={groupLink.isPending}
                        onClick={() =>
                          groupLink.mutate(undefined, {
                            onSuccess: (r) => setGroupUrl(r.url),
                            onError: fail,
                          })
                        }
                      >
                        Conectar un grupo
                      </Button>
                    </>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">Tu equipo</CardTitle>
                  <CardDescription>
                    Cada persona conecta su Telegram en su Perfil → Avisos y elige qué recibe.
                  </CardDescription>
                </CardHeader>
                <CardContent className="text-sm">
                  <ul className="divide-y">
                    {data.members.map((m) => (
                      <li key={m.userId} className="flex justify-between gap-3 py-2">
                        <span>{m.name}</span>
                        <span className={m.linked ? 'font-medium' : 'text-muted-foreground'}>
                          {m.linked ? 'Conectado' : 'Sin conectar'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            </>
          )}
        </div>
      )}
    </div>
  );
}
