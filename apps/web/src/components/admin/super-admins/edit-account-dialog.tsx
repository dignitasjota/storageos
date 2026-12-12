'use client';

import { UpdateSuperAdminSchema, type SuperAdminDto } from '@storageos/shared';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';

import { toastEmailResult } from '@/components/admin/super-admins/account-actions';
import { EmailTypoHint } from '@/components/email-typo-hint';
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
import { useUpdateSuperAdmin } from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';

/**
 * Nombre y email de una cuenta. Cambiar el email pide la contraseña propia y no
 * se aplica hasta que lo confirman desde la dirección nueva.
 */
export function EditAccountDialog({
  admin,
  emailLocked,
  onClose,
}: {
  admin: SuperAdminDto;
  /** La cuenta propietaria de otra persona. */
  emailLocked: boolean;
  onClose: () => void;
}) {
  const update = useUpdateSuperAdmin();
  const [fullName, setFullName] = useState(admin.fullName);
  const [email, setEmail] = useState(admin.email);
  const [password, setPassword] = useState('');
  const emailChanges = !emailLocked && email.trim().toLowerCase() !== admin.email;

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = UpdateSuperAdminSchema.safeParse({
      fullName,
      ...(emailChanges ? { email, actorPassword: password } : {}),
    });
    if (!parsed.success) {
      toast.error('Revisa el nombre (mínimo 2 letras) y el email.');
      return;
    }
    try {
      const result = await update.mutateAsync({ id: admin.id, ...parsed.data });
      if (!emailChanges) toast.success('Datos guardados.');
      else if (result.pendingEmail) {
        if (result.emailSent) {
          toast.success(
            `Hemos enviado a ${result.pendingEmail} el enlace para confirmarlo. Hasta entonces sigue el email anterior.`,
            { duration: 10_000 },
          );
        } else {
          toast.warning(
            `El correo de confirmación no ha salido${result.emailError ? `: ${result.emailError}` : ''}. Guarda otra vez para reenviarlo.`,
            { duration: 10_000 },
          );
        }
      } else toastEmailResult('Datos guardados.', result);
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido guardar.');
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-md overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Editar la cuenta</DialogTitle>
          <DialogDescription>
            {emailLocked
              ? 'Es la cuenta propietaria: el email solo lo puede cambiar quien la tiene.'
              : admin.invitation
                ? 'Aún no ha aceptado la invitación: al cambiar el email se la enviamos a la dirección nueva.'
                : 'El email nuevo no vale hasta que se confirme desde esa dirección. Avisamos también a la actual.'}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="edit-name">Nombre completo</Label>
            <Input id="edit-name" value={fullName} onChange={(e) => setFullName(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="edit-email">Email</Label>
            <Input
              id="edit-email"
              type="email"
              value={email}
              disabled={emailLocked}
              onChange={(e) => setEmail(e.target.value)}
            />
            {!emailLocked && <EmailTypoHint value={email} onAccept={setEmail} />}
            {admin.pendingEmail && (
              <p className="break-all text-xs text-muted-foreground">
                Pendiente de confirmar: {admin.pendingEmail}
              </p>
            )}
          </div>
          {emailChanges && (
            <div className="space-y-1">
              <Label htmlFor="edit-actor-password">Tu contraseña, para cambiar el email</Label>
              <Input
                id="edit-actor-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          )}
          <DialogFooter>
            <Button type="submit" disabled={update.isPending || (emailChanges && !password)}>
              Guardar
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
