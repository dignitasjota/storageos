'use client';

import {
  type AdminControllerDto,
  type AdminGatewayDto,
  type AdminGatewaySupportOrderDto,
  GATEWAY_SUPPORT_ORDER_LABELS,
  type AccessOrderStatus,
} from '@storageos/shared';
import { Copy, LifeBuoy, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { errorText } from './gateway-dialogs';

import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useGatewaySupportActions, useGatewaySupportOrders } from '@/lib/admin/gateway-hooks';
import { formatDateTime } from '@/lib/format';

const STATUS: Record<AccessOrderStatus, { label: string; tone: string }> = {
  pending: { label: 'Esperando al gateway', tone: 'text-amber-700 dark:text-amber-300' },
  delivered: { label: 'En marcha', tone: 'text-amber-700 dark:text-amber-300' },
  applied: { label: 'Hecho', tone: 'text-emerald-700 dark:text-emerald-300' },
  failed: { label: 'Falló', tone: 'text-destructive' },
  unconfirmed: { label: 'Sin confirmar', tone: 'text-destructive' },
  expired: { label: 'Caducó (el gateway no la recogió)', tone: 'text-muted-foreground' },
  superseded: { label: 'Sustituida', tone: 'text-muted-foreground' },
};

/**
 * Soporte sin túnel: reiniciar el agente, pedirle los registros y probar una controladora.
 * Las órdenes caducan a los 5 minutos si el gateway no las recoge.
 */
export function GatewaySupport({
  tenantId,
  gateway: g,
  canEdit,
}: {
  tenantId: string;
  gateway: AdminGatewayDto;
  canEdit: boolean;
}) {
  const ask = useConfirm();
  const orders = useGatewaySupportOrders(tenantId, g.id, canEdit && !!g.enrolledAt);
  const { request } = useGatewaySupportActions(tenantId, g.id);
  const [logs, setLogs] = useState<AdminGatewaySupportOrderDto | null>(null);
  if (!canEdit || !g.enrolledAt) return null;

  async function ask_(kind: 'support_restart' | 'support_logs', done: string) {
    if (kind === 'support_restart') {
      const ok = await ask({
        title: `¿Reiniciar el gateway de ${g.facilityName}?`,
        description:
          'El programa se cierra y el sistema lo vuelve a arrancar en unos segundos. Los códigos que ya están en las puertas siguen abriendo.',
        confirmLabel: 'Reiniciar',
        destructive: true,
      });
      if (!ok) return;
    }
    try {
      await request.mutateAsync({ kind });
      toast.success(done);
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  async function probe(c: AdminControllerDto) {
    try {
      await request.mutateAsync({ kind: 'support_probe', controllerId: c.id });
      toast.success(`Probando ${c.name}…`);
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  const list = orders.data ?? [];
  return (
    <div className="mt-2 space-y-2 rounded-md border border-dashed p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1 text-xs font-medium">
          <LifeBuoy className="size-3.5" />
          Soporte
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={request.isPending || !g.isOnline}
          onClick={() => void ask_('support_restart', 'Reinicio pedido.')}
        >
          Reiniciar
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={request.isPending || !g.isOnline}
          onClick={() => void ask_('support_logs', 'Registros pedidos.')}
        >
          Pedir registros
        </Button>
        {g.controllers.map((c) => (
          <Button
            key={c.id}
            size="sm"
            variant="outline"
            disabled={request.isPending || !g.isOnline}
            onClick={() => void probe(c)}
          >
            Probar {c.name}
          </Button>
        ))}
        {!g.isOnline && (
          <span className="text-xs text-muted-foreground">
            El gateway no está conectado: no puede recoger órdenes.
          </span>
        )}
      </div>
      {orders.isLoading && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
      {list.length > 0 && (
        <ul className="space-y-1.5 text-xs">
          {list.slice(0, 6).map((o) => {
            const st = STATUS[o.status];
            return (
              <li key={o.id} className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">
                    {GATEWAY_SUPPORT_ORDER_LABELS[o.kind]}
                    {o.controllerName ? ` · ${o.controllerName}` : ''}
                  </span>
                  <span className={st.tone}>{st.label}</span>
                  <span className="text-muted-foreground">{formatDateTime(o.createdAt)}</span>
                  {o.logs && (
                    <Button
                      size="sm"
                      variant="link"
                      className="h-auto p-0 text-xs"
                      onClick={() => setLogs(o)}
                    >
                      Ver registros
                    </Button>
                  )}
                </div>
                {o.error && <p className="text-destructive">{o.error}</p>}
                {o.detail && (
                  <pre className="whitespace-pre-wrap break-words rounded bg-muted/60 p-2 font-mono">
                    {o.detail}
                  </pre>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {logs && (
        <Dialog open onOpenChange={(v) => !v && setLogs(null)}>
          <DialogContent className="max-w-3xl">
            <DialogHeader>
              <DialogTitle>Registros del gateway de {g.facilityName}</DialogTitle>
              <DialogDescription>
                Pedidos el {formatDateTime(logs.createdAt)}. Sin PIN, contraseñas ni claves; se
                guardan 7 días.
              </DialogDescription>
            </DialogHeader>
            <div className="flex justify-end">
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void navigator.clipboard.writeText(logs.logs ?? '').then(
                    () => toast.success('Copiado.'),
                    () => toast.error('No se pudo copiar.'),
                  )
                }
              >
                <Copy className="size-4" />
                Copiar
              </Button>
            </div>
            <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded bg-muted/60 p-3 font-mono text-xs">
              {logs.logs}
            </pre>
          </DialogContent>
        </Dialog>
      )}
      {list.length === 0 && !orders.isLoading && (
        <Badge variant="outline" className="text-xs font-normal">
          Aún no has pedido nada
        </Badge>
      )}
    </div>
  );
}

/** Aviso y botón para aceptar el certificado nuevo de una controladora (solo superadmin). */
export function CertChangedNotice({
  tenantId,
  gateway: g,
  controller: c,
  canEdit,
}: {
  tenantId: string;
  gateway: AdminGatewayDto;
  controller: AdminControllerDto;
  canEdit: boolean;
}) {
  const ask = useConfirm();
  const { acceptCert } = useGatewaySupportActions(tenantId, g.id);
  if (!c.certChanged || !c.certFingerprint) return null;
  const fingerprint = c.certFingerprint;

  async function accept() {
    const ok = await ask({
      title: `¿Aceptar el certificado nuevo de ${c.name}?`,
      description:
        `Huella sha256 que presenta ahora:\n${fingerprint}\n\n` +
        'Compruébala con el cliente (o en la propia controladora) antes de aceptar: ' +
        'si alguien se hace pasar por ella, el gateway le enviaría las contraseñas. ' +
        'El gateway solo la acepta si sigue viendo esta misma huella.',
      confirmLabel: 'Aceptar este certificado',
      destructive: true,
    });
    if (!ok) return;
    try {
      await acceptCert.mutateAsync({ controllerId: c.id, fingerprint });
      toast.success('Orden enviada: el gateway la aplicará en unos segundos.');
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  return (
    <div className="space-y-1 rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-xs">
      <p className="font-medium text-amber-800 dark:text-amber-200">
        Presenta un certificado distinto del que se fijó la primera vez. El gateway no se conecta
        hasta que se acepte.
      </p>
      <p className="break-all font-mono">{fingerprint}</p>
      {canEdit && (
        <Button
          size="sm"
          variant="outline"
          disabled={acceptCert.isPending}
          onClick={() => void accept()}
        >
          Aceptar el certificado nuevo
        </Button>
      )}
    </div>
  );
}
