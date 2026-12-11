'use client';

import { formatSpainDateTime, type UpdatePlatformSecuritySettingsInput } from '@storageos/shared';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminSecuritySettings, useUpdateAdminSecuritySettings } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

/** Número entero dentro del rango; null si el campo está vacío o no vale. */
function parseInRange(text: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

/**
 * Obligar a la verificación en dos pasos y cada cuánto se repite una alerta.
 * Solo se envía lo que se cambia.
 */
export function TwoFactorPolicyCard() {
  const settings = useAdminSecuritySettings();
  const update = useUpdateAdminSecuritySettings();
  const confirm = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  const [graceText, setGraceText] = useState<string | null>(null);
  const [cooldownText, setCooldownText] = useState<string | null>(null);

  if (settings.isError) {
    return (
      <AdminError
        message="No se pudo cargar la política de acceso."
        onRetry={() => void settings.refetch()}
      />
    );
  }
  if (!settings.data) return null;
  const data = settings.data;
  const required = data.requireAdminTwoFactor;
  const grace = graceText ?? String(data.adminTwoFactorGraceDays);
  const cooldown = cooldownText ?? String(data.alertCooldownMinutes);
  const graceDays = parseInRange(grace, 0, 30);
  const cooldownMinutes = parseInRange(cooldown, 5, 1440);
  const changes: UpdatePlatformSecuritySettingsInput = {
    ...(graceDays !== null && graceDays !== data.adminTwoFactorGraceDays
      ? { adminTwoFactorGraceDays: graceDays }
      : {}),
    ...(cooldownMinutes !== null && cooldownMinutes !== data.alertCooldownMinutes
      ? { alertCooldownMinutes: cooldownMinutes }
      : {}),
  };
  const invalid = graceDays === null || cooldownMinutes === null;
  const names = data.adminsWithoutTwoFactorList.map((a) => a.fullName).join(', ');

  async function send(input: UpdatePlatformSecuritySettingsInput) {
    try {
      await update.mutateAsync(input);
      setGraceText(null);
      setCooldownText(null);
      toast.success('Política guardada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error de la API.');
    }
  }

  async function toggle() {
    if (graceDays === null) return;
    const deadline = formatSpainDateTime(new Date(Date.now() + graceDays * 86_400_000));
    const ok = await confirm({
      title: required ? '¿Dejar de obligar?' : '¿Obligar a todos los super admins?',
      description: required
        ? 'Quien no tenga la verificación en dos pasos podrá volver a usar el panel solo con su contraseña.'
        : `${
            graceDays === 0 ? 'Desde ahora mismo' : `A partir del ${deadline}`
          }, quien no la tenga solo podrá activarla. ${
            names ? `Hoy no la tienen: ${names}.` : 'Hoy la tienen todos.'
          }`,
      confirmLabel: required ? 'Dejar de obligar' : 'Obligar',
      destructive: true,
    });
    if (!ok) return;
    await send({ ...changes, requireAdminTwoFactor: !required });
  }

  async function save() {
    if (required && changes.adminTwoFactorGraceDays !== undefined) {
      const ok = await confirm({
        title: '¿Cambiar el plazo?',
        description: `Quedará en ${changes.adminTwoFactorGraceDays} días desde que se activó la obligación (o desde el alta de cada cuenta).`,
        confirmLabel: 'Cambiar',
      });
      if (!ok) return;
    }
    await send(changes);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Obligar a todos los super admins</CardTitle>
        <CardDescription>
          {required
            ? `Obligatoria desde el ${formatSpainDateTime(data.adminTwoFactorRequiredSince)}${
                data.adminTwoFactorDeadline
                  ? `; el plazo termina el ${formatSpainDateTime(data.adminTwoFactorDeadline)}`
                  : ''
              }.`
            : 'Ahora mismo no es obligatoria.'}{' '}
          Pasado el plazo, quien no tenga la verificación en dos pasos solo podrá activarla.{' '}
          {data.adminsWithoutTwoFactor === 0 ? 'La tienen todos.' : `No la tienen: ${names}.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="grace-days">Días de plazo (0 a 30)</Label>
          <Input
            id="grace-days"
            inputMode="numeric"
            className="w-28"
            disabled={!isSuperadmin}
            aria-invalid={graceDays === null}
            value={grace}
            onChange={(e) => setGraceText(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="cooldown">Repetir una alerta cada (minutos)</Label>
          <Input
            id="cooldown"
            inputMode="numeric"
            className="w-28"
            disabled={!isSuperadmin}
            aria-invalid={cooldownMinutes === null}
            value={cooldown}
            onChange={(e) => setCooldownText(e.target.value)}
          />
        </div>
        <Button
          variant={required ? 'outline' : 'default'}
          disabled={!isSuperadmin || update.isPending || invalid}
          onClick={() => void toggle()}
        >
          {required ? 'Dejar de obligar' : 'Obligar'}
        </Button>
        <Button
          variant="outline"
          disabled={
            !isSuperadmin || update.isPending || invalid || Object.keys(changes).length === 0
          }
          onClick={() => void save()}
        >
          Guardar
        </Button>
        {invalid && (
          <p className="w-full text-sm text-destructive">
            Escribe los días (0 a 30) y los minutos (5 a 1440).
          </p>
        )}
      </CardContent>
    </Card>
  );
}
