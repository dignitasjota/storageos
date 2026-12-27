'use client';

import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { toast } from 'sonner';

import type { PortalSecurityCodePurpose, PortalSessionDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError } from '@/lib/auth/api';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

/** Pide el código que se envía al email de la ficha y lo recoge. */
export function SecurityCodeField({
  session,
  purpose,
  email,
  value,
  onChange,
}: {
  session: PortalSessionDto;
  purpose: PortalSecurityCodePurpose;
  email: string;
  value: string;
  onChange: (code: string) => void;
}) {
  const t = useTranslations('portal.consume.profile.code');
  const id = useId();
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);

  async function send() {
    setSending(true);
    try {
      await portalApiFetch('/portal/me/security-code', {
        method: 'POST',
        json: { purpose },
        headers: { Authorization: `Bearer ${session.accessToken}` },
        requiresAuth: false,
      });
      setSent(true);
      toast.success(t('sent', { email }));
    } catch (err) {
      const tooMany = err instanceof ApiError && err.statusCode === 429;
      toast.error(tooMany ? t('tooMany') : t('sendError'));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">{t('help', { email })}</p>
      <Button type="button" size="sm" variant="outline" disabled={sending} onClick={send}>
        {sending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
        {sent ? t('resend') : t('send')}
      </Button>
      <div className="space-y-1">
        <Label htmlFor={id} className="text-xs text-muted-foreground">
          {t('label')}
        </Label>
        <Input
          id={id}
          value={value}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, ''))}
          className="text-base sm:text-sm"
        />
      </div>
    </div>
  );
}
