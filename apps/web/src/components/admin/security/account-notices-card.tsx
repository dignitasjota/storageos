'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import type { AccountNoticePrefsDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { adminApiFetch } from '@/lib/admin/api';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

const KEY = ['admin', 'account-notices'];
const PATH = '/admin/auth/account-notices';

/**
 * Qué avisos llegan sobre la cuenta. Los de su seguridad van siempre; el de las
 * acciones delicadas del resto del equipo lo enciende cada superadmin.
 */
export function AccountNoticesCard() {
  const isSuperadmin = useIsSuperadmin();
  const client = useQueryClient();
  const prefs = useQuery({
    queryKey: KEY,
    queryFn: () => adminApiFetch<AccountNoticePrefsDto>(PATH),
    enabled: isSuperadmin,
  });
  const update = useMutation({
    mutationFn: (delicateActions: boolean) =>
      adminApiFetch<AccountNoticePrefsDto>(PATH, { method: 'PUT', json: { delicateActions } }),
    onSuccess: (data) => {
      client.setQueryData(KEY, data);
      toast.success(data.delicateActions ? 'Aviso activado.' : 'Aviso desactivado.');
    },
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido guardar.'),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Avisos de tu cuenta</CardTitle>
        <CardDescription>
          Te avisamos en la campana, en el móvil y por correo cuando alguien entra desde un
          dispositivo o una IP nuevos, cambia tu contraseña o tu verificación en dos pasos, usa un
          código de recuperación o cambia tu acceso. Estos avisos no se pueden desactivar.
        </CardDescription>
      </CardHeader>
      {isSuperadmin && (
        <CardContent>
          {prefs.isError ? (
            <AdminError
              message="No se pudo cargar tu preferencia."
              onRetry={() => void prefs.refetch()}
            />
          ) : (
            <label className="flex items-start gap-3 text-sm">
              <Checkbox
                className="mt-0.5"
                checked={prefs.data?.delicateActions ?? false}
                disabled={!prefs.data || update.isPending}
                onCheckedChange={(v) => update.mutate(v === true)}
              />
              <span>
                <span className="font-medium">
                  Avisarme de las acciones delicadas de otras personas
                </span>
                <span className="block text-muted-foreground">
                  Anonimizar o vaciar un negocio, crear o cambiar el rol de una cuenta del panel,
                  quitar una verificación en dos pasos y descargar datos.
                </span>
              </span>
            </label>
          )}
        </CardContent>
      )}
    </Card>
  );
}
