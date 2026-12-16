'use client';

import { type TenantBrandingResponse } from '@storageos/shared';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError } from '@/lib/auth/api';
import { useHasFeature } from '@/lib/auth/hooks';
import { useUpdateTenantBranding } from '@/lib/branding/hooks';

/**
 * Clave secreta de la API de Measurement Protocol de su Google Analytics: con
 * ella, el primer pago de una reserva hecha desde la web se manda desde el
 * servidor (cuenta aunque el cliente cierre la página o pague por
 * transferencia). Se guarda cifrada y no se vuelve a enseñar. Web Premium.
 */
export function Ga4SecretCard({ branding }: { branding: TenantBrandingResponse }) {
  const webPremium = useHasFeature('web_premium');
  const update = useUpdateTenantBranding();
  const [secret, setSecret] = useState('');
  const configured = branding.ga4ApiSecretConfigured;

  async function save(value: string) {
    try {
      await update.mutateAsync({ ga4ApiSecret: value });
      setSecret('');
      toast.success(value ? 'Clave guardada.' : 'Clave quitada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar la clave.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Pago medido desde el servidor
          {configured &&
            (branding.ga4ServerConversion ? (
              <Badge variant="secondary">Activo</Badge>
            ) : (
              <Badge variant="outline">Clave guardada</Badge>
            ))}
        </CardTitle>
        <CardDescription>
          Con esta clave, el primer pago de una reserva hecha desde tu web llega a Google Analytics
          desde nuestro servidor: cuenta aunque el cliente cierre la página, pague por transferencia
          o en el local. Solo de quien aceptó las cookies de analítica.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!webPremium ? (
          <p className="text-sm text-muted-foreground">
            Incluido en Web Premium.{' '}
            <Link href="/settings/saas-billing" className="underline">
              Ver planes y extras
            </Link>
          </p>
        ) : (
          <>
            <div className="space-y-1">
              <Label htmlFor="ga4-api-secret">
                Clave secreta de la API de Measurement Protocol
              </Label>
              <Input
                id="ga4-api-secret"
                type="password"
                autoComplete="off"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder={
                  configured ? 'Guardada · escribe otra para cambiarla' : 'Pega la clave'
                }
                className="font-mono"
              />
              <p className="text-xs text-muted-foreground">
                En Google Analytics: Administrador → Flujos de datos → tu web → Secretos de la API
                de Measurement Protocol → Crear. Hace falta también el ID de medición de arriba. El
                evento se llama <code>purchase</code> (márcalo como evento clave) y lleva el importe
                sin IVA ni fianza; las devoluciones se mandan como <code>refund</code>.
              </p>
            </div>
            {configured && !branding.ga4ServerConversion && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                Falta el ID de medición de Google Analytics: sin él no se manda nada.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={!secret.trim() || update.isPending}
                onClick={() => void save(secret.trim())}
              >
                Guardar clave
              </Button>
              {configured && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={update.isPending}
                  onClick={() => void save('')}
                >
                  Quitar
                </Button>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
