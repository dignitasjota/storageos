'use client';

import {
  formatSpainDateTime,
  loadServiceStatusForm,
  PLATFORM_BANNER_AUDIENCE_STATES,
  SERVICE_STATUS_LABELS,
  serviceStatusBanner,
  ServiceStatusEnum,
  syncServiceStatusForm,
  type AdminServiceStatusDto,
  type ServiceIncidentDto,
  type ServiceStatusForm,
  type ServiceStatusFormState,
  type ServiceStatusValue,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { CorrectIncidentDialog } from '@/components/admin/service-status/correct-incident-dialog';
import { MaintenanceCard } from '@/components/admin/service-status/maintenance-card';
import { PublishDialog } from '@/components/admin/service-status/publish-dialog';
import { SectionError } from '@/components/dashboard/section-state';
import { PlatformBannerPreview } from '@/components/layout/platform-banner';
import { ServiceTimeline } from '@/components/status/service-timeline';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useBannerReach } from '@/lib/admin/banner-reach';
import {
  useAdminServiceStatus,
  useOlderServiceIncidents,
  useUpdateServiceStatus,
} from '@/lib/admin/service-status';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

const STATUS_TONE: Record<ServiceStatusValue, string> = {
  ok: 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950 dark:text-emerald-200',
  degraded:
    'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950 dark:text-amber-200',
  incident:
    'border-red-200 bg-red-50 text-red-900 dark:border-red-900/60 dark:bg-red-950 dark:text-red-200',
};

/** Duración legible entre dos fechas («2 h 15 min», «3 días»). */
function duration(from: string, to: string | null): string {
  const minutes = Math.max(
    1,
    Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 60_000),
  );
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  return `${Math.round(hours / 24)} días`;
}

