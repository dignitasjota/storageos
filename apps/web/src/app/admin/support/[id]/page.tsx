'use client';

import {
  fillCannedText,
  SUPPORT_TICKET_CATEGORIES,
  SUPPORT_TICKET_TRANSITIONS,
  type AddTicketMessageInput,
  type SupportTicketCategory,
  type SupportTicketClosedReason,
  type SupportTicketDto,
  type SupportTicketMessageDto,
  type SupportTicketPriorityValue,
  type SupportTicketStatusValue,
  supportCategoryLabel,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { ResponseTime } from '@/components/admin/support-ticket-list';
import { useConfirm } from '@/components/confirm-provider';
import {
  AttachmentPicker,
  AttachmentList,
  uploadMessageAttachments,
} from '@/components/messages/attachments';
import { MessageText } from '@/components/messages/message-text';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useAdminAuthStore } from '@/lib/admin/auth-store';
import {
  presignAdminTicketAttachment,
  useAddAdminTicketMessage,
  useAdminSuperAdmins,
  useAdminSupportTicket,
  useSupportCannedResponses,
  useAssignTicket,
  useTransitionTicket,
  useUpdateAdminTicket,
} from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';

const STATUS_LABELS: Record<SupportTicketStatusValue, string> = {
  open: 'Abierto',
  in_progress: 'En curso',
  waiting_user: 'Esperando cliente',
  resolved: 'Resuelto',
  closed: 'Cerrado',
};

const PRIORITY_LABELS: Record<SupportTicketPriorityValue, string> = {
  low: 'Baja',
  normal: 'Normal',
  high: 'Alta',
  urgent: 'Urgente',
};

const CLOSED_REASON_LABELS: Record<SupportTicketClosedReason, string> = {
  tenant: 'lo cerró el negocio',
  admin: 'lo cerró el soporte',
  inactivity: 'cerrado sin respuesta del negocio',
  resolved: 'cerrado solo tras resolverlo',
};

