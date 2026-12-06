'use client';

import {
  ADMIN_MESSAGE_VARIABLES,
  formatSpainDateTime,
  PLATFORM_ANNOUNCEMENT_STATUS_LABELS,
  type AnnouncementPreviewDto,
  type AnnouncementSegment,
  type PlatformAnnouncementDto,
  type PlatformAnnouncementStatus,
} from '@storageos/shared';
import {
  CalendarClock,
  Copy,
  FlaskConical,
  Loader2,
  Mail,
  Pencil,
  Play,
  RotateCw,
  Users,
  Search,
  Undo2,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { AnnouncementRecipientsSheet } from '@/components/admin/comms/announcement-recipients-sheet';
import { EmailPreviewFrame } from '@/components/admin/comms/email-preview-frame';
import { cleanSegment, SegmentBuilder } from '@/components/admin/comms/segment-builder';
import { useConfirm } from '@/components/confirm-provider';
import { DateTimeSelect } from '@/components/date-time-select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import {
  useAnnouncementAction,
  useAnnouncementsHistory,
  useAnnouncementTestSend,
  useSaveAnnouncement,
} from '@/lib/admin/comms-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { plural } from '@/lib/format';

/** Fechas de envío en hora de España (el panel programa en esa hora). */
function spainTime(iso: string): string {
  return `${formatSpainDateTime(iso)} (hora de España)`;
}

interface Draft {
  id?: string;
  subject: string;
  body: string;
  segment: AnnouncementSegment;
  commercial: boolean;
  status?: PlatformAnnouncementStatus;
  scheduledFor?: string | null;
  lastError?: string | null;
}

const EMPTY: Draft = { subject: '', body: '', segment: { audience: 'active' }, commercial: false };

const STATUS_VARIANT: Record<string, 'default' | 'secondary' | 'outline' | 'destructive'> = {
  draft: 'outline',
  scheduled: 'secondary',
  sending: 'secondary',
  sent: 'default',
  cancelled: 'outline',
};

/** El pie real lleva la dirección del panel; en la vista previa, la de este navegador. */
function previewFooter(): string {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return `¿Dudas? Escríbenos desde Soporte en tu panel: ${origin}/support`;
}

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.body.message : 'No se pudo completar.';
}

