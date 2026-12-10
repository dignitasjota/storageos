'use client';

import {
  PLATFORM_SENDER_CATEGORIES,
  PLATFORM_SENDER_LABELS,
  type PlatformEmailSettingsDto,
  type PlatformSenderCategory,
} from '@storageos/shared';
import { CheckCircle2, Loader2, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useSendTestEmail, useTestEmailStatus } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

const PROVIDER_LABELS: Record<string, string> = { brevo: 'Brevo', resend: 'Resend', smtp: 'SMTP' };

/** Cuánto se espera el aviso de entrega antes de dejar de preguntar. */
const WAIT_MS = 2 * 60_000;

type Sender = 'auth' | 'default' | PlatformSenderCategory;
type Provider = 'auto' | 'brevo' | 'resend';

interface Sent {
  logId: string | null;
  provider: string;
  from: string;
  viaFallback: boolean;
  at: number;
}

/**
 * Correo de prueba eligiendo remitente y proveedor, con seguimiento hasta que
 * el proveedor avisa de que se ha entregado (o rechazado).
 */
export function TestEmailCard({ settings }: { settings: PlatformEmailSettingsDto }) {
  const canEdit = useIsSuperadmin();
  const send = useSendTestEmail();
  const [to, setTo] = useState('');
  const [sender, setSender] = useState<Sender>('auth');
  const [provider, setProvider] = useState<Provider>('auto');
  const [sent, setSent] = useState<Sent | null>(null);
  const providers = (['brevo', 'resend'] as const).filter((p) => settings.configured[p]);

  async function onSubmit() {
    setSent(null);
    try {
      const res = await send.mutateAsync({
        to: to.trim(),
        ...(sender === 'auth' ? {} : { sender }),
        ...(provider === 'auto' ? {} : { provider }),
      });
      setSent({ ...res, at: Date.now() });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Correo de prueba</CardTitle>
        <CardDescription>
          Envía un correo con el remitente y el proveedor que elijas y comprueba que llega.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void onSubmit();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="test-sender">Remitente</Label>
              <Select value={sender} onValueChange={(v) => setSender(v as Sender)}>
                <SelectTrigger id="test-sender">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auth">El de los correos de cuenta</SelectItem>
                  <SelectItem value="default">El común</SelectItem>
                  {PLATFORM_SENDER_CATEGORIES.filter((c) => c !== 'account').map((c) => (
                    <SelectItem key={c} value={c}>
                      {PLATFORM_SENDER_LABELS[c].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {providers.length > 0 && (
              <div className="space-y-1">
                <Label htmlFor="test-provider">Proveedor</Label>
                <Select value={provider} onValueChange={(v) => setProvider(v as Provider)}>
                  <SelectTrigger id="test-provider">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Como un correo normal</SelectItem>
                    {providers.map((p) => (
                      <SelectItem key={p} value={p}>
                        Solo {PROVIDER_LABELS[p]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              type="email"
              required
              aria-label="Dirección a la que enviar la prueba"
              placeholder="tu@email.com"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="sm:max-w-xs"
            />
            <Button type="submit" variant="outline" disabled={send.isPending || !to || !canEdit}>
              {send.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Enviar prueba
            </Button>
          </div>
        </form>
        {sent && <TestProgress key={sent.logId ?? sent.at} sent={sent} />}
      </CardContent>
    </Card>
  );
}

function TestProgress({ sent }: { sent: Sent }) {
  const [expired, setExpired] = useState(false);
  const status = useTestEmailStatus(sent.logId, !expired);
  const data = status.data;
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const provider = PROVIDER_LABELS[sent.provider] ?? sent.provider;
  const delivered = data?.status === 'delivered';
  const rejected = data?.status === 'bounced' || data?.status === 'failed';
  const noEvents = !!data && !data.deliveryEventsConfigured;

  return (
    <div className="space-y-1 rounded-md border p-3 text-sm" role="status" aria-live="polite">
      <p className="flex items-center gap-2">
        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
        {provider} la ha aceptado, desde {sent.from}.
      </p>
      {sent.viaFallback && (
        <p className="text-amber-700 dark:text-amber-400">
          El proveedor principal ha fallado: ha salido por el respaldo.
        </p>
      )}
      {delivered ? (
        <p className="flex items-center gap-2 font-medium">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
          Entregado
        </p>
      ) : rejected ? (
        <p className="flex items-start gap-2 font-medium text-destructive">
          <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
          No se ha entregado{data?.error ? `: ${data.error}` : ''}
        </p>
      ) : noEvents ? (
        <p className="text-muted-foreground">
          {sent.provider === 'smtp'
            ? 'Por SMTP no hay aviso de entrega: comprueba la bandeja.'
            : `Los avisos de entrega de ${provider} no están configurados: comprueba la bandeja.`}
        </p>
      ) : expired || !sent.logId ? (
        <p className="text-muted-foreground">
          Aún no ha llegado el aviso de entrega. Comprueba la bandeja o mira «Correos enviados»
          dentro de un rato.
        </p>
      ) : (
        <p className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
          Esperando a que {provider} confirme la entrega…
        </p>
      )}
    </div>
  );
}
