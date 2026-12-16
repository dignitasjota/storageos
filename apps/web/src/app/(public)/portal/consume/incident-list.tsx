'use client';

import {
  PORTAL_INCIDENT_REOPEN_DAYS,
  type MessageAttachmentUploadDto,
  type PortalFacilityNoticeDto,
  type PortalIncidentDto,
  type PortalSessionDto,
} from '@storageos/shared';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import {
  AttachmentList,
  AttachmentPicker,
  uploadMessageAttachments,
} from '@/components/messages/attachments';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '@/lib/auth/api';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

const STATUS_KEYS = {
  reported: 'statusReported',
  investigating: 'statusInvestigating',
  resolved: 'statusResolved',
  dismissed: 'statusDismissed',
} as const;

/** Problemas generales del local que el negocio ya conoce. */
export function FacilityNotices({ session }: { session: PortalSessionDto }) {
  const t = useTranslations('portal.consume.incidents');
  const { locale } = usePortalLocale();
  const [notices, setNotices] = useState<PortalFacilityNoticeDto[]>([]);

  useEffect(() => {
    portalApiFetch<PortalFacilityNoticeDto[]>('/portal/me/incidents/notices', {
      headers: { Authorization: `Bearer ${session.accessToken}` },
      requiresAuth: false,
    })
      .then(setNotices)
      .catch(() => undefined);
  }, [session.accessToken]);

  if (notices.length === 0) return null;
  return (
    <ul className="space-y-2">
      {notices.map((n) => (
        <li
          key={n.id}
          className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0">
            <p className="font-medium">
              {n.facilityName}: {t('knownProblem')}
            </p>
            <p className="whitespace-pre-wrap">{n.text}</p>
            {n.expectedDate && (
              <p className="text-xs">
                {t('expectedOn', {
                  date: new Date(`${n.expectedDate}T12:00:00`).toLocaleDateString(
                    intlLocaleForPortal(locale),
                    { day: 'numeric', month: 'long' },
                  ),
                })}
              </p>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Contestar en una incidencia abierta, o reabrir una cerrada hace poco. */
function IncidentReply({
  session,
  incident,
  onChange,
}: {
  session: PortalSessionDto;
  incident: PortalIncidentDto;
  onChange: (incident: PortalIncidentDto) => void;
}) {
  const t = useTranslations('portal.consume.incidents');
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const closed = incident.status === 'resolved' || incident.status === 'dismissed';
  if (closed && !incident.canReopen) return null;

  async function send() {
    setBusy(true);
    const headers = { Authorization: `Bearer ${session.accessToken}` };
    try {
      const photos = await uploadMessageAttachments(files.slice(0, 4), (mimeType) =>
        portalApiFetch<MessageAttachmentUploadDto>('/portal/me/incidents/photo-upload-url', {
          method: 'POST',
          json: { mimeType },
          headers,
          requiresAuth: false,
        }),
      );
      const updated = await portalApiFetch<PortalIncidentDto>(
        `/portal/me/incidents/${incident.id}/${closed ? 'reopen' : 'comments'}`,
        {
          method: 'POST',
          json: { body: text.trim(), ...(photos.length > 0 ? { photos } : {}) },
          headers,
          requiresAuth: false,
        },
      );
      onChange(updated);
      setText('');
      setFiles([]);
      toast.success(t(closed ? 'reopened' : 'replySent'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('error'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      {closed && (
        <p className="text-xs text-muted-foreground">
          {t('reopenHint', { days: PORTAL_INCIDENT_REOPEN_DAYS })}
        </p>
      )}
      <Textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t(closed ? 'reopenPlaceholder' : 'replyPlaceholder')}
        maxLength={2000}
        rows={2}
        className="text-base sm:text-sm"
      />
      <div className="flex flex-wrap items-center gap-2">
        <AttachmentPicker
          files={files}
          onChange={(f) => setFiles(f.slice(0, 4))}
          disabled={busy}
          label={t('attach')}
          texts={{ wrongType: t('attachType'), tooBig: t('attachSize') }}
        />
        <Button
          size="sm"
          className="ml-auto"
          disabled={busy || !text.trim()}
          onClick={() => void send()}
        >
          {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
          {t(closed ? 'reopen' : 'reply')}
        </Button>
      </div>
    </div>
  );
}

export function IncidentList({
  session,
  incidents,
  onChange,
}: {
  session: PortalSessionDto;
  incidents: PortalIncidentDto[];
  onChange: (incident: PortalIncidentDto) => void;
}) {
  const t = useTranslations('portal.consume.incidents');
  const { locale } = usePortalLocale();
  const [open, setOpen] = useState<string | null>(null);
  const date = (iso: string, year = false) =>
    new Date(iso).toLocaleDateString(intlLocaleForPortal(locale), {
      day: 'numeric',
      month: 'long',
      ...(year ? { year: 'numeric' } : {}),
    });

  if (incidents.length === 0) return null;
  return (
    <ul className="space-y-3 border-t pt-3">
      {incidents.map((i) => (
        <li key={i.id} className="space-y-1 text-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="line-clamp-1">{i.title}</span>
            <Badge variant={i.status === 'resolved' ? 'default' : 'secondary'}>
              {t(STATUS_KEYS[i.status as keyof typeof STATUS_KEYS] ?? 'statusReported')}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {t('sentOn', { date: date(i.createdAt) })}
            {i.unitCode ? ` · ${t('unit', { code: i.unitCode })}` : ''}
            {` · ${t(`categories.${i.category}` as 'categories.other')}`}
          </p>
          {i.expectedDate && (
            <p className="text-xs font-medium">
              {t('expectedOn', { date: date(`${i.expectedDate}T12:00:00`) })}
            </p>
          )}
          <button
            type="button"
            className="text-xs font-medium text-primary underline-offset-2 hover:underline"
            aria-expanded={open === i.id}
            onClick={() => setOpen(open === i.id ? null : i.id)}
          >
            {t(open === i.id ? 'hideDetail' : 'detail')}
            {i.comments.length > 0 ? ` (${i.comments.length})` : ''}
          </button>
          {i.closedAt && (
            <p className="text-xs text-muted-foreground">
              {t('closedOn', { date: date(i.closedAt, true) })}
            </p>
          )}
          {i.resolution && (
            <p className="whitespace-pre-wrap rounded-md bg-muted/50 p-2 text-xs">
              <span className="font-medium">{t('resolution')}: </span>
              {i.resolution}
            </p>
          )}
          {open === i.id && (
            <div className="space-y-2">
              {i.description && (
                <p className="whitespace-pre-wrap text-sm text-muted-foreground">{i.description}</p>
              )}
              {i.photos.length > 0 && (
                <div className="flex flex-wrap gap-2" aria-label={t('photos')}>
                  <AttachmentList attachments={i.photos} />
                </div>
              )}
              {i.comments.map((c) => (
                <div
                  key={c.id}
                  className={`rounded-md p-2 text-xs ${c.fromCustomer ? 'ml-6 border' : 'mr-6 bg-muted'}`}
                >
                  <p className="font-medium">
                    {t(c.fromCustomer ? 'you' : 'team')} · {date(c.createdAt)}
                  </p>
                  <p className="whitespace-pre-wrap">{c.body}</p>
                  <AttachmentList attachments={c.photos} />
                </div>
              ))}
              <IncidentReply session={session} incident={i} onChange={onChange} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