export default function AdminAnnouncementsPage() {
  const [tab, setTab] = useState('new');
  const [draft, setDraft] = useState<Draft>(EMPTY);

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Anuncios</h1>
        <p className="text-sm text-muted-foreground">
          Correos a los propietarios de los tenants que elijas. También quedan en su panel, en
          Soporte → Mensajes de TrasterOS.
        </p>
      </div>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="h-auto flex-wrap">
          <TabsTrigger value="new">{draft.id ? 'Editar anuncio' : 'Nuevo anuncio'}</TabsTrigger>
          <TabsTrigger value="history">Historial</TabsTrigger>
          <TabsTrigger value="direct">Mensajes uno a uno</TabsTrigger>
        </TabsList>
        <TabsContent value="new" className="mt-4">
          <Editor
            draft={draft}
            onChange={setDraft}
            onDone={() => {
              setDraft(EMPTY);
              setTab('history');
            }}
          />
        </TabsContent>
        <TabsContent value="direct" className="mt-4 space-y-3">
          <p className="text-sm text-muted-foreground">
            Los correos enviados a tenants elegidos uno a uno desde Tenants (acción masiva) o desde
            Pruebas. Los correos directos a un solo tenant quedan en su ficha y en «Correos
            enviados».
          </p>
          <History origin="direct" onEdit={() => undefined} />
        </TabsContent>
        <TabsContent value="history" className="mt-4">
          <History
            origin="campaign"
            onEdit={(a) => {
              setDraft({
                id: a.id,
                subject: a.subject,
                body: a.body,
                segment: a.segment,
                commercial: a.commercial,
                status: a.status,
                scheduledFor: a.scheduledFor,
                lastError: a.lastError,
              });
              setTab('new');
            }}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Editor({
  draft,
  onChange,
  onDone,
}: {
  draft: Draft;
  onChange: (d: Draft) => void;
  onDone: () => void;
}) {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const save = useSaveAnnouncement();
  const action = useAnnouncementAction();
  const testSend = useAnnouncementTestSend();
  const [scheduleAt, setScheduleAt] = useState<string | null>(null);
  const [showSchedule, setShowSchedule] = useState(false);
  const [count, setCount] = useState<AnnouncementPreviewDto | null>(null);
  const [footer, setFooter] = useState('');
  useEffect(() => setFooter(previewFooter()), []);
  const valid =
    draft.subject.trim().length >= 3 &&
    !/[\r\n]/.test(draft.subject) &&
    draft.body.trim().length > 0;
  const scheduled = draft.status === 'scheduled' && !!draft.scheduledFor;
  // Sabido el recuento, sin nadie a quien enviarlo no se deja enviar.
  const nobody = count !== null && count.recipients === 0;

  const insert = (snippet: string) => onChange({ ...draft, body: `${draft.body}${snippet}` });

  async function persist(): Promise<string> {
    const saved = await save.mutateAsync({
      ...(draft.id ? { id: draft.id } : {}),
      input: {
        subject: draft.subject.trim(),
        body: draft.body.trim(),
        segment: cleanSegment(draft.segment),
        commercial: draft.commercial,
      },
    });
    onChange({
      ...draft,
      id: saved.id,
      status: saved.status,
      scheduledFor: saved.scheduledFor,
      lastError: saved.lastError,
    });
    return saved.id;
  }

  async function onTestSend() {
    try {
      const res = await testSend.mutateAsync({
        subject: draft.subject.trim(),
        body: draft.body.trim(),
        commercial: draft.commercial,
        segment: cleanSegment(draft.segment),
      });
      toast.success(
        `Prueba enviada a ${res.to}${res.tenantName ? ` con los datos de ${res.tenantName}` : ' con datos de ejemplo'}.`,
      );
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function onSaveDraft() {
    try {
      await persist();
      // Un programado sigue programado: se dice cuándo sale.
      toast.success(
        scheduled && draft.scheduledFor
          ? `Cambios guardados; saldrá el ${spainTime(draft.scheduledFor)}.`
          : 'Borrador guardado.',
      );
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function onUnschedule() {
    if (!draft.id) return;
    const ok = await confirm({
      title: '¿Pasar a borrador?',
      description:
        'Deja de estar programado y no sale hasta que lo envíes o lo programes otra vez.',
    });
    if (!ok) return;
    try {
      await persist();
      const res = (await action.mutateAsync({
        id: draft.id,
        action: 'unschedule',
      })) as PlatformAnnouncementDto | null;
      onChange({ ...draft, status: res?.status ?? 'draft', scheduledFor: null });
      toast.success('Ahora es un borrador: no se enviará.');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function onSend(scheduledFor: string | null) {
    const left = count
      ? count.optedOut +
        count.blocked +
        count.notActivated +
        count.noRecipient +
        count.exempt +
        count.demo
      : 0;
    const ok = await confirm({
      title: scheduledFor
        ? `¿Programar el anuncio para el ${spainTime(scheduledFor)}?`
        : '¿Enviar el anuncio ahora?',
      description: count
        ? `Lo recibirán ${plural(count.recipients, 'persona', 'personas')} de ${plural(count.tenants, 'tenant', 'tenants')}${
            left
              ? `; ${left} se quedan fuera (de baja, bloqueados, sin activar, exentas o la demo: «Ver a quién»)`
              : ''
          }${scheduledFor ? '. El público se calcula de nuevo al salir' : ''}.`
        : 'Lo recibirán los propietarios del público que has elegido.',
    });
    if (!ok) return;
    try {
      const id = await persist();
      await action.mutateAsync({ id, action: 'send', scheduledFor });
      toast.success(
        scheduledFor
          ? 'Anuncio programado.'
          : 'Anuncio encolado: se envía en segundo plano. Lo que llega o rebota lo ves en el historial.',
      );
      onDone();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="min-w-0 space-y-4">
        {scheduled && draft.scheduledFor && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-sky-300 bg-sky-50 px-3 py-2 text-sm text-sky-900 dark:border-sky-800 dark:bg-sky-950 dark:text-sky-200">
            <CalendarClock className="size-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1">
              Programado para el {spainTime(draft.scheduledFor)}. Los cambios que guardes salen a
              esa hora.
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={!canEdit || action.isPending}
              onClick={() => void onUnschedule()}
            >
              <Undo2 className="mr-1 size-3.5" /> Pasar a borrador
            </Button>
          </div>
        )}
        {draft.lastError && (
          <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            No salió: {draft.lastError}
          </p>
        )}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">A quién</CardTitle>
          </CardHeader>
          <CardContent>
            <SegmentBuilder
              value={draft.segment}
              onChange={(segment) => onChange({ ...draft, segment })}
              commercial={draft.commercial}
              onCount={setCount}
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Mensaje</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="ann-subject">Asunto</Label>
              <Input
                id="ann-subject"
                value={draft.subject}
                maxLength={200}
                onChange={(e) =>
                  onChange({ ...draft, subject: e.target.value.replace(/[\r\n]+/g, ' ') })
                }
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="ann-body">Texto</Label>
                <div className="flex flex-wrap gap-1">
                  {ADMIN_MESSAGE_VARIABLES.map((v) => (
                    <Button
                      key={v.key}
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      title={v.label}
                      onClick={() => insert(v.key)}
                    >
                      {v.key}
                    </Button>
                  ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() =>
                      insert('\n\n[[boton: Ver la novedad | https://trasteros.pro/]]\n')
                    }
                  >
                    Botón
                  </Button>
                </div>
              </div>
              <Textarea
                id="ann-body"
                rows={12}
                value={draft.body}
                onChange={(e) => onChange({ ...draft, body: e.target.value })}
                placeholder="Escribe el anuncio…"
              />
              <p className="text-xs text-muted-foreground">
                **negrita**, listas con «- », títulos con «## », enlaces [texto](https://…) y
                botones con [[boton: Texto | https://…]]. {'{empresa}'} y {'{nombre}'} se cambian
                por los de cada destinatario.
              </p>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={draft.commercial}
                onChange={(e) => onChange({ ...draft, commercial: e.target.checked })}
              />
              <span>
                Comunicación comercial (novedades u ofertas): lleva enlace de baja y no llega a
                quien se dio de baja. Los avisos de servicio no la llevan.
              </span>
            </label>
          </CardContent>
        </Card>
        <div className="flex flex-wrap items-center gap-2">
          {draft.id && (
            <Button variant="ghost" onClick={onDone}>
              Cancelar edición
            </Button>
          )}
          <Button
            variant="outline"
            disabled={!valid || !canEdit || save.isPending}
            onClick={() => void onSaveDraft()}
          >
            {scheduled ? 'Guardar cambios' : 'Guardar borrador'}
          </Button>
          <Button
            variant="outline"
            disabled={!valid || !canEdit}
            onClick={() => setShowSchedule((v) => !v)}
          >
            <CalendarClock className="mr-1.5 size-4" />{' '}
            {scheduled ? 'Cambiar la hora' : 'Programar'}
          </Button>
          <Button
            variant="outline"
            disabled={!valid || !canEdit || testSend.isPending}
            onClick={() => void onTestSend()}
            title="Te llega a ti, con los datos del primer destinatario real"
          >
            {testSend.isPending ? (
              <Loader2 className="mr-1.5 size-4 animate-spin" />
            ) : (
              <FlaskConical className="mr-1.5 size-4" />
            )}
            Enviarme una prueba
          </Button>
          <Button
            disabled={!valid || !canEdit || action.isPending || nobody}
            onClick={() => void onSend(null)}
          >
            <Send className="mr-1.5 size-4" /> Enviar ahora
          </Button>
        </div>
        {nobody && (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            Nadie de este público lo recibiría: cambia los filtros.
          </p>
        )}
        {showSchedule && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border p-3">
            <DateTimeSelect value={scheduleAt} onChange={setScheduleAt} />
            <Button
              size="sm"
              disabled={!scheduleAt || !valid}
              onClick={() => void onSend(scheduleAt)}
            >
              Programar el envío
            </Button>
          </div>
        )}
      </div>
      <div className="min-w-0 space-y-2">
        <Label>Vista previa (con un tenant de ejemplo)</Label>
        <EmailPreviewFrame
          subject={draft.subject}
          body={draft.body}
          commercial={draft.commercial}
          footer={footer}
        />
      </div>
    </div>
  );
}

const STATUS_FILTERS = [
  { value: 'all', label: 'Todos' },
  { value: 'draft', label: 'Borradores' },
  { value: 'scheduled', label: 'Programados' },
  { value: 'sending', label: 'Enviando' },
  { value: 'sent', label: 'Enviados' },
  { value: 'cancelled', label: 'Cancelados' },
] as const;

/** Cifras de un anuncio enviado, por persona. */
function sentSummary(a: PlatformAnnouncementDto): string {
  const parts = [
    plural(a.tenantsCount, 'tenant', 'tenants'),
    plural(a.recipientsCount, 'correo', 'correos'),
  ];
  if (a.pending) parts.push(`${a.pending} en cola`);
  parts.push(plural(a.delivered, 'entregado', 'entregados'));
  if (a.bounced) parts.push(plural(a.bounced, 'rebotado', 'rebotados'));
  if (a.failed) parts.push(plural(a.failed, 'fallido', 'fallidos'));
  if (a.blocked) parts.push(`${a.blocked} con la dirección bloqueada`);
  if (a.complained)
    parts.push(`${a.complained} lo ${a.complained === 1 ? 'marcó' : 'marcaron'} como spam`);
  if (a.optedOutCount) parts.push(`${a.optedOutCount} de baja`);
  return parts.join(' · ');
}

function History({
  origin,
  onEdit,
}: {
  origin: 'campaign' | 'direct';
  onEdit: (a: PlatformAnnouncementDto) => void;
}) {
  const [recipientsOf, setRecipientsOf] = useState<PlatformAnnouncementDto | null>(null);
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [status, setStatus] = useState<string>('all');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(search), 300);
    return () => clearTimeout(t);
  }, [search]);
  const history = useAnnouncementsHistory({
    search: debounced,
    origin,
    ...(status !== 'all' ? { status } : {}),
  });
  const action = useAnnouncementAction();
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();

  async function run(
    a: PlatformAnnouncementDto,
    act: 'cancel' | 'duplicate' | 'resend-missing' | 'resume' | 'delete',
  ) {
    if (
      act === 'resume' &&
      !(await confirm({
        title: '¿Reanudar el envío?',
        description: `Vuelve a poner en la cola a quien sigue pendiente (${a.pending}) y cuyo correo no ha salido. A quien ya lo recibió no se le envía otra vez.`,
      }))
    )
      return;
    if (
      act === 'resend-missing' &&
      !(await confirm({
        title: `¿Reenviar a ${plural(a.failed, 'persona', 'personas')}?`,
        description:
          'Solo a quienes no les llegó porque el envío falló. A quien ya lo recibió, se dio de baja o tiene la dirección bloqueada no se le vuelve a enviar.',
      }))
    )
      return;
    if (act === 'cancel' && !(await confirm({ title: '¿Cancelar el envío programado?' }))) return;
    if (act === 'delete' && !(await confirm({ title: '¿Borrar este anuncio?' }))) return;
    try {
      const res = await action.mutateAsync({ id: a.id, action: act });
      if (act === 'resend-missing') {
        const r = (res ?? { recipients: 0 }) as { recipients: number };
        toast.success(
          r.recipients
            ? `Reenviado a ${plural(r.recipients, 'persona', 'personas')}.`
            : 'No queda nadie a quien reenviarlo.',
        );
      } else if (act === 'resume') {
        const r = (res ?? { recipients: 0 }) as { recipients: number };
        toast.success(
          `Reanudado: ${plural(r.recipients, 'correo', 'correos')} de nuevo en la cola.`,
        );
      } else if (act === 'duplicate') {
        toast.success('Copia creada como borrador.');
      }
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  const rows = history.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = !!debounced.trim() || status !== 'all';

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            className="pl-8"
            placeholder="Buscar por asunto"
            aria-label="Buscar por asunto"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="sm:w-44" aria-label="Estado">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_FILTERS.map((f) => (
              <SelectItem key={f.value} value={f.value}>
                {f.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {history.isLoading ? (
        <div className="flex h-40 items-center justify-center">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : history.isError && rows.length === 0 ? (
        <AdminError
          message="No se pudo cargar el historial de anuncios."
          onRetry={() => void history.refetch()}
        />
      ) : rows.length === 0 ? (
        <p className="rounded-md border bg-card px-4 py-12 text-center text-sm text-muted-foreground">
          {filtered
            ? 'Ningún anuncio con estos filtros.'
            : origin === 'direct'
              ? 'Aún no hay mensajes uno a uno.'
              : 'Aún no hay anuncios.'}
        </p>
      ) : (
        <ul className="divide-y rounded-md border bg-card">
          {rows.map((a) => (
            <li key={a.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 truncate font-medium">{a.subject}</span>
                  <Badge variant={STATUS_VARIANT[a.status] ?? 'outline'}>
                    {PLATFORM_ANNOUNCEMENT_STATUS_LABELS[a.status]}
                  </Badge>
                  {a.commercial && <Badge variant="outline">Comercial</Badge>}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {a.status === 'scheduled' && a.scheduledFor
                    ? `Se enviará el ${spainTime(a.scheduledFor)}`
                    : a.sentAt
                      ? `Enviado el ${formatSpainDateTime(a.sentAt)}`
                      : `Creado el ${formatSpainDateTime(a.createdAt)}`}
                  {a.status === 'scheduled' && a.scheduledByName
                    ? ` · programado por ${a.scheduledByName}`
                    : a.createdByName
                      ? ` · ${a.createdByName}`
                      : ''}
                </p>
                {a.status === 'sent' && <p className="mt-1 text-xs">{sentSummary(a)}</p>}
                {a.status === 'sending' && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Enviándose. Si el proceso se corta, se reanuda solo en unos minutos sin repetir
                    a nadie.
                  </p>
                )}
                {a.lastError && (
                  <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                    No salió: {a.lastError}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-1">
                {(a.status === 'draft' || a.status === 'scheduled') && canEdit && (
                  <Button size="sm" variant="outline" onClick={() => onEdit(a)}>
                    <Pencil className="mr-1 size-3.5" /> Editar
                  </Button>
                )}
                {a.status === 'scheduled' && canEdit && (
                  <Button size="sm" variant="outline" onClick={() => void run(a, 'cancel')}>
                    <X className="mr-1 size-3.5" /> Cancelar
                  </Button>
                )}
                {(a.status === 'sent' || a.status === 'sending') && a.tracked && (
                  <Button size="sm" variant="outline" onClick={() => setRecipientsOf(a)}>
                    <Users className="mr-1 size-3.5" /> Destinatarios
                  </Button>
                )}
                {(a.status === 'sent' || a.status === 'sending') &&
                  a.tracked &&
                  a.pending > 0 &&
                  canEdit && (
                    <Button size="sm" variant="outline" onClick={() => void run(a, 'resume')}>
                      <Play className="mr-1 size-3.5" /> Reanudar
                    </Button>
                  )}
                {a.status === 'sent' && (
                  <Button size="sm" variant="outline" asChild>
                    <Link href={`/admin/email-log?announcementId=${a.id}`}>
                      <Mail className="mr-1 size-3.5" /> Correos
                    </Link>
                  </Button>
                )}
                {a.status === 'sent' && a.tracked && a.failed > 0 && a.pending === 0 && canEdit && (
                  <Button size="sm" variant="outline" onClick={() => void run(a, 'resend-missing')}>
                    <RotateCw className="mr-1 size-3.5" /> Reenviar a los fallidos
                  </Button>
                )}
                {canEdit && origin === 'campaign' && (
                  <Button size="sm" variant="outline" onClick={() => void run(a, 'duplicate')}>
                    <Copy className="mr-1 size-3.5" /> Duplicar
                  </Button>
                )}
                {(a.status === 'draft' || a.status === 'cancelled') && canEdit && (
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="Borrar"
                    title="Borrar"
                    onClick={() => void run(a, 'delete')}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <AnnouncementRecipientsSheet
        announcement={recipientsOf}
        onOpenChange={(open) => !open && setRecipientsOf(null)}
      />
      {history.hasNextPage && (
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            disabled={history.isFetchingNextPage}
            onClick={() => void history.fetchNextPage()}
          >
            {history.isFetchingNextPage && <Loader2 className="mr-1.5 size-4 animate-spin" />}
            Cargar más
          </Button>
        </div>
      )}
    </div>
  );
}
