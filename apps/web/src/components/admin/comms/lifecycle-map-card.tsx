'use client';

import { Loader2 } from 'lucide-react';
import Link from 'next/link';

import type { LifecycleMapEntryDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useLifecycleMap } from '@/lib/admin/comms-hooks';
import { formatDateTime } from '@/lib/format';

function state(e: LifecycleMapEntryDto) {
  if (e.enabled === null)
    return <span className="text-xs text-muted-foreground">{e.switchNote}</span>;
  return e.enabled ? (
    <Badge variant="secondary">Encendido</Badge>
  ) : (
    <Badge variant="outline">Apagado</Badge>
  );
}

/** Todo lo que la plataforma manda sola a los tenants: cuándo, a quién, si está encendido y dónde se cambia. */
export function LifecycleMapCard({ onEdit }: { onEdit: (code: string) => void }) {
  const map = useLifecycleMap();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Qué sale solo</CardTitle>
        <CardDescription>
          Cada correo automático a los tenants, con su interruptor real, cuándo salió por última vez
          y dónde se cambia su texto.
          {map.data && !map.data.lifecycleEnabled && (
            <strong className="block text-amber-700 dark:text-amber-300">
              El interruptor general está apagado: no sale ninguno de los de ciclo de vida.
            </strong>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {map.isError ? (
          <AdminError message="No se pudo cargar el mapa." onRetry={() => void map.refetch()} />
        ) : map.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">Correo</th>
                  <th className="py-2 pr-3 font-medium">Cuándo y a quién</th>
                  <th className="py-2 pr-3 font-medium">Estado</th>
                  <th className="py-2 pr-3 font-medium">Última vez</th>
                  <th className="py-2 pr-3 text-right font-medium">30 días</th>
                  <th className="py-2 font-medium">Texto</th>
                </tr>
              </thead>
              <tbody>
                {map.data?.entries.map((e) => (
                  <tr key={e.key} className="border-b align-top last:border-0">
                    <td className="py-2 pr-3 font-medium">{e.label}</td>
                    <td className="py-2 pr-3 text-xs text-muted-foreground">
                      {e.when}
                      <br />
                      {e.recipients}
                    </td>
                    <td className="py-2 pr-3">{state(e)}</td>
                    <td className="py-2 pr-3 text-xs">
                      {e.lastSentAt ? formatDateTime(e.lastSentAt) : 'Nunca'}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">{e.sent30d}</td>
                    <td className="py-2 text-xs">
                      {e.editor === 'here' && e.templateCode ? (
                        <button
                          type="button"
                          className="text-primary hover:underline"
                          onClick={() => onEdit(e.templateCode!)}
                        >
                          Editar aquí
                        </button>
                      ) : e.editHref ? (
                        <Link href={e.editHref} className="text-primary hover:underline">
                          Se cambia en otra pantalla
                        </Link>
                      ) : (
                        <span className="text-muted-foreground">Texto fijo</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