export default function AdminSupportTicketPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const ticket = useAdminSupportTicket(id);
  const admin = useAdminAuthStore((s) => s.superAdmin);
  const admins = useAdminSuperAdmins();
  const confirm = useConfirm();

  const transition = useTransitionTicket();
  const assign = useAssignTicket();
  const update = useUpdateAdminTicket();

  if (ticket.isLoading) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!ticket.data) {
    const missing = ticket.error instanceof ApiError && ticket.error.statusCode === 404;
    return (
      <div className="space-y-3 px-4 py-4 sm:px-6 sm:py-6">
        <Link href="/admin/support" className="text-xs text-muted-foreground hover:underline">
          ← Volver a soporte
        </Link>
        {missing ? (
          <p className="text-sm text-muted-foreground">Este ticket no existe.</p>
        ) : (
          <AdminError
            message="No se pudo cargar el ticket."
            onRetry={() => void ticket.refetch()}
          />
        )}
      </div>
    );
  }

  const t = ticket.data;
  const lastUserName = [...(t.messages ?? [])]
    .reverse()
    .find((m) => m.authorUserName)?.authorUserName;
  const assignable = (admins.data ?? []).filter((a) => a.isActive && a.role !== 'sales');

  async function run(action: () => Promise<unknown>, ok: string) {
    try {
      await action();
      toast.success(ok);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo cambiar.');
    }
  }

  async function onTransition(status: SupportTicketStatusValue) {
    if (status === t.status) return;
    if (status === 'resolved' || status === 'closed') {
      const ok = await confirm({
        title: `¿Marcar el ticket como ${STATUS_LABELS[status].toLowerCase()}?`,
        description: 'Se avisa al negocio por correo y en su panel.',
        confirmLabel: STATUS_LABELS[status] === 'Resuelto' ? 'Resolver' : 'Cerrar',
      });
      if (!ok) return;
    }
    await run(
      () => transition.mutateAsync({ id: t.id, input: { status } }),
      `Ticket movido a ${STATUS_LABELS[status]}.`,
    );
  }

  const assignTo = (superAdminId: string | null) =>
    run(
      () => assign.mutateAsync({ id: t.id, input: { superAdminId } }),
      superAdminId ? 'Ticket asignado.' : 'Asignación retirada.',
    );

  const statusOptions = [t.status, ...SUPPORT_TICKET_TRANSITIONS[t.status]];
  const category = t.category ?? 'none';
  const legacyCategory =
    t.category && !(SUPPORT_TICKET_CATEGORIES as readonly string[]).includes(t.category);

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <Link href="/admin/support" className="text-xs text-muted-foreground hover:underline">
          ← Volver a soporte
        </Link>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">{t.subject}</h1>
        <p className="text-sm text-muted-foreground">
          <Link href={`/admin/tenants/${t.tenantId}`} className="hover:underline">
            {t.tenantName}
          </Link>{' '}
          · {t.tenantSlug} ·{' '}
          {t.openedByAdmin ? 'lo abrió el soporte' : `abierto por ${t.createdByName ?? 'alguien'}`}{' '}
          el {new Date(t.createdAt).toLocaleString('es-ES')} · <ResponseTime ticket={t} />
          {t.status === 'closed' && t.closedReason
            ? ` · ${CLOSED_REASON_LABELS[t.closedReason]}`
            : ''}
          {t.rating ? ` · Valoración: ${t.rating} de 5` : ''}
        </p>
        {t.ratingComment && (
          <p className="mt-1 text-sm text-muted-foreground">«{t.ratingComment}»</p>
        )}
      </div>

      {t.tenantGone && (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          El negocio está de baja: no recibirá la respuesta.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3 rounded-md border bg-card px-3 py-2">
        <LabeledSelect
          label="Estado"
          value={t.status}
          onChange={(v) => void onTransition(v as SupportTicketStatusValue)}
          options={statusOptions.map((s) => ({ value: s, label: STATUS_LABELS[s] }))}
        />
        <LabeledSelect
          label="Prioridad"
          value={t.priority}
          onChange={(v) =>
            void run(
              () =>
                update.mutateAsync({
                  id: t.id,
                  input: { priority: v as SupportTicketPriorityValue },
                }),
              'Prioridad cambiada.',
            )
          }
          options={(Object.keys(PRIORITY_LABELS) as SupportTicketPriorityValue[]).map((p) => ({
            value: p,
            label: PRIORITY_LABELS[p],
          }))}
        />
        <LabeledSelect
          label="Tema"
          value={category}
          onChange={(v) =>
            void run(
              () =>
                update.mutateAsync({
                  id: t.id,
                  input: { category: v === 'none' ? null : (v as SupportTicketCategory) },
                }),
              'Tema cambiado.',
            )
          }
          options={[
            { value: 'none', label: 'Sin tema' },
            ...(legacyCategory
              ? [{ value: t.category!, label: supportCategoryLabel(t.category) ?? t.category! }]
              : []),
            ...SUPPORT_TICKET_CATEGORIES.map((c) => ({
              value: c,
              label: supportCategoryLabel(c) ?? c,
            })),
          ]}
        />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <LabeledSelect
            label="Lo lleva"
            value={t.assignedAdminId ?? 'none'}
            onChange={(v) => void assignTo(v === 'none' ? null : v)}
            options={[
              { value: 'none', label: 'Nadie' },
              ...assignable.map((a) => ({ value: a.id, label: a.fullName })),
              ...(t.assignedAdminId && !assignable.some((a) => a.id === t.assignedAdminId)
                ? [{ value: t.assignedAdminId, label: t.assignedAdminName ?? 'Otra cuenta' }]
                : []),
            ]}
          />
          {admin && t.assignedAdminId !== admin.id && (
            <Button size="sm" variant="outline" onClick={() => void assignTo(admin.id)}>
              Asignármelo
            </Button>
          )}
        </div>
      </div>

      <TicketContext ticket={t} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Conversación</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {(t.messages ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">Sin mensajes todavía.</p>
          ) : (
            (t.messages ?? []).map((m) => <MessageBubble key={m.id} message={m} />)
          )}
        </CardContent>
      </Card>

      {t.status === 'closed' && (
        <p className="text-sm text-muted-foreground">
          Está cerrado: el cliente no puede contestar. Solo puedes dejar una nota interna o
          reabrirlo para responderle.
        </p>
      )}
      <ReplyForm
        ticketId={t.id}
        tenantName={t.tenantName}
        contactName={t.createdByName ?? lastUserName ?? null}
        closed={t.status === 'closed'}
      />
    </div>
  );
}

function LabeledSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-xs text-muted-foreground">{label}:</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="h-8 w-auto min-w-[130px] gap-1 text-xs" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Desde dónde escribió, con qué navegador, quién está en copia y qué le dijo el asistente. */
function TicketContext({ ticket }: { ticket: SupportTicketDto }) {
  const watchers = ticket.watchers ?? [];
  if (!ticket.pageUrl && !ticket.userAgent && !ticket.aiAnswer && watchers.length === 0) {
    return null;
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Contexto</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        {ticket.pageUrl && (
          <p>
            <span className="text-muted-foreground">Escribió desde: </span>
            <code className="break-all rounded bg-muted px-1 py-0.5 text-xs">{ticket.pageUrl}</code>
          </p>
        )}
        {(ticket.userAgent || ticket.screenSize) && (
          <p className="break-words">
            <span className="text-muted-foreground">Navegador: </span>
            {ticket.userAgent ?? 'desconocido'}
            {ticket.screenSize && (
              <span className="text-muted-foreground"> · ventana de {ticket.screenSize}</span>
            )}
          </p>
        )}
        {watchers.length > 0 && (
          <p>
            <span className="text-muted-foreground">En copia: </span>
            {watchers.map((w) => `${w.fullName} (${w.email})`).join(', ')}
          </p>
        )}
        {ticket.aiAnswer && (
          <div className="space-y-1 rounded-md border bg-muted/40 p-3">
            <p className="text-xs font-medium text-muted-foreground">
              Antes de abrirlo preguntó al asistente, que respondió:
            </p>
            <MessageText text={ticket.aiAnswer} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function MessageBubble({ message }: { message: SupportTicketMessageDto }) {
  const isAdmin = message.authorAdminId !== null;
  const authorName =
    message.authorAdminName ??
    message.authorUserName ??
    (message.isInternal ? 'Aviso automático' : 'Usuario eliminado');

  return (
    <div
      className={`rounded-md border px-3 py-2 text-sm ${
        message.isInternal
          ? 'border-yellow-200 bg-yellow-50/60 dark:border-yellow-900/50 dark:bg-yellow-900/10'
          : isAdmin
            ? 'bg-muted/40'
            : 'bg-card'
      }`}
    >
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {authorName} {isAdmin ? '(soporte)' : ''}
        </span>
        <span>
          {new Date(message.createdAt).toLocaleString('es-ES')}
          {message.isInternal && (
            <Badge variant="outline" className="ml-2">
              Nota interna
            </Badge>
          )}
        </span>
      </div>
      {message.body && <MessageText text={message.body} className="mt-1" />}
      <AttachmentList attachments={message.attachments} />
    </div>
  );
}

function ReplyForm({
  ticketId,
  tenantName,
  contactName,
  closed,
}: {
  ticketId: string;
  tenantName: string;
  contactName: string | null;
  closed: boolean;
}) {
  const add = useAddAdminTicketMessage();
  const canned = useSupportCannedResponses();
  const [files, setFiles] = useState<File[]>([]);
  // Sin resolver: la respuesta puede ir solo con el adjunto.
  const form = useForm<AddTicketMessageInput>({
    defaultValues: { body: '', isInternal: false },
  });

  async function onSubmit(values: AddTicketMessageInput) {
    const body = values.body.trim();
    if (!body && files.length === 0) {
      form.setError('body', { message: 'Escribe un mensaje o adjunta un archivo' });
      return;
    }
    try {
      const attachments = await uploadMessageAttachments(files, (mime) =>
        presignAdminTicketAttachment(ticketId, mime),
      );
      await add.mutateAsync({
        id: ticketId,
        input: {
          ...values,
          isInternal: closed || values.isInternal,
          body,
          attachments,
        },
      });
      form.reset({ body: '', isInternal: false });
      setFiles([]);
      toast.success('Mensaje añadido.');
    } catch (err) {
      if (err instanceof ApiError) toast.error(err.body.message);
      else toast.error('Error de red.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Responder</CardTitle>
      </CardHeader>
      <CardContent>
        <Form {...form}>
          <form className="space-y-3" onSubmit={form.handleSubmit(onSubmit)} noValidate>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value=""
                onValueChange={(id) => {
                  const r = canned.data?.find((c) => c.id === id);
                  if (!r) return;
                  const text = fillCannedText(r.body, {
                    empresa: tenantName,
                    nombre: contactName,
                  });
                  const current = form.getValues('body');
                  form.setValue('body', current ? `${current}\n\n${text}` : text, {
                    shouldValidate: true,
                  });
                }}
              >
                <SelectTrigger className="h-8 w-full text-xs sm:w-64">
                  <SelectValue
                    placeholder={
                      canned.data && canned.data.length > 0
                        ? 'Insertar respuesta guardada…'
                        : 'Sin respuestas guardadas'
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  {(canned.data ?? []).map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Link
                href="/admin/support/canned"
                className="text-xs text-muted-foreground hover:underline"
              >
                Gestionar respuestas
              </Link>
            </div>
            <FormField
              control={form.control}
              name="body"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="sr-only">Mensaje</FormLabel>
                  <FormControl>
                    <Textarea {...field} rows={5} placeholder="Escribe tu respuesta..." />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <FormField
                control={form.control}
                name="isInternal"
                render={({ field }) => (
                  <FormItem className="flex items-center gap-2 space-y-0">
                    <FormControl>
                      <Checkbox
                        checked={closed || field.value}
                        disabled={closed}
                        onCheckedChange={(v) => field.onChange(v === true)}
                      />
                    </FormControl>
                    <FormLabel className="text-sm font-normal">
                      Nota interna (no visible al tenant)
                    </FormLabel>
                  </FormItem>
                )}
              />
              <div className="flex items-center gap-2">
                <AttachmentPicker
                  files={files}
                  onChange={setFiles}
                  disabled={form.formState.isSubmitting}
                />
                <Button type="submit" disabled={form.formState.isSubmitting}>
                  Enviar
                </Button>
              </div>
            </div>
          </form>
        </Form>
      </CardContent>
    </Card>
  );
}
