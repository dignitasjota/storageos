'use client';

import {
  PLATFORM_EMAIL_KIND_INFO,
  PLATFORM_EMAIL_KINDS,
  BREVO_UNBLOCK_LABELS,
  PLATFORM_SENDER_CATEGORIES,
  PLATFORM_SENDER_LABELS,
  PLATFORM_SENDER_PARENT,
  renderSenderName,
  RESEND_SUPPRESSION_NOTE,
  type PlatformEmailKind,
  type PlatformSenderCategory,
} from '@storageos/shared';
import { CheckCircle2, ChevronDown, Loader2, Trash2, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  usePlatformDomainStatus,
  useRefreshEmailDomains,
  useEmailUsage,
  usePlatformSenders,
  useUpdatePlatformSenders,
  useAdminEmailSettings,
  useDeleteBrevoDomain,
  useEmailSuppressions,
  useRemoveEmailSuppression,
  useSendTestEmail,
  useUnusedBrevoDomains,
  useUpdateEmailSettings,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const DOMAIN_STATUS: Record<string, { label: string; ok: boolean }> = {
  authenticated: { label: 'autenticado', ok: true },
  pending: { label: 'pendiente de verificar los DNS', ok: false },
  missing: { label: 'no está dado de alta', ok: false },
  no_key: { label: '', ok: true },
  error: { label: 'no se pudo comprobar', ok: false },
};

const PROVIDER_LABELS: Record<string, string> = {
  brevo: 'Brevo',
  resend: 'Resend',
  smtp: 'SMTP',
};

type Choice = 'env' | 'brevo' | 'resend';

export default function AdminEmailPage() {
  // Guardar y la prueba son del superadmin (el API da 403 al soporte).
  const canEdit = useIsSuperadmin();
  const settings = useAdminEmailSettings();
  const { data, isLoading } = settings;
  const platformDomain = usePlatformDomainStatus();
  const refreshDomains = useRefreshEmailDomains();
  const update = useUpdateEmailSettings();
  const sendTest = useSendTestEmail();

  const [choice, setChoice] = useState<Choice>('env');
  const [fallback, setFallback] = useState(true);
  const [testTo, setTestTo] = useState('');

  // Solo cuando cambia lo guardado: `data` trae también el «último aviso
  // recibido», que cambia cada minuto y pisaba una elección sin guardar.
  const savedProvider = data?.provider;
  const savedFallback = data?.fallbackEnabled;
  useEffect(() => {
    if (savedProvider !== undefined) setChoice(savedProvider ?? 'env');
    if (savedFallback !== undefined) setFallback(savedFallback);
  }, [savedProvider, savedFallback]);

  async function onSave() {
    try {
      await update.mutateAsync({
        provider: choice === 'env' ? null : choice,
        fallbackEnabled: fallback,
      });
      toast.success('Ajustes de correo guardados. Se aplican en menos de un minuto.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  async function onTest() {
    try {
      const res = await sendTest.mutateAsync(testTo.trim());
      const provider = PROVIDER_LABELS[res.provider] ?? res.provider;
      if (res.viaFallback) {
        toast.warning(
          `El proveedor principal ha fallado: la prueba ha salido por ${provider}, desde ${res.from}.`,
        );
      } else {
        toast.success(
          `${provider} ha aceptado la prueba, desde ${res.from}. Comprueba que llega a la bandeja.`,
        );
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  if (settings.isError && !data) {
    return (
      <div className="px-4 py-4 sm:px-6 sm:py-6">
        <AdminError onRetry={() => void settings.refetch()} />
      </div>
    );
  }

  if (isLoading || !data) {
    return (
      <div className="flex justify-center px-4 py-10">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Correo saliente</h1>
        <p className="text-sm text-muted-foreground">
          Con qué proveedor salen los correos de la plataforma (recuperar contraseña, avisos,
          correos de los tenants a sus inquilinos…). Remitente: {data.fromAddress}
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Proveedores</CardTitle>
          <CardDescription>
            Las claves se configuran en Portainer (<code>BREVO_API_KEY</code>,{' '}
            <code>RESEND_API_KEY</code>). El dominio del remitente debe estar autenticado en cada
            proveedor que uses.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {(['brevo', 'resend'] as const).map((p) => (
            <div
              key={p}
              className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2"
            >
              <div className="min-w-0">
                <span className="font-medium">{PROVIDER_LABELS[p]}</span>
                {data.configured[p] &&
                  platformDomain.data?.map((d) => (
                    <DomainLine key={d.domain} domain={d.domain} status={d[p]} />
                  ))}
                {data.configured[p] && platformDomain.isError && (
                  <p className="text-xs text-destructive">
                    No se pudo comprobar el dominio del remitente.
                  </p>
                )}
              </div>
              {data.configured[p] ? (
                <Badge variant="secondary" className="gap-1">
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" /> Configurado
                </Badge>
              ) : (
                <Badge variant="outline" className="gap-1 text-muted-foreground">
                  <XCircle className="h-3.5 w-3.5" /> Sin clave
                </Badge>
              )}
            </div>
          ))}
          {platformDomain.data
            ?.filter((d) => d.brevo !== 'authenticated' && d.brevoRecords.length > 0)
            .map((d) => (
              <DnsRecords key={d.domain} domain={d.domain} records={d.brevoRecords} />
            ))}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <p className="text-sm">
              Orden de envío ahora mismo:{' '}
              <strong>{data.effectiveOrder.map((p) => PROVIDER_LABELS[p] ?? p).join(' → ')}</strong>
            </p>
            <Button
              size="sm"
              variant="ghost"
              disabled={refreshDomains.isPending}
              onClick={() => refreshDomains.mutate()}
              title="El estado de los dominios se guarda 5 minutos"
            >
              {refreshDomains.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Comprobar ahora
            </Button>
          </div>
        </CardContent>
      </Card>

      <EmailUsageCard />

      <PlatformSendersCard />

      <Card>
        <CardHeader>
          <CardTitle>Proveedor principal</CardTitle>
          <CardDescription>
            Si eliges uno sin clave configurada se usará el otro disponible.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="max-w-xs space-y-1.5">
            <Label htmlFor="email-provider">Enviar con</Label>
            <Select value={choice} onValueChange={(v) => setChoice(v as Choice)}>
              <SelectTrigger id="email-provider">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="brevo">Brevo</SelectItem>
                <SelectItem value="resend">Resend</SelectItem>
                <SelectItem value="env">
                  Según la variable ({PROVIDER_LABELS[data.envProvider] ?? data.envProvider})
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-start gap-2">
            <Checkbox
              id="email-fallback"
              checked={fallback}
              onCheckedChange={(v) => setFallback(v === true)}
            />
            <Label htmlFor="email-fallback" className="font-normal leading-snug">
              Si falla el principal (p. ej. cupo diario agotado), reintentar con el otro
            </Label>
          </div>
          <Button onClick={onSave} disabled={update.isPending || !canEdit}>
            {update.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Guardar
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Correo de prueba</CardTitle>
          <CardDescription>
            Envía un correo con la configuración actual y el remitente de los correos de cuenta.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col gap-2 sm:flex-row"
            onSubmit={(e) => {
              e.preventDefault();
              void onTest();
            }}
          >
            <Input
              type="email"
              required
              placeholder="tu@email.com"
              value={testTo}
              onChange={(e) => setTestTo(e.target.value)}
              className="sm:max-w-xs"
            />
            <Button
              type="submit"
              variant="outline"
              disabled={sendTest.isPending || !testTo || !canEdit}
            >
              {sendTest.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Enviar prueba
            </Button>
          </form>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Avisos de entrega</CardTitle>
          <CardDescription>
            Brevo y Resend aceptan un correo y pueden rechazarlo o rebotarlo después. Con este aviso
            configurado, Comunicaciones muestra si se entregó o rebotó y el tenant recibe un aviso;
            los rechazos de correos de la plataforma te llegan a ti.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <WebhookRow
            name="Brevo"
            configured={data.deliveryWebhooks.brevo.configured}
            lastEventAt={data.deliveryWebhooks.brevo.lastEventAt}
            url={`${data.deliveryWebhooks.brevo.url}?token=<EMAIL_WEBHOOK_TOKEN>`}
            hint="Transactional → Settings → Webhook. Eventos: Delivered, Soft bounce, Hard bounce, Invalid email, Blocked, Error y Spam. Variable: EMAIL_WEBHOOK_TOKEN (pon un valor aleatorio largo y úsalo en la URL)."
          />
          <WebhookRow
            name="Resend"
            configured={data.deliveryWebhooks.resend.configured}
            lastEventAt={data.deliveryWebhooks.resend.lastEventAt}
            url={data.deliveryWebhooks.resend.url}
            hint="Webhooks → Add endpoint. Eventos: email.delivered, email.bounced, email.failed, email.complained y email.suppressed. Variable: RESEND_WEBHOOK_SECRET con su «Signing secret»."
          />
        </CardContent>
      </Card>
      <UnusedBrevoDomainsCard />
      <EmailSuppressionsCard />
    </div>
  );
}

function EmailSuppressionsCard() {
  const confirm = useConfirm();
  // Solo el superadmin quita bloqueos (el API da 403 al soporte).
  const canEdit = useIsSuperadmin();
  // `?suppression=` (desde «Direcciones con problemas») busca esa dirección.
  const [search, setSearch] = useState(() =>
    typeof window === 'undefined'
      ? ''
      : (new URLSearchParams(window.location.search).get('suppression') ?? ''),
  );
  const [query, setQuery] = useState(search.trim());
  const suppressions = useEmailSuppressions(query);
  const { data, isLoading } = suppressions;
  const items = data?.pages.flatMap((p) => p.items) ?? [];
  const remove = useRemoveEmailSuppression();

  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  async function onRemove(id: string, email: string) {
    if (
      !(await confirm({
        title: `¿Quitar ${email} de la lista? Volverá a recibir correos.`,
        destructive: true,
      }))
    )
      return;
    try {
      const res = await remove.mutateAsync(id);
      // Un bloqueo total se quita también en Brevo: se dice qué pasó allí.
      const item = items.find((s) => s.id === id);
      toast.success(
        item?.tenantId === null
          ? `${email} desbloqueada. ${BREVO_UNBLOCK_LABELS[res.brevo]}`
          : `${email} desbloqueada.`,
      );
      if (item?.tenantId === null && item.provider === 'resend') {
        toast.warning(RESEND_SUPPRESSION_NOTE, { duration: 10_000 });
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  return (
    <Card id="bloqueadas">
      <CardHeader>
        <CardTitle>Direcciones bloqueadas</CardTitle>
        <CardDescription>
          Se añaden solas con los avisos de Brevo y Resend. Un rebote permanente bloquea la
          dirección para todos los tenants (no existe); una queja de spam sobre una campaña solo
          corta las campañas de ese tenant, y sobre un correo de TrasterOS da de baja a esa
          dirección de las novedades y ofertas (se ve y se deshace en la ficha del tenant, pestaña
          Usuarios). Insistir en estas direcciones daña la reputación de la cuenta de envío.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar por email"
          className="text-base sm:text-sm"
        />
        {isLoading ? (
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        ) : suppressions.isError ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <p className="text-destructive">No se ha podido cargar la lista.</p>
            <Button size="sm" variant="outline" onClick={() => void suppressions.refetch()}>
              Reintentar
            </Button>
          </div>
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">No hay direcciones bloqueadas.</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {items.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-2 px-3 py-2">
                <div className="min-w-0">
                  <p className="truncate font-medium">{s.email}</p>
                  <p className="text-xs text-muted-foreground">
                    {s.reasonLabel} ·{' '}
                    {s.scope === 'all'
                      ? 'no recibe nada'
                      : `sin campañas de ${s.tenantName ?? 'ningún tenant'}`}{' '}
                    · {new Date(s.createdAt).toLocaleDateString('es-ES')}
                  </p>
                  {s.detail && <p className="truncate text-xs text-muted-foreground">{s.detail}</p>}
                </div>
                {canEdit && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={remove.isPending}
                    onClick={() => void onRemove(s.id, s.email)}
                  >
                    <Trash2 className="mr-1.5 h-4 w-4" /> Quitar
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {suppressions.hasNextPage && (
          <div className="flex justify-center">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void suppressions.fetchNextPage()}
              disabled={suppressions.isFetchingNextPage}
            >
              {suppressions.isFetchingNextPage ? 'Cargando…' : 'Cargar más'}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function UnusedBrevoDomainsCard() {
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const { data, isLoading, error } = useUnusedBrevoDomains();
  const remove = useDeleteBrevoDomain();

  async function onDelete(domain: string) {
    if (
      !(await confirm({
        title: `¿Borrar ${domain} de la cuenta de Brevo? Si alguien vuelve a usarlo tendrá que rehacer los DNS.`,
        destructive: true,
      }))
    )
      return;
    try {
      await remove.mutateAsync(domain);
      toast.success(`${domain} borrado de Brevo.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Dominios en Brevo sin uso</CardTitle>
        <CardDescription>
          Dominios de tu cuenta de Brevo que ya no usa ningún tenant (los quitaron, los cambiaron
          por otro o se crearon a mano). La app nunca los borra sola.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        ) : error ? (
          <p className="text-sm text-muted-foreground">
            {error instanceof ApiError ? error.body.message : 'No se pudo consultar Brevo.'}
          </p>
        ) : !data || data.length === 0 ? (
          <p className="text-sm text-muted-foreground">No hay dominios sin uso.</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {data.map((d) => (
              <li key={d.domain} className="flex items-center justify-between gap-2 px-3 py-2">
                <div className="min-w-0">
                  <p className="truncate font-medium">{d.domain}</p>
                  <p className="text-xs text-muted-foreground">
                    {d.authenticated ? 'Autenticado en Brevo' : 'Sin autenticar'}
                  </p>
                </div>
                {canEdit && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={remove.isPending}
                    onClick={() => void onDelete(d.domain)}
                  >
                    <Trash2 className="mr-1.5 h-4 w-4" /> Borrar de Brevo
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Registros que pide Brevo para autenticar un dominio de la plataforma. */
function DnsRecords({
  domain,
  records,
}: {
  domain: string;
  records: { label: string; type: string; host: string; value: string; ok: boolean }[];
}) {
  return (
    <div className="space-y-2 rounded-lg border border-amber-200 p-3 dark:border-amber-900">
      <p className="text-sm font-medium">Registros DNS de {domain} para Brevo</p>
      <p className="text-xs text-muted-foreground">
        Añádelos en el panel DNS del dominio y pulsa «Comprobar ahora».
      </p>
      <ul className="space-y-2">
        {records.map((r) => (
          <li key={`${r.type}-${r.host}`} className="space-y-0.5 text-xs">
            <p className="flex items-center gap-1 font-medium">
              {r.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <XCircle className="h-3.5 w-3.5 text-amber-600" />
              )}
              {r.label} · {r.type} · <span className="font-mono">{r.host}</span>
            </p>
            <div className="flex items-center gap-1">
              <code className="min-w-0 flex-1 truncate rounded bg-muted px-1.5 py-1">
                {r.value}
              </code>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 shrink-0 text-xs"
                onClick={() => {
                  void navigator.clipboard.writeText(r.value);
                  toast.success('Copiado.');
                }}
              >
                Copiar
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Correos de las últimas 24 horas por proveedor y créditos de Brevo. */
function EmailUsageCard() {
  const usage = useEmailUsage();
  const u = usage.data;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Envíos de las últimas 24 horas</CardTitle>
        <CardDescription>
          Correos de la plataforma y de los tenants a sus inquilinos, por proveedor.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {usage.isError && !u ? (
          <AdminError onRetry={() => void usage.refetch()} />
        ) : !u ? (
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        ) : (
          <>
            {u.viaFallback > 0 && (
              <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
                {u.viaFallback === 1
                  ? '1 correo salió por el respaldo'
                  : `${u.viaFallback} correos salieron por el respaldo`}{' '}
                porque el proveedor principal falló.
              </p>
            )}
            {u.providers.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Ningún correo en las últimas 24 horas.
              </p>
            ) : (
              <ul className="divide-y rounded-lg border text-sm">
                {u.providers.map((p) => (
                  <li key={p.provider} className="flex flex-wrap justify-between gap-2 px-3 py-2">
                    <span className="font-medium">
                      {PROVIDER_LABELS[p.provider] ?? p.provider}
                      {p.provider === u.primary && (
                        <span className="ml-1 text-xs font-normal text-muted-foreground">
                          (principal)
                        </span>
                      )}
                    </span>
                    <span className="text-muted-foreground">
                      {p.sent} enviados
                      {p.failed > 0 && (
                        <span className="text-destructive"> · {p.failed} fallidos</span>
                      )}
                      {p.bounced > 0 && (
                        <span className="text-destructive"> · {p.bounced} rebotes</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {u.brevoAccountError && (
              <p className="text-sm text-destructive">
                Brevo no responde con la clave configurada: comprueba <code>BREVO_API_KEY</code>.
              </p>
            )}
            {u.brevoCreditsLeft !== null && (
              <p className="text-sm">
                Brevo: quedan <strong>{u.brevoCreditsLeft}</strong> envíos
                {u.brevoPlan ? ` (plan ${u.brevoPlan})` : ''}.
                {u.brevoCreditsLeft < 100 && (
                  <span className="text-destructive"> Quedan pocos: amplía el plan de Brevo.</span>
                )}
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Si el dominio del remitente no está autenticado, el proveedor rechaza los correos después de aceptarlos. */
function DomainLine({ domain, status }: { domain: string; status: string }) {
  const s = DOMAIN_STATUS[status];
  if (!s || !s.label) return null;
  return (
    <p className={`text-xs ${s.ok ? 'text-muted-foreground' : 'text-destructive'}`}>
      {domain}: {s.label}
      {!s.ok && status !== 'error' && ' — los correos enviados por aquí se rechazarán'}
    </p>
  );
}

function WebhookRow({
  name,
  configured,
  lastEventAt,
  url,
  hint,
}: {
  name: string;
  configured: boolean;
  lastEventAt: string | null;
  url: string;
  hint: string;
}) {
  return (
    <div className="space-y-1.5 rounded-lg border px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{name}</span>
        {configured ? (
          <Badge variant="secondary" className="gap-1">
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" /> Configurado
          </Badge>
        ) : (
          <Badge variant="outline" className="gap-1 text-muted-foreground">
            <XCircle className="h-3.5 w-3.5" /> Sin configurar
          </Badge>
        )}
      </div>
      {configured &&
        (lastEventAt ? (
          <p className="text-xs text-muted-foreground">
            Último aviso recibido: {formatDateTime(lastEventAt)}
          </p>
        ) : (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            Aún no ha llegado ningún aviso. Si ya se han enviado correos con {name}, revisa que el
            webhook esté creado en {name} con esta dirección.
          </p>
        ))}
      <code className="block break-all rounded bg-muted px-2 py-1 text-xs">{url}</code>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

type SenderForm = { name: string; email: string; replyTo: string };
type SenderKey = 'default' | PlatformSenderCategory;
type TipoForm = Record<PlatformEmailKind, { value: string; isDefault: boolean }>;

/** Por encima de esto los clientes de correo cortan el nombre en el móvil. */
const LONG_SENDER_NAME = 40;

/**
 * Remitente de los correos de la plataforma a los tenants: uno común y, si se
 * quiere, otro por tipo de correo. Lo que se deje vacío hereda del común y, si
 * tampoco, de las variables EMAIL_FROM_* de Portainer. El nombre admite
 * `{tipo}`, que se sustituye por el texto de cada correo concreto.
 */
function PlatformSendersCard() {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const senders = usePlatformSenders();
  const { data } = senders;
  const update = useUpdatePlatformSenders();
  const [form, setForm] = useState<Record<SenderKey, SenderForm> | null>(null);
  const [tipos, setTipos] = useState<TipoForm | null>(null);
  const [open, setOpen] = useState<PlatformSenderCategory | null>(null);

  useEffect(() => {
    if (!data) return;
    const f = (s: { name: string | null; email: string | null; replyTo: string | null }) => ({
      name: s.name ?? '',
      email: s.email ?? '',
      replyTo: s.replyTo ?? '',
    });
    setForm({
      default: f(data.default),
      account: f(data.categories.account),
      subscription: f(data.categories.subscription),
      billing: f(data.categories.billing),
      admin_messages: f(data.categories.admin_messages),
      web_contact: f(data.categories.web_contact),
      staff_notices: f(data.categories.staff_notices),
    });
    setTipos(
      Object.fromEntries(
        PLATFORM_EMAIL_KINDS.map((k) => [
          k,
          { value: data.kinds[k].tipo, isDefault: data.kinds[k].isDefault },
        ]),
      ) as TipoForm,
    );
  }, [data]);

  if (senders.isError && !data) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Remitente de la plataforma</CardTitle>
        </CardHeader>
        <CardContent>
          <AdminError onRetry={() => void senders.refetch()} />
        </CardContent>
      </Card>
    );
  }
  if (!data || !form || !tipos) return null;

  const set = (key: SenderKey, field: keyof SenderForm, value: string) =>
    setForm({ ...form, [key]: { ...form[key], [field]: value } });
  const setTipo = (kind: PlatformEmailKind, value: string) =>
    setTipos({ ...tipos, [kind]: { value, isDefault: false } });
  const resetTipo = (kind: PlatformEmailKind) =>
    setTipos({
      ...tipos,
      [kind]: { value: PLATFORM_EMAIL_KIND_INFO[kind].defaultTipo, isDefault: true },
    });

  /** Vista previa con lo que hay escrito (antes de guardar). */
  const preview = (kind: PlatformEmailKind) => {
    const cat = PLATFORM_EMAIL_KIND_INFO[kind].category;
    const parent = PLATFORM_SENDER_PARENT[cat];
    const template =
      form[cat].name.trim() ||
      (parent ? form[parent].name.trim() : '') ||
      form.default.name.trim() ||
      data.env.name;
    const email =
      form[cat].email.trim() ||
      (parent ? form[parent].email.trim() : '') ||
      form.default.email.trim() ||
      data.env.email;
    return { name: renderSenderName(template, tipos[kind].value), email };
  };

  async function onSave() {
    if (!form || !tipos) return;
    const tipoLabels = Object.fromEntries(
      PLATFORM_EMAIL_KINDS.map((k) => [k, tipos[k].isDefault ? null : tipos[k].value]),
    ) as Record<PlatformEmailKind, string | null>;
    const input = { ...form, tipoLabels };
    try {
      try {
        await update.mutateAsync(input);
      } catch (err) {
        if (!(err instanceof ApiError) || err.body.code !== 'sender_domain_unauthenticated') {
          throw err;
        }
        const ok = await confirm({
          title: 'El dominio no está autenticado',
          description: `${err.body.message} Guárdalo solo si vas a autenticarlo ahora.`,
          confirmLabel: 'Guardar igualmente',
          destructive: true,
        });
        if (!ok) return;
        await update.mutateAsync({ ...input, confirmUnauthenticated: true });
      }
      toast.success('Remitentes guardados. Se aplican en menos de un minuto.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  const fields = (
    key: SenderKey,
    placeholder: { name: string; email: string; replyTo: string },
  ) => (
    <div className="grid gap-3 sm:grid-cols-3">
      <div className="space-y-1.5">
        <Label htmlFor={`ps-${key}-name`}>Nombre</Label>
        <Input
          id={`ps-${key}-name`}
          maxLength={70}
          value={form[key].name}
          placeholder={placeholder.name}
          onChange={(e) => set(key, 'name', e.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`ps-${key}-email`}>Dirección</Label>
        <Input
          id={`ps-${key}-email`}
          type="email"
          value={form[key].email}
          placeholder={placeholder.email}
          onChange={(e) => set(key, 'email', e.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`ps-${key}-reply`}>Las respuestas van a</Label>
        <Input
          id={`ps-${key}-reply`}
          type="email"
          value={form[key].replyTo}
          placeholder={placeholder.replyTo}
          onChange={(e) => set(key, 'replyTo', e.target.value)}
        />
      </div>
    </div>
  );

  /** Correos concretos de un tipo: texto de {tipo} editable + cómo sale. */
  const kindRows = (cat: PlatformSenderCategory) => (
    <div className="space-y-2 rounded-md bg-muted/40 p-3">
      <p className="text-xs font-medium text-muted-foreground">
        Texto de {'{tipo}'} en cada correo
      </p>
      {PLATFORM_EMAIL_KINDS.filter((k) => PLATFORM_EMAIL_KIND_INFO[k].category === cat).map(
        (kind) => {
          const p = preview(kind);
          return (
            <div key={kind} className="grid gap-2 sm:grid-cols-[180px_200px_1fr] sm:items-center">
              <Label htmlFor={`tipo-${kind}`} className="text-sm font-normal">
                {PLATFORM_EMAIL_KIND_INFO[kind].label}
              </Label>
              <div className="flex items-center gap-1">
                <Input
                  id={`tipo-${kind}`}
                  value={tipos[kind].value}
                  maxLength={30}
                  onChange={(e) => setTipo(kind, e.target.value)}
                />
                {!tipos[kind].isDefault && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    title="Volver al texto por defecto"
                    onClick={() => resetTipo(kind)}
                  >
                    Restablecer
                  </Button>
                )}
              </div>
              <p
                className={`min-w-0 truncate text-xs ${
                  p.name.length > LONG_SENDER_NAME
                    ? 'text-amber-700 dark:text-amber-300'
                    : 'text-muted-foreground'
                }`}
                title={`${p.name} <${p.email}>`}
              >
                Sale como: {p.name} &lt;{p.email}&gt;
                {p.name.length > LONG_SENDER_NAME && ' (largo: se cortará en el móvil)'}
              </p>
            </div>
          );
        },
      )}
    </div>
  );

  const common = data.effective.default;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Remitente de la plataforma</CardTitle>
        <CardDescription>
          Con qué nombre y dirección llegan a los tenants los correos de TrasterOS, y adónde van sus
          respuestas. Lo que dejes vacío usa el remitente común; si tampoco, las variables de
          Portainer ({data.env.name} &lt;{data.env.email}&gt;). La dirección debe ser de un dominio
          autenticado en tu proveedor. En el nombre puedes usar <code>{'{tipo}'}</code>: se
          sustituye por el texto de cada correo (p. ej. «TrasterOS · {'{tipo}'}» → «TrasterOS ·
          Factura»).
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="space-y-2">
          <p className="text-sm font-medium">Común (para todo)</p>
          {fields('default', {
            name: data.env.name,
            email: data.env.email,
            replyTo: 'Sin dirección de respuesta',
          })}
        </div>
        <div className="space-y-2">
          <p className="text-sm font-medium">Por tipo de correo (opcional)</p>
          <ul className="divide-y rounded-lg border">
            {PLATFORM_SENDER_CATEGORIES.map((cat) => {
              const eff = data.effective[cat];
              // Sin remitente propio usa el de su «padre» (o el común).
              const parent = PLATFORM_SENDER_PARENT[cat];
              const inherited = parent ? data.effective[parent] : common;
              return (
                <li key={cat} className="space-y-3 px-3 py-2">
                  <button
                    type="button"
                    className="flex w-full items-start justify-between gap-2 text-left"
                    onClick={() => setOpen(open === cat ? null : cat)}
                  >
                    <span className="min-w-0">
                      <span className="block text-sm font-medium">
                        {PLATFORM_SENDER_LABELS[cat].label}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {PLATFORM_SENDER_LABELS[cat].description}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        Dirección: {eff.email}
                        {eff.replyTo ? ` · respuestas a ${eff.replyTo}` : ''}
                      </span>
                    </span>
                    <ChevronDown
                      className={`mt-1 h-4 w-4 shrink-0 transition-transform ${open === cat ? 'rotate-180' : ''}`}
                    />
                  </button>
                  {open === cat && (
                    <>
                      {fields(cat, {
                        name: inherited.name,
                        email: inherited.email,
                        replyTo: inherited.replyTo ?? 'Sin dirección de respuesta',
                      })}
                      {kindRows(cat)}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
        <Button onClick={() => void onSave()} disabled={update.isPending || !canEdit}>
          {update.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Guardar remitentes
        </Button>
      </CardContent>
    </Card>
  );
}
