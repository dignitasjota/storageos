'use client';

import { DoorOpen, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { PortalDoorDto, PortalOpenDoorResultDto, PortalSessionDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

export function DoorOpenCard({ session }: { session: PortalSessionDto }) {
  const t = useTranslations('portal.consume.doorOpen');
  const [doors, setDoors] = useState<PortalDoorDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [opening, setOpening] = useState<string | null>(null);
  const authHeaders = { Authorization: `Bearer ${session.accessToken}` };

  useEffect(() => {
    let cancelled = false;
    portalApiFetch<PortalDoorDto[]>('/portal/me/doors', {
      headers: authHeaders,
      requiresAuth: false,
    })
      .then((list) => {
        if (!cancelled) setDoors(list);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.accessToken, attempt]);

  async function open(door: PortalDoorDto) {
    setOpening(door.id);
    try {
      const res = await portalApiFetch<PortalOpenDoorResultDto>(
        `/portal/me/doors/${door.id}/open`,
        {
          method: 'POST',
          headers: authHeaders,
          requiresAuth: false,
        },
      );
      if (res.opened) toast.success(res.message);
      else toast.error(res.message);
    } catch {
      toast.error(t('openError'));
    } finally {
      setOpening(null);
    }
  }

  // Un fallo no es «sin puertas»: es lo que más urge en el portal.
  if (failed) {
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4 text-sm">
          <p>{t('loadError')}</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setFailed(false);
              setAttempt((n) => n + 1);
            }}
          >
            {t('retry')}
          </Button>
        </CardContent>
      </Card>
    );
  }

  // Sin puertas configuradas (o sin apertura remota) → no mostramos la card.
  if (!doors || doors.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <DoorOpen className="h-5 w-5 text-primary" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('subtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {doors.map((d) => (
          <div key={d.id} className="flex items-center justify-between gap-3 rounded-md border p-3">
            <div>
              <p className="font-medium">{d.name}</p>
              <p className="text-xs text-muted-foreground">{d.facilityName}</p>
            </div>
            <Button onClick={() => open(d)} disabled={opening === d.id}>
              {opening === d.id ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : (
                <DoorOpen className="mr-1 h-4 w-4" />
              )}
              {t('openButton')}
            </Button>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
