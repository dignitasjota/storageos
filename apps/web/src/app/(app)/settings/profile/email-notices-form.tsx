'use client';

import {
  PLATFORM_NEWS_SCOPE_TEXT,
  STAFF_EMAIL_KINDS,
  STAFF_EMAIL_LABELS,
  type StaffEmailKind,
} from '@storageos/shared';
import { useMutation } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { ApiError, apiFetch } from '@/lib/auth/api';
import {
  useMyEmailNotices,
  useSetMyPlatformNews,
  useUpdateMyEmailNotices,
} from '@/lib/email-domain/hooks';
import { formatDate } from '@/lib/format';

/** Qué avisos por correo recibe el usuario (cada miembro del equipo decide). */
export function EmailNoticesForm() {
  const { data } = useMyEmailNotices();
  const update = useUpdateMyEmailNotices();
  const setNews = useSetMyPlatformNews();
  const sendTest = useMutation({
    mutationFn: () =>
      apiFetch<{ sent: boolean }>('/dashboard/today/daily-summary/test', { method: 'POST' }),
  });

  async function testSummary() {
    try {
      const r = await sendTest.mutateAsync();
      if (r.sent) toast.success('Te hemos enviado el resumen de hoy.');
      else toast.error('No se ha podido enviar (¿tu email está verificado?).');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  async function toggle(kind: StaffEmailKind, on: boolean) {
    try {
      await update.mutateAsync({ [kind]: on });
      toast.success(on ? 'Recibirás este aviso.' : 'Ya no recibirás este aviso.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  async function toggleNews(on: boolean) {
    try {
      await setNews.mutateAsync(on);
      toast.success(
        on
          ? 'Volverás a recibir las novedades y ofertas de TrasterOS.'
          : 'Ya no recibirás las novedades y ofertas de TrasterOS.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  if (!data) return <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />;
  const news = data.platformNews;
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Elige qué te llega a tu email. El aviso dentro de la app sigue llegando igual. Si tienes
        locales asignados, solo recibes los de tus locales.
      </p>
      {STAFF_EMAIL_KINDS.filter((k) => k !== 'product_updates_digest').map((kind) => {
        const offByTenant = data.disabledByTenant.includes(kind);
        return (
          <div key={kind} className="flex items-start gap-3">
            <Checkbox
              id={`me-${kind}`}
              checked={data.notices[kind] && !offByTenant}
              disabled={offByTenant || update.isPending}
              onCheckedChange={(v) => void toggle(kind, v === true)}
            />
            <Label htmlFor={`me-${kind}`} className="font-normal leading-snug">
              <span className="font-medium">{STAFF_EMAIL_LABELS[kind].label}</span>
              <span className="block text-sm text-muted-foreground">
                {offByTenant
                  ? 'Desactivado para toda la empresa en Ajustes → Correo.'
                  : STAFF_EMAIL_LABELS[kind].description}
              </span>
              {kind === 'daily_summary' && (
                <Button
                  type="button"
                  variant="link"
                  className="h-auto p-0 text-sm"
                  disabled={sendTest.isPending}
                  onClick={(e) => {
                    e.preventDefault();
                    void testSummary();
                  }}
                >
                  Enviármelo ahora para ver cómo es
                </Button>
              )}
            </Label>
          </div>
        );
      })}
      <div className="flex items-start gap-3 border-t pt-4">
        <Checkbox
          id="me-platform-news"
          checked={news.subscribed}
          disabled={setNews.isPending}
          onCheckedChange={(v) => void toggleNews(v === true)}
        />
        <Label htmlFor="me-platform-news" className="font-normal leading-snug">
          <span className="font-medium">Novedades y ofertas de TrasterOS</span>
          <span className="block text-sm text-muted-foreground">
            {PLATFORM_NEWS_SCOPE_TEXT} Los avisos de tu cuenta y de tu suscripción llegan siempre.
          </span>
          {news.optOut ? (
            <span className="mt-1 block text-sm text-amber-700 dark:text-amber-300">
              {news.optOut.source === 'spam_complaint'
                ? `Marcaste un correo de TrasterOS como spam el ${formatDate(news.optOut.optedOutAt)} y dejamos de enviártelas. Si fue sin querer, vuelve a marcarlo.`
                : `Te diste de baja el ${formatDate(news.optOut.optedOutAt)}.`}{' '}
              La baja vale para tu dirección (también en otras cuentas con el mismo email).
            </span>
          ) : news.digestDisabledByTenant ? (
            <span className="mt-1 block text-sm text-muted-foreground">
              El resumen mensual está desactivado para toda la empresa en Ajustes → Correo.
            </span>
          ) : null}
        </Label>
      </div>
    </div>
  );
}