export default function ServiceStatusPage() {
  const status = useAdminServiceStatus();
  const update = useUpdateServiceStatus();
  const isSuperadmin = useIsSuperadmin();
  const [publishing, setPublishing] = useState(false);
  const reach = useBannerReach({ plans: [], statuses: [...PLATFORM_BANNER_AUDIENCE_STATES] });
  const [draft, setDraft] = useState<ServiceStatusFormState | null>(null);

  // La pantalla se vuelve a pedir sola: lo que se está escribiendo no se pisa.
  useEffect(() => {
    const data = status.data;
    if (data) setDraft((d) => syncServiceStatusForm(d, data));
  }, [status.data]);

  if (status.isLoading || (status.data && !draft)) {
    return (
      <div className="flex h-[40vh] items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (!status.data || !draft) {
    return (
      <div className="px-4 py-4 sm:px-6 sm:py-6">
        <div className="rounded-md border bg-card">
          <SectionError onRetry={() => void status.refetch()} />
        </div>
      </div>
    );
  }
  const s: AdminServiceStatusDto = status.data;
  const { status: value, message, showBanner } = draft.form;
  const edit = (patch: Partial<ServiceStatusForm>) =>
    setDraft((d) => d && { ...d, form: { ...d.form, ...patch } });
  /** Se ha publicado otra cosa mientras se escribía. */
  const stale = draft.version !== s.updatedAt;
  const changed =
    value !== s.status ||
    (value !== 'ok' && message.trim() !== (s.message ?? '')) ||
    (value !== 'ok' && showBanner !== s.showBanner);
  const preview = value === 'ok' ? null : serviceStatusBanner(value, message);
  const audience = reach.data
    ? reach.data.tenants === 1
      ? '1 tenant'
      : `${reach.data.tenants} tenants`
    : 'todos los tenants';

  /** El correo solo se ofrece al abrir una incidencia y al resolverla. */
  const offerEmail = (value === 'ok') !== (s.status === 'ok');

  async function save(emailOwners: boolean) {
    if (!draft) return;
    try {
      const saved = await update.mutateAsync({
        status: value,
        // Con «todo funciona», el texto es la nota de cierre (opcional).
        message: message.trim(),
        showBanner,
        emailOwners,
        expectedUpdatedAt: draft.version,
      });
      setPublishing(false);
      setDraft(loadServiceStatusForm(saved));
      toast.success(
        value === 'ok'
          ? s.banner
            ? 'Publicado: todo funciona con normalidad. El banner se ha retirado.'
            : 'Publicado: todo funciona con normalidad.'
          : showBanner
            ? 'Aviso publicado en Soporte y en un banner del panel de los tenants.'
            : 'Aviso publicado en Soporte.',
      );
      if (saved.ownersEmail) {
        if ('error' in saved.ownersEmail) toast.error(saved.ownersEmail.error);
        else toast.success(`Correo en cola para ${saved.ownersEmail.recipients} propietarios.`);
      }
    } catch (err) {
      setPublishing(false);
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido guardar.');
    }
  }

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Estado del servicio</h1>
        <p className="text-sm text-muted-foreground">
          Lo que ven los negocios en Soporte. Con una incidencia publicada se les avisa arriba de
          que ya lo sabemos, para que no abran tickets por lo mismo, y sale además un banner en la
          parte superior de su panel (a todos, al momento) que se retira al volver a «todo
          funciona». Lo que escribas es público: también sale en la{' '}
          <a
            href="/estado"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            página de estado
          </a>
          .
        </p>
      </div>

      <div className={`rounded-md border px-4 py-3 text-sm ${STATUS_TONE[s.status]}`}>
        <p className="font-medium">
          {SERVICE_STATUS_LABELS[s.status]} · desde el {formatSpainDateTime(s.since)}
        </p>
        {s.message && <p className="mt-1 whitespace-pre-wrap">{s.message}</p>}
        {s.updatedByName && (
          <p className="mt-1 text-xs opacity-80">
            Lo publicó {s.updatedByName} el {formatSpainDateTime(s.updatedAt)}
          </p>
        )}
      </div>

      {s.banner && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Banner de la incidencia</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            <p>
              Publicado para {s.banner.reach === 1 ? '1 tenant' : `${s.banner.reach} tenants`} como{' '}
              {s.banner.level === 'critical' ? 'aviso crítico' : 'aviso'}.
            </p>
            {s.banner.shadowedBy && (
              <p className="text-amber-700 dark:text-amber-300">
                Tapado por «{s.banner.shadowedBy.message}» en{' '}
                {s.banner.shadowedBy.tenants === 1
                  ? '1 tenant'
                  : `${s.banner.shadowedBy.tenants} tenants`}
                {s.banner.shadowedBy.dismissible
                  ? ': cada usuario verá el de la incidencia cuando cierre ese.'
                  : ': no verán el de la incidencia mientras ese siga activo.'}
              </p>
            )}
            <p className="text-muted-foreground">
              Visto por {s.banner.seenUsers === 1 ? '1 usuario' : `${s.banner.seenUsers} usuarios`}{' '}
              de {s.banner.seenTenants === 1 ? '1 tenant' : `${s.banner.seenTenants} tenants`}
              {s.banner.level === 'critical'
                ? '.'
                : ` · cerrado por ${s.banner.dismissedCount === 1 ? '1 usuario' : `${s.banner.dismissedCount} usuarios`}.`}
            </p>
            <Link href="/admin/platform-banner" className="text-sm underline underline-offset-2">
              Ver en Banners y avisos
            </Link>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Cambiar el estado</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {!isSuperadmin && (
            <p className="text-sm text-muted-foreground">
              Solo un super admin puede cambiarlo. Tú puedes consultarlo.
            </p>
          )}
          {stale && (
            <div
              role="alert"
              className="space-y-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950 dark:text-amber-200"
            >
              <p>
                {s.updatedByName ?? 'Otra persona'} ha publicado un cambio mientras escribías. Lo
                tuyo sigue aquí.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setDraft(loadServiceStatusForm(s))}
                >
                  Descartar lo mío
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setDraft({ ...loadServiceStatusForm(s), form: draft.form })}
                >
                  Seguir con mi texto
                </Button>
              </div>
            </div>
          )}
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Estado">
            {ServiceStatusEnum.options.map((o) => (
              <Button
                key={o}
                type="button"
                size="sm"
                role="radio"
                aria-checked={value === o}
                variant={value === o ? 'default' : 'outline'}
                disabled={!isSuperadmin}
                onClick={() =>
                  edit({
                    status: o,
                    // Al pasar a «todo funciona» la nota empieza vacía; al volver, el mensaje.
                    ...(o === 'ok'
                      ? { message: '' }
                      : value === 'ok' && !message
                        ? { message: s.message ?? '' }
                        : {}),
                  })
                }
              >
                {SERVICE_STATUS_LABELS[o]}
              </Button>
            ))}
          </div>
          {value === 'ok' && s.status !== 'ok' && (
            <div className="space-y-1.5">
              <Label htmlFor="service-status-note">Nota de cierre (opcional)</Label>
              <Textarea
                id="service-status-note"
                rows={2}
                maxLength={500}
                value={message}
                disabled={!isSuperadmin}
                onChange={(e) => edit({ message: e.target.value })}
                placeholder="El banco ha resuelto el problema. Los cobros pendientes se reintentan solos."
              />
            </div>
          )}
          {value !== 'ok' && (
            <div className="space-y-1.5">
              <Label htmlFor="service-status-message">Qué pasa</Label>
              <Textarea
                id="service-status-message"
                rows={3}
                maxLength={500}
                value={message}
                disabled={!isSuperadmin}
                onChange={(e) => edit({ message: e.target.value })}
                placeholder="Los cobros con tarjeta están fallando. Estamos en ello con el banco."
              />
              <p className="text-xs text-muted-foreground">
                Escríbelo para el negocio: qué falla y qué pueden hacer mientras tanto.
              </p>
              <label className="flex items-start gap-2 pt-1 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={showBanner}
                  disabled={!isSuperadmin}
                  onChange={(e) => edit({ showBanner: e.target.checked })}
                />
                <span>
                  Avisar también con un banner en el panel de todos los tenants
                  <span className="block text-xs text-muted-foreground">
                    {value === 'incident'
                      ? 'Crítico: no se puede cerrar mientras dure.'
                      : 'Aviso: cada usuario lo puede cerrar; vuelve a verlo si cambias el mensaje.'}{' '}
                    Si lo desmarcas, solo se ve en Soporte.
                  </span>
                </span>
              </label>
              {showBanner && preview && (
                <div className="space-y-1 pt-1">
                  <p className="text-xs text-muted-foreground">
                    Así se verá el banner ({audience}):
                  </p>
                  <div className="overflow-hidden rounded-md border">
                    <PlatformBannerPreview
                      banner={{
                        ...preview,
                        id: 'preview',
                        enabled: true,
                        endsAt: null,
                        updatedAt: s.updatedAt,
                      }}
                    />
                  </div>
                </div>
              )}
            </div>
          )}
          <div className="flex justify-end">
            <Button
              onClick={() => setPublishing(true)}
              disabled={!isSuperadmin || !changed || stale || update.isPending}
            >
              {value === 'ok' ? 'Publicar que todo funciona' : 'Publicar el aviso'}
            </Button>
          </div>
        </CardContent>
      </Card>

      <MaintenanceCard maintenances={s.maintenances} canEdit={isSuperadmin} audience={audience} />

      <IncidentHistory status={s} canEdit={isSuperadmin} />

      {publishing && (
        <PublishDialog
          form={draft.form}
          audience={audience}
          ownerEmailCount={s.ownerEmailCount}
          offerEmail={offerEmail}
          pending={update.isPending}
          onCancel={() => setPublishing(false)}
          onConfirm={(emailOwners) => void save(emailOwners)}
        />
      )}
    </div>
  );
}

