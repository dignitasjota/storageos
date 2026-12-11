'use client';

import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';

import type { SuperAdminEmailResultDto } from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  useDeleteSuperAdmin,
  useResendSuperAdminInvitation,
  useResetSuperAdminTwoFactor,
  useSetSuperAdminActive,
} from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';

interface Account {
  id: string;
  fullName: string;
  email: string;
}

const errorMessage = (err: unknown) => (err instanceof ApiError ? err.body.message : 'Error');

/** Dice si el correo ha salido: la acción se ha hecho en los dos casos. */
export function toastEmailResult(done: string, result: SuperAdminEmailResultDto) {
  if (result.emailSent) toast.success(`${done} Le hemos enviado el enlace por correo.`);
  else {
    toast.warning(
      `${done} Pero el correo no ha salido${result.emailError ? `: ${result.emailError}` : ''}. Reenvíalo desde la lista.`,
      { duration: 10_000 },
    );
  }
}

/** Reactivar, reenviar la invitación y cancelarla o borrar, con su confirmación. */
export function useAccountActions(onDone?: () => void) {
  const confirm = useConfirm();
  const setActive = useSetSuperAdminActive();
  const resend = useResendSuperAdminInvitation();
  const remove = useDeleteSuperAdmin();

  return {
    pending: setActive.isPending || resend.isPending || remove.isPending,

    async reactivate(account: Account) {
      const ok = await confirm({
        title: `Reactivar a ${account.fullName}`,
        description: `Volverá a tener acceso. Su contraseña anterior deja de valer: le enviamos a ${account.email} un enlace para elegir otra.`,
        confirmLabel: 'Reactivar',
      });
      if (!ok) return;
      try {
        const result = await setActive.mutateAsync({ id: account.id, isActive: true });
        toastEmailResult('Cuenta reactivada.', result);
        onDone?.();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },

    async resendInvitation(account: Account) {
      try {
        const result = await resend.mutateAsync(account.id);
        toastEmailResult(`Invitación renovada para ${account.email}.`, result);
        onDone?.();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },

    async remove(account: Account, invited: boolean) {
      const ok = await confirm({
        title: invited
          ? `Cancelar la invitación de ${account.fullName}`
          : `Borrar la cuenta de ${account.fullName}`,
        description: invited
          ? 'El enlace deja de valer y la cuenta se borra. Podrás volver a invitar a esa dirección.'
          : 'Nunca se ha usado. Se borra y la dirección queda libre.',
        confirmLabel: invited ? 'Cancelar la invitación' : 'Borrar',
        destructive: true,
      });
      if (!ok) return;
      try {
        await remove.mutateAsync(account.id);
        toast.success(invited ? 'Invitación cancelada.' : 'Cuenta borrada.');
        onDone?.();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
  };
}

/** Quitar la verificación en dos pasos a otra persona (pide tu contraseña). */
export function ResetTwoFactorDialog({
  account,
  onClose,
  onDone,
}: {
  account: Account;
  onClose: () => void;
  onDone?: () => void;
}) {
  const reset = useResetSuperAdminTwoFactor();
  const [password, setPassword] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      await reset.mutateAsync({ id: account.id, password });
      toast.success('Verificación en dos pasos restablecida. Ya puede entrar con su contraseña.');
      onDone?.();
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Restablecer la verificación en dos pasos</DialogTitle>
          <DialogDescription>
            Para cuando {account.fullName} ha perdido el móvil y los códigos. Se le quita, se
            cierran sus sesiones y se le avisa; tendrá que activarla de nuevo. Asegúrate de que te
            lo pide esa persona.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="own-password">Tu contraseña</Label>
            <Input
              id="own-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancelar
            </Button>
            <Button type="submit" variant="destructive" disabled={!password || reset.isPending}>
              Restablecer
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
