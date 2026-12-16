'use client';

import { MESSAGE_THREAD_PAGE } from '@storageos/shared';
import { Loader2, MessageCircle, Send } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import type {
  CustomerMessageDto,
  MessageAttachmentUploadDto,
  OpeningHours,
  PortalMessageHoursDto,
  PortalSessionDto,
} from '@storageos/shared';

import {
  AttachmentList,
  AttachmentPicker,
  uploadMessageAttachments,
} from '@/components/messages/attachments';
import { MessageText } from '@/components/messages/message-text';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { ApiError, apiFetchResponse } from '@/lib/auth/api';
import { portalApiFetch } from '@/lib/portal/portal-fetch';
import { listenRealtime } from '@/lib/realtime/stream';

/** Lo que se está escribiendo (vive en la página: cambiar de pestaña no lo pierde). */
export interface ChatDraft {
  text: string;
  files: File[];
}

export function ChatCard({
  session,
  draft,
  onDraftChange,
}: {
  session: PortalSessionDto;
  draft: ChatDraft;
  onDraftChange: (draft: ChatDraft) => void;
}) {
  const t = useTranslations('portal.consume.chat');
  const { locale } = usePortalLocale();
  const [latest, setLatest] = useState<CustomerMessageDto[]>([]);
  const [older, setOlder] = useState<CustomerMessageDto[]>([]);
  const [moreOlder, setMoreOlder] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const { text, files } = draft;
  const setText = (value: string) => onDraftChange({ text: value, files });
  const setFiles = (value: File[]) => onDraftChange({ text, files: value });
  const listRef = useRef<HTMLDivElement>(null);
  const [hours, setHours] = useState<PortalMessageHoursDto | null>(null);

  useEffect(() => {
    portalApiFetch<PortalMessageHoursDto>('/portal/me/messages/hours', {
      headers: { Authorization: `Bearer ${session.accessToken}` },
      requiresAuth: false,
    })
      .then(setHours)
      .catch(() => undefined);
  }, [session.accessToken]);

  /** «Lun 9:00-18:00, Mar …» con los días que se atiende. */
  function hoursText(value: OpeningHours): string {
    const names = new Intl.DateTimeFormat(intlLocaleForPortal(locale), { weekday: 'short' });
    // El 4 de enero de 2027 es lunes.
    return (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const)
      .map((key, i) => {
        const day = value[key];
        if (!day) return null;
        const second = day.open2 ? ` / ${day.open2}-${day.close2}` : '';
        return `${names.format(new Date(2027, 0, 4 + i))} ${day.open}-${day.close}${second}`;
      })
      .filter(Boolean)
      .join(', ');
  }

  const load = useCallback(async () => {
    // En segundo plano no se pide: pedirlos los daría por leídos sin verlos.
    if (document.visibilityState === 'hidden') return;
    try {
      const list = await portalApiFetch<CustomerMessageDto[]>('/portal/me/messages', {
        headers: { Authorization: `Bearer ${session.accessToken}` },
        requiresAuth: false,
      });
      // Se suman a los que ya había: si no, al llegar uno nuevo desaparecería
      // el más antiguo de la última página y quedaría un hueco.
      setLatest((prev) => {
        const fresh = new Map(list.map((m) => [m.id, m]));
        const overlaps = prev.some((m) => fresh.has(m.id));
        if (!overlaps && list.length >= MESSAGE_THREAD_PAGE) return list;
        return [...prev.filter((m) => !fresh.has(m.id)), ...list].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt),
        );
      });
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, [session.accessToken]);

  const messages = useMemo(() => {
    const seen = new Set(latest.map((m) => m.id));
    return [...older.filter((m) => !seen.has(m.id)), ...latest];
  }, [older, latest]);

  async function loadOlder() {
    const first = messages[0];
    if (!first) return;
    setLoadingOlder(true);
    try {
      const page = await portalApiFetch<CustomerMessageDto[]>(
        `/portal/me/messages?before=${first.id}`,
        { headers: { Authorization: `Bearer ${session.accessToken}` }, requiresAuth: false },
      );
      setOlder((prev) => [...page, ...prev]);
      if (page.length < MESSAGE_THREAD_PAGE) setMoreOlder(false);
    } catch {
      toast.error(t('loadError'));
    } finally {
      setLoadingOlder(false);
    }
  }

  // Las respuestas llegan por el canal en vivo; el sondeo queda de respaldo.
  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 60_000);
    const abort = new AbortController();
    void listenRealtime(
      (signal) =>
        apiFetchResponse('/portal/me/stream', {
          signal,
          headers: { Authorization: `Bearer ${session.accessToken}` },
          requiresAuth: false,
        }),
      () => void load(),
      () => undefined,
      abort.signal,
    );
    const onVisible = () => void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(id);
      abort.abort();
    };
  }, [load, session.accessToken]);

  // Baja al final cuando llega uno nuevo (no al pedir los anteriores), sin
  // mover la página.
  const lastId = latest.at(-1)?.id;
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [lastId]);

  async function send() {
    const body = text.trim();
    if (!body && files.length === 0) return;
    setSending(true);
    try {
      const headers = { Authorization: `Bearer ${session.accessToken}` };
      const attachments = await uploadMessageAttachments(files, (mimeType) =>
        portalApiFetch<MessageAttachmentUploadDto>('/portal/me/messages/upload-url', {
          method: 'POST',
          json: { mimeType },
          headers,
          requiresAuth: false,
        }),
      );
      const created = await portalApiFetch<CustomerMessageDto>('/portal/me/messages', {
        method: 'POST',
        json: { body, attachments },
        headers,
        requiresAuth: false,
      });
      setLatest((m) => [...m, created]);
      onDraftChange({ text: '', files: [] });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('sendError'));
    } finally {
      setSending(false);
    }
  }

  return (
    <Card id="portal-team-chat">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <MessageCircle className="h-5 w-5 text-muted-foreground" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('subtitle')}</CardDescription>
        {hours?.hours && (
          <p className="text-xs text-muted-foreground">
            {t(hours.openNow ? 'openNow' : 'closedNow')} {hoursText(hours.hours)}
          </p>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {loadFailed && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            <span>{t('loadError')}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => void load()}>
              {t('retry')}
            </Button>
          </div>
        )}
        <div ref={listRef} className="max-h-72 space-y-2 overflow-y-auto rounded-md border p-3">
          {moreOlder && latest.length >= MESSAGE_THREAD_PAGE && (
            <div className="text-center">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={loadOlder}
                disabled={loadingOlder}
              >
                {t('older')}
              </Button>
            </div>
          )}
          {messages.length === 0 && !loadFailed ? (
            <p className="py-4 text-center text-sm text-muted-foreground">{t('empty')}</p>
          ) : (
            messages.map((m) => (
              <div
                key={m.id}
                className={`flex ${m.senderType === 'customer' ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[80%] rounded-lg px-3 py-2 text-sm ${
                    m.senderType === 'customer'
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-muted text-foreground'
                  }`}
                >
                  {m.isAuto && (
                    <p className="text-[10px] font-medium uppercase tracking-wide opacity-60">
                      {t('auto')}
                    </p>
                  )}
                  {m.senderType === 'staff' && m.senderName && (
                    <p className="text-xs font-medium opacity-70">{m.senderName}</p>
                  )}
                  {m.body && <MessageText text={m.body} />}
                  <AttachmentList attachments={m.attachments} />
                  <p className="mt-0.5 text-[10px] opacity-60">
                    {new Date(m.createdAt).toLocaleString(intlLocaleForPortal(locale), {
                      day: '2-digit',
                      month: '2-digit',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                    {m.senderType === 'customer' && m.readAt ? ` · ${t('seen')}` : ''}
                  </p>
                </div>
              </div>
            ))
          )}
        </div>
        {/* El campo ocupa su línea: los adjuntos se reparten debajo. */}
        <div className="flex flex-wrap items-center gap-2">
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder={t('inputPlaceholder')}
            maxLength={5000}
            rows={2}
            className="min-h-10 basis-full resize-none"
          />
          <AttachmentPicker
            files={files}
            onChange={setFiles}
            disabled={sending}
            label={t('attach')}
            texts={{ wrongType: t('attachType'), tooBig: t('attachSize') }}
          />
          <Button
            onClick={send}
            disabled={sending || (!text.trim() && files.length === 0)}
            aria-label={t('send')}
            className="ml-auto"
          >
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
