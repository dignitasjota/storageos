'use client';

import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';

import type { CreateSecurityBlockInput } from '@storageos/shared';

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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useCreateSecurityBlock } from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';

const DURATIONS = [
  { value: '1', label: '1 hora' },
  { value: '24', label: '24 horas' },
  { value: '168', label: '7 días' },
  { value: '720', label: '30 días' },
  { value: 'forever', label: 'Sin fecha de fin' },
];

export interface BlockTarget {
  kind: 'ip' | 'email';
  value: string;
}

/** Confirmar un bloqueo: cuánto dura y por qué. Nunca de un solo clic. */
export function BlockDialog({ target, onClose }: { target: BlockTarget; onClose: () => void }) {
  const create = useCreateSecurityBlock();
  const confirm = useConfirm();
  const [duration, setDuration] = useState('24');
  const [reason, setReason] = useState('Intentos de entrar sospechosos');

  async function send(input: CreateSecurityBlockInput): Promise<void> {
    try {
      await create.mutateAsync(input);
      toast.success(`${input.value} bloqueado.`);
      onClose();
    } catch (err) {
      if (!(err instanceof ApiError)) {
        toast.error('No hemos podido conectar con el servidor.');
        return;
      }
      const code = err.body.code;
      if (code === 'block_would_shorten' || code === 'ip_used_by_super_admin') {
        const ok = await confirm({
          title: code === 'block_would_shorten' ? '¿Acortar el bloqueo?' : '¿Bloquear esa IP?',
          description:
            code === 'block_would_shorten'
              ? `${err.body.message} Si sigues, durará lo que has elegido ahora.`
              : `${err.body.message} Quien esté conectado desde ella se quedará fuera.`,
          confirmLabel: 'Sí, bloquear',
          destructive: true,
        });
        if (!ok) return;
        await send({
          ...input,
          ...(code === 'block_would_shorten' ? { replace: true } : { confirmAdminIp: true }),
        });
        return;
      }
      toast.error(err.body.message || 'Revisa el valor.');
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void send({
      kind: target.kind,
      value: target.value,
      ...(duration === 'forever' ? {} : { expiresInHours: Number(duration) }),
      reason: reason.trim(),
    });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="break-all">Bloquear {target.value}</DialogTitle>
          <DialogDescription>
            {target.kind === 'email'
              ? 'Se cierran sus sesiones y no podrá entrar (ni al panel ni al área de clientes), recuperar la contraseña ni registrarse. A quien lo intente le saldrá el mismo error que con una contraseña mala.'
              : 'Desde esa IP no se podrá entrar, renovar la sesión, recuperar una contraseña ni registrarse.'}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={onSubmit}>
          <div className="space-y-1">
            <Label htmlFor="block-duration">Duración</Label>
            <Select value={duration} onValueChange={setDuration}>
              <SelectTrigger id="block-duration">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DURATIONS.map((d) => (
                  <SelectItem key={d.value} value={d.value}>
                    {d.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="block-reason">Motivo (queda en el historial)</Label>
            <Input
              id="block-reason"
              required
              maxLength={300}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancelar
            </Button>
            <Button
              type="submit"
              variant="destructive"
              disabled={create.isPending || !reason.trim()}
            >
              Bloquear
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
