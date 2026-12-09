'use client';

import { Loader2, Lock, Plus, RotateCw, Send, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { toast } from 'sonner';

import type { AnnouncementSegment, NpsSurveyDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { cleanSegment, SegmentBuilder } from '@/components/admin/comms/segment-builder';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  useCreateNpsSurvey,
  useNpsAction,
  useNpsPreview,
  useNpsSurvey,
  useNpsSurveys,
} from '@/lib/admin/comms-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const STATUS = { draft: 'Borrador', sent: 'Enviada', closed: 'Cerrada' } as const;
const DEFAULT_QUESTION =
  '¿Qué probabilidad hay de que recomiendes TrasterOS a otro operador de trasteros?';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export default function AdminNpsPage() {
  return (
    <Suspense fallback={null}>
      <AdminNpsContent />
    </Suspense>
  );
}

function AdminNpsContent() {
  const surveys = useNpsSurveys();
  const canEdit = useIsSuperadmin();
  const params = useSearchParams();
  const [creating, setCreating] = useState(false);
  // `?survey=` (desde «Hoy» o la ficha del tenant) abre las respuestas de esa encuesta.
  const [openId, setOpenId] = useState<string | null>(params.get('survey'));

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Encuestas NPS</h1>
          <p className="text-sm text-muted-foreground">
            Pregunta a los propietarios de los tenants si recomendarían TrasterOS (de 0 a 10). El
            NPS es el % de los que puntúan 9-10 menos el % de los que puntúan 0-6.
          </p>
        </div>
        <Button disabled={!canEdit} onClick={() => setCreating(true)}>
          <Plus className="mr-1.5 size-4" /> Nueva encuesta
        </Button>
      </div>
      {surveys.isLoading ? (
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      ) : surveys.isError ? (
        <AdminError
          onRetry={() => void surveys.refetch()}
          message="No se pudieron cargar las encuestas."
        />
      ) : (surveys.data ?? []).length === 0 ? (
        <p className="rounded-md border bg-card px-4 py-12 text-center text-sm text-muted-foreground">
          Aún no hay encuestas.
        </p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {(surveys.data ?? []).map((s) => (
            <SurveyCard key={s.id} survey={s} onOpen={() => setOpenId(s.id)} />
          ))}
        </div>
      )}
      {creating && <CreateDialog onClose={() => setCreating(false)} />}
      {openId && <ResultsDialog id={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}

function SurveyCard({ survey: s, onOpen }: { survey: NpsSurveyDto; onOpen: () => void }) {
  const action = useNpsAction();
  const preview = useNpsPreview();
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const resuming = s.status === 'sent' && s.pendingToSend > 0;
  const run = async (act: 'send' | 'close' | 'delete') => {
    let description: string | undefined;
    if (act === 'send') {
      // El número de correos de verdad: lo que se calcula al enviar.
      try {
        const p = await preview.mutateAsync(s.segment);
        description = resuming
          ? `Faltan ${plural(s.pendingToSend, 'correo', 'correos')} por salir. No se repetirá ninguno de los ya enviados.`
          : `Saldrán ${plural(p.recipients, 'correo', 'correos')} a ${plural(p.tenants, 'tenant', 'tenants')}.` +
            (p.optedOut + p.blocked > 0
              ? ` Se quedan fuera ${p.optedOut} de baja y ${p.blocked} con la dirección bloqueada.`
              : '');
        if (p.recipients === 0 && !resuming) {
          toast.error('Este público no tiene a nadie a quien enviarla.');
          return;
        }
      } catch (err) {
        toast.error(
          err instanceof ApiError ? err.body.message : 'No se pudo calcular a quién llegaría.',
        );
        return;
      }
    }
    const titles = {
      send: resuming ? '¿Reanudar el envío de la encuesta?' : '¿Enviar la encuesta?',
      close: '¿Cerrar la encuesta? Ya no se podrá contestar y no se puede reabrir.',
      delete: '¿Borrar la encuesta y sus respuestas? No se puede deshacer.',
    };
    if (
      !(await confirm({
        title: titles[act],
        ...(description ? { description } : {}),
        ...(act === 'delete' ? { destructive: true } : {}),
      }))
    )
      return;
    try {
      await action.mutateAsync({ id: s.id, action: act });
      toast.success(
        act === 'send'
          ? resuming
            ? 'Envío reanudado.'
            : 'Encuesta enviada.'
          : act === 'close'
            ? 'Encuesta cerrada.'
            : 'Encuesta borrada.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo completar.');
    }
  };
  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base">{s.name}</CardTitle>
          <Badge variant={s.status === 'sent' ? 'default' : 'outline'}>{STATUS[s.status]}</Badge>
        </div>
        <p className="text-xs text-muted-foreground">
          {s.sentAt
            ? `Enviada el ${formatDateTime(s.sentAt)}`
            : `Creada el ${formatDateTime(s.createdAt)}`}
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="break-words text-sm text-muted-foreground">{s.question}</p>
        {resuming && (
          <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            El envío se cortó: faltan {plural(s.pendingToSend, 'correo', 'correos')} por salir.
          </p>
        )}
        {s.status !== 'draft' && (
          <div className="flex items-end gap-4">
            <div>
              <p className="text-3xl font-semibold tabular-nums">{s.nps ?? '—'}</p>
              <p className="text-xs text-muted-foreground">NPS</p>
            </div>
            <p className="text-sm text-muted-foreground">
              {s.responses} de {s.sent} han respondido ·{' '}
              {plural(s.promoters, 'promotor', 'promotores')} ·{' '}
              {plural(s.passives, 'pasivo', 'pasivos')} ·{' '}
              {plural(s.detractors, 'detractor', 'detractores')}
            </p>
          </div>
        )}
        <div className="flex flex-wrap gap-1">
          {s.status !== 'draft' && (
            <Button size="sm" variant="outline" onClick={onOpen}>
              Ver respuestas
            </Button>
          )}
          {s.status === 'draft' && canEdit && (
            <Button size="sm" onClick={() => void run('send')}>
              <Send className="mr-1 size-3.5" /> Enviar
            </Button>
          )}
          {resuming && canEdit && (
            <Button size="sm" onClick={() => void run('send')}>
              <RotateCw className="mr-1 size-3.5" /> Reanudar envío
            </Button>
          )}
          {s.status === 'sent' && canEdit && (
            <Button size="sm" variant="outline" onClick={() => void run('close')}>
              <Lock className="mr-1 size-3.5" /> Cerrar
            </Button>
          )}
          {canEdit && (
            <Button
              size="icon"
              variant="ghost"
              aria-label="Borrar"
              title="Borrar"
              onClick={() => void run('delete')}
            >
              <Trash2 className="size-4" />
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function CreateDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateNpsSurvey();
  const [name, setName] = useState('');
  const [question, setQuestion] = useState(DEFAULT_QUESTION);
  const [segment, setSegment] = useState<AnnouncementSegment>({ audience: 'active' });
  const confirm = useConfirm();
  const dirty = name.trim() !== '' || question !== DEFAULT_QUESTION;
  // Escape o pulsar fuera no tiran lo escrito sin preguntar.
  const tryClose = async () => {
    if (
      !dirty ||
      (await confirm({ title: '¿Descartar la encuesta sin guardar?', destructive: true }))
    )
      onClose();
  };
  return (
    <Dialog open onOpenChange={(v) => !v && void tryClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Nueva encuesta</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="nps-name">Nombre (solo lo ves tú)</Label>
            <Input
              id="nps-name"
              value={name}
              maxLength={120}
              placeholder="NPS otoño 2026"
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="nps-q">Pregunta</Label>
            <Textarea
              id="nps-q"
              rows={2}
              value={question}
              maxLength={300}
              onChange={(e) => setQuestion(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label>A quién (propietarios con el email verificado)</Label>
            <SegmentBuilder value={segment} onChange={setSegment} commercial payingOnly />
            <p className="text-xs text-muted-foreground">
              Solo cuentas que pagan: las pruebas sin pagar y la cuenta de demostración quedan
              fuera, y las exentas solo si lo marcas. Quien se dio de baja de las novedades y
              ofertas no la recibe.
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => void tryClose()}>
            Cancelar
          </Button>
          <Button
            disabled={name.trim().length < 3 || question.trim().length < 10 || create.isPending}
            onClick={async () => {
              try {
                await create.mutateAsync({
                  name: name.trim(),
                  question: question.trim(),
                  segment: cleanSegment(segment),
                });
                toast.success('Encuesta creada como borrador. Envíala cuando quieras.');
                onClose();
              } catch (err) {
                toast.error(err instanceof ApiError ? err.body.message : 'No se pudo crear.');
              }
            }}
          >
            Crear
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ResultsDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const survey = useNpsSurvey(id);
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="break-words pr-6">
            {survey.data?.name ?? 'Respuestas'}
          </DialogTitle>
        </DialogHeader>
        {survey.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : survey.isError ? (
          <AdminError
            onRetry={() => void survey.refetch()}
            message="No se pudieron cargar las respuestas."
          />
        ) : (survey.data?.answers ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">Aún no ha respondido nadie.</p>
        ) : (
          <ul className="divide-y">
            {(survey.data?.answers ?? []).map((a) => (
              <li key={a.id} className="flex gap-3 py-2 text-sm">
                <span
                  className={`flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${
                    a.score >= 9
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                      : a.score >= 7
                        ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                        : 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300'
                  }`}
                >
                  {a.score}
                </span>
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/admin/tenants/${a.tenantId}`}
                    className="font-medium hover:underline"
                  >
                    {a.tenantName}
                  </Link>
                  <p className="break-words text-xs text-muted-foreground">
                    {a.email} · {formatDateTime(a.respondedAt)}
                  </p>
                  {a.comment && (
                    <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{a.comment}</p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
