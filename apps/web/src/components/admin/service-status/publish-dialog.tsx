'use client';

import {
  SERVICE_STATUS_LABELS,
  serviceStatusBanner,
  type ServiceStatusForm,
} from '@storageos/shared';
import { useState } from 'react';

import { PlatformBannerPreview } from '@/components/layout/platform-banner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

/**
 * Confirmación antes de publicar: qué van a ver, cuántos, y la casilla del
 * correo a los propietarios, que sale desmarcada cada vez.
 */
export function PublishDialog({
  form,
  audience,
  ownerEmailCount,
  offerEmail,
  pending,
  onCancel,
  onConfirm,
}: {
  form: ServiceStatusForm;
  /** «12 tenants» */
  audience: string;
  ownerEmailCount: number;
  /** Solo al abrir una incidencia o al resolverla. */
  offerEmail: boolean;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (emailOwners: boolean) => void;
}) {
  const [emailOwners, setEmailOwners] = useState(false);
  const { status, message, showBanner } = form;
  const preview = status === 'ok' ? null : serviceStatusBanner(status, message);
  const owners = ownerEmailCount === 1 ? '1 propietario' : `${ownerEmailCount} propietarios`;
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {status === 'ok'
              ? '¿Publicar que todo funciona?'
              : `¿Publicar «${SERVICE_STATUS_LABELS[status]}»?`}
          </DialogTitle>
          <DialogDescription>
            {status === 'ok'
              ? 'La incidencia se da por resuelta y el banner se retira. Durante unas horas verán en Soporte que está resuelta.'
              : showBanner
                ? `Lo verán al momento ${audience} en un banner${status === 'incident' ? ' que no se puede cerrar' : ''}, además de en Soporte y en la página pública de estado.`
                : 'Se verá en Soporte y en la página pública de estado, sin banner.'}
          </DialogDescription>
        </DialogHeader>
        {showBanner && preview && (
          <div className="overflow-hidden rounded-md border">
            <PlatformBannerPreview
              banner={{
                ...preview,
                id: 'preview',
                enabled: true,
                endsAt: null,
                updatedAt: new Date(0).toISOString(),
              }}
            />
          </div>
        )}
        {status === 'ok' && message.trim() && (
          <p className="whitespace-pre-wrap break-words rounded-md border px-3 py-2 text-sm">
            {message.trim()}
          </p>
        )}
        {offerEmail && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={emailOwners}
              disabled={ownerEmailCount === 0}
              onChange={(e) => setEmailOwners(e.target.checked)}
            />
            <span>
              Avisar también por correo a {owners}
              <span className="block text-xs text-muted-foreground">
                No se puede deshacer una vez enviado.
              </span>
            </span>
          </label>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancelar
          </Button>
          <Button disabled={pending} onClick={() => onConfirm(offerEmail && emailOwners)}>
            {offerEmail && emailOwners ? 'Publicar y enviar el correo' : 'Publicar'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