function IncidentHistory({ status, canEdit }: { status: AdminServiceStatusDto; canEdit: boolean }) {
  const [correcting, setCorrecting] = useState<ServiceIncidentDto | null>(null);
  const older = useOlderServiceIncidents(status.incidentsNextCursor);
  const incidents = [...status.incidents, ...(older.data?.pages.flatMap((p) => p.items) ?? [])];
  const hasMore = older.data ? older.hasNextPage : !!status.incidentsNextCursor;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Incidencias</CardTitle>
      </CardHeader>
      <CardContent>
        {incidents.length === 0 ? (
          <p className="text-sm text-muted-foreground">No ha habido ninguna.</p>
        ) : (
          <ul className="divide-y text-sm">
            {incidents.map((i) => (
              <IncidentRow
                key={i.id}
                incident={i}
                current={status.status}
                onCorrect={canEdit ? () => setCorrecting(i) : null}
              />
            ))}
          </ul>
        )}
        {older.isError && (
          <p className="mt-2 text-sm text-destructive">No se han podido cargar las anteriores.</p>
        )}
        {hasMore && (
          <div className="mt-3 flex justify-center">
            <Button
              variant="outline"
              size="sm"
              disabled={older.isFetching}
              onClick={() => void (older.data ? older.fetchNextPage() : older.refetch())}
            >
              {older.isFetching ? 'Cargando…' : 'Ver anteriores'}
            </Button>
          </div>
        )}
      </CardContent>
      {correcting && (
        <CorrectIncidentDialog incident={correcting} onClose={() => setCorrecting(null)} />
      )}
    </Card>
  );
}

function IncidentRow({
  incident: i,
  current,
  onCorrect,
}: {
  incident: ServiceIncidentDto;
  current: ServiceStatusValue;
  onCorrect: (() => void) | null;
}) {
  const open = !i.resolvedAt;
  return (
    <li className="space-y-1 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={i.status === 'incident' ? 'destructive' : 'secondary'}>
          {SERVICE_STATUS_LABELS[i.status]}
        </Badge>
        {open && (
          <Badge variant="outline">
            {current !== 'ok' && current !== i.status
              ? `En curso · ahora ${SERVICE_STATUS_LABELS[current].toLowerCase()}`
              : 'En curso'}
          </Badge>
        )}
        <span className="text-muted-foreground">
          {formatSpainDateTime(i.startedAt)} · {duration(i.startedAt, i.resolvedAt)}
          {i.createdByName ? ` · ${i.createdByName}` : ''}
        </span>
      </div>
      <ServiceTimeline updates={i.updates} />
      {(i.openedEmailCount !== null || i.resolvedEmailCount !== null) && (
        <p className="text-xs text-muted-foreground">
          Correo a los propietarios:
          {i.openedEmailCount !== null ? ` al abrirla (${i.openedEmailCount})` : ''}
          {i.openedEmailCount !== null && i.resolvedEmailCount !== null ? ' y' : ''}
          {i.resolvedEmailCount !== null ? ` al resolverla (${i.resolvedEmailCount})` : ''}.
        </p>
      )}
      {onCorrect && (
        <button
          type="button"
          className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          onClick={onCorrect}
        >
          Corregir las horas
        </button>
      )}
    </li>
  );
}
