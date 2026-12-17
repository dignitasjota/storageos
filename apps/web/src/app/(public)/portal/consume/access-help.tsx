'use client';

import { LifeBuoy, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import type {
  PortalAccessHelpInput,
  PortalDoorDto,
  PortalIncidentDto,
  PortalSessionDto,
} from '@storageos/shared';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '@/lib/auth/api';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

const PROBLEMS = ['code', 'door', 'phone', 'other'] as const;
const select =
  'flex h-10 w-full rounded-md border border-input bg-background px-3 text-base sm:text-sm';

/** «No puedo entrar»: avisa al equipo como urgente, con la puerta y lo que pasa. */
export function AccessHelp({
  session,
  onSent,
}: {
  session: PortalSessionDto;
  onSent: (incident: PortalIncidentDto) => void;
}) {
  const t = useTranslations('portal.consume.accessHelp');
  const [open, setOpen] = useState(false);
  const [doors, setDoors] = useState<PortalDoorDto[]>([]);
  const [deviceId, setDeviceId] = useState('');
  const [problem, setProblem] = useState<PortalAccessHelpInput['problem']>('code');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    portalApiFetch<PortalDoorDto[]>('/portal/me/doors', {
      headers: { Authorization: `Bearer ${session.accessToken}` },
      requiresAuth: false,
    })
      .then((list) => {
        setDoors(list);
        if (list.length === 1) setDeviceId(list[0]!.id);
      })
      .catch(() => undefined);
  }, [open, session.accessToken]);

  async function send() {
    setBusy(true);
    try {
      const incident = await portalApiFetch<PortalIncidentDto>('/portal/me/access-help', {
        method: 'POST',
        json: {
          problem,
          ...(deviceId ? { deviceId } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
        headers: { Authorization: `Bearer ${session.accessToken}` },
        requiresAuth: false,
      });
      onSent(incident);
      setOpen(false);
      setNote('');
      toast.success(t('sent'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('error'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="outline" className="w-full" onClick={() => setOpen(true)}>
        <LifeBuoy className="mr-2 h-4 w-4" /> {t('button')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('description')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="help-problem">{t('problem')}</Label>
              <select
                id="help-problem"
                className={select}
                value={problem}
                onChange={(e) => setProblem(e.target.value as PortalAccessHelpInput['problem'])}
              >
                {PROBLEMS.map((p) => (
                  <option key={p} value={p}>
                    {t(`problems.${p}`)}
                  </option>
                ))}
              </select>
            </div>
            {doors.length > 0 && (
              <div className="space-y-1">
                <Label htmlFor="help-door">{t('door')}</Label>
                <select
                  id="help-door"
                  className={select}
                  value={deviceId}
                  onChange={(e) => setDeviceId(e.target.value)}
                >
                  <option value="">{t('anyDoor')}</option>
                  {doors.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} · {d.facilityName}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <Textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('note')}
              maxLength={500}
              rows={2}
              className="text-base sm:text-sm"
            />
            <Button className="w-full" disabled={busy} onClick={() => void send()}>
              {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {t('send')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
