'use client';

import { CreditCard, Eye, EyeOff, Lock, RefreshCw, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { QRCodeSVG } from 'qrcode.react';
import { useState } from 'react';

import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import type { PortalAccessCredentialDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';

/**
 * Un acceso del inquilino. El PIN y el QR se ocultan hasta pulsar «Mostrar»
 * (alguien puede estar mirando la pantalla). Si está suspendido se explica por
 * qué y, si es por una factura, cuánto falta para recuperarlo.
 */
export function AccessCredentialItem({
  credential: c,
  regenerating,
  onRegenerate,
  onRemove,
  onPay,
  readOnly = false,
}: {
  credential: PortalAccessCredentialDto;
  regenerating: boolean;
  onRegenerate: () => void;
  onRemove: () => void;
  onPay: () => void;
  /** Solo ver: sin pagar, cambiar ni quitar. */
  readOnly?: boolean;
}) {
  const t = useTranslations('portal.consume.access');
  // Puertas con gateway: se teclea el número de usuario delante del PIN.
  const keypad = c.method === 'pin' ? (c.keypad ?? []) : [];
  const { locale } = usePortalLocale();
  const [shown, setShown] = useState(false);
  // Cambiar el código deja sin valer el anterior: se pide confirmación.
  const [confirming, setConfirming] = useState<'regenerate' | 'remove' | null>(null);
  const physical = c.method === 'rfid' || c.method === 'face';
  const title =
    c.label ??
    (c.method === 'qr'
      ? t('qrLabel')
      : c.method === 'rfid'
        ? t('cardLabel')
        : c.method === 'face'
          ? t('faceLabel')
          : t('pinLabel'));
  const when = (iso: string) =>
    new Date(iso).toLocaleString(intlLocaleForPortal(locale), {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });

  if (c.suspension) {
    const s = c.suspension;
    return (
      <li className="space-y-2 rounded-md border border-red-300 bg-red-50 p-4 text-sm text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
        <p className="flex items-center gap-2 font-medium">
          <Lock className="size-4" /> {title} · {t('suspendedTitle')}
        </p>
        <p>
          {s.unpaid
            ? (s.invoiceCount ?? 0) > 1 && s.pending
              ? t('suspendedUnpaidMany', {
                  count: s.invoiceCount ?? 0,
                  amount: s.pending.toLocaleString(intlLocaleForPortal(locale), {
                    style: 'currency',
                    currency: 'EUR',
                  }),
                })
              : s.invoiceNumber && s.pending
                ? t('suspendedUnpaid', {
                    number: s.invoiceNumber,
                    amount: s.pending.toLocaleString(intlLocaleForPortal(locale), {
                      style: 'currency',
                      currency: 'EUR',
                    }),
                  })
                : t('suspendedUnpaidGeneric')
            : t('suspendedOther')}
        </p>
        {s.unpaid && !readOnly && (
          <Button size="sm" variant="destructive" onClick={onPay}>
            {t('payToRestore')}
          </Button>
        )}
      </li>
    );
  }

  const confirmation = confirming && (
    <div className="mt-2 space-y-2 rounded-md border bg-muted/40 p-2 text-xs">
      <p>{confirming === 'regenerate' ? t('confirmRegenerate') : t('confirmRemove')}</p>
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="destructive"
          onClick={() => {
            const action = confirming;
            setConfirming(null);
            if (action === 'regenerate') onRegenerate();
            else onRemove();
          }}
        >
          {confirming === 'regenerate' ? t('regenerate') : t('remove')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>
          {t('cancel')}
        </Button>
      </div>
    </div>
  );
  const validity = (
    <>
      {c.activating && (
        <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">{t('activating')}</p>
      )}
      {c.validFrom && (
        <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
          {t('validFrom', { date: when(c.validFrom) })}
        </p>
      )}
      {c.expiresAt && (
        <p className="mt-2 text-xs text-muted-foreground">
          {t('expiresAt', { date: when(c.expiresAt) })}
        </p>
      )}
    </>
  );

  if (physical) {
    return (
      <li className="space-y-2 rounded-md border p-4 text-sm">
        <p className="flex items-center gap-2 font-medium">
          <CreditCard className="size-4" /> {title}
        </p>
        <p className="text-xs text-muted-foreground">
          {c.method === 'face' ? t('faceHint') : t('cardHint')}
        </p>
        {validity}
      </li>
    );
  }

  return (
    <li className="rounded-md border p-4">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-sm font-medium">{title}</span>
        <div className="flex items-center">
          {c.value !== null && (
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setShown((v) => !v)}
              aria-label={shown ? t('hide') : t('show')}
              title={shown ? t('hide') : t('show')}
            >
              {shown ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </Button>
          )}
          {!c.expiresAt && !readOnly && (
            <Button
              variant="ghost"
              size="icon"
              title={t('regenerate')}
              disabled={regenerating}
              onClick={() => setConfirming('regenerate')}
              aria-label={t('regenerate')}
            >
              <RefreshCw className={`h-4 w-4 ${regenerating ? 'animate-spin' : ''}`} />
            </Button>
          )}
          {c.removable && !readOnly && (
            <Button
              variant="ghost"
              size="icon"
              title={t('remove')}
              onClick={() => setConfirming('remove')}
              aria-label={t('remove')}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>
      {c.value === null ? (
        <p className="text-xs text-muted-foreground">{t('legacyCredential')}</p>
      ) : !shown ? (
        <button
          type="button"
          onClick={() => setShown(true)}
          className="flex w-full flex-col items-center gap-1 rounded-md bg-muted/50 py-6 text-sm text-muted-foreground hover:bg-muted"
        >
          <span className="font-mono text-2xl tracking-[0.3em]">
            {c.method === 'qr' ? '▦▦▦' : keypad[0] ? `${keypad[0].number}#••••#` : '••••••'}
          </span>
          {t('tapToShow')}
        </button>
      ) : c.method === 'qr' ? (
        <div className="flex flex-col items-center gap-2">
          <div className="rounded bg-white p-2">
            <QRCodeSVG value={c.value} size={148} />
          </div>
          <span className="break-all text-center font-mono text-[10px] text-muted-foreground">
            {c.value}
          </span>
        </div>
      ) : keypad.length > 0 ? (
        <div className="space-y-2 text-center">
          {keypad.map((k) => (
            <div key={k.facilityId}>
              {keypad.length > 1 && (
                <p className="text-xs text-muted-foreground">{k.facilityName}</p>
              )}
              <span className="font-mono text-3xl tracking-[0.15em]">
                {k.number}#{c.value}#
              </span>
              <p className="text-xs text-muted-foreground">
                {t('keypadNumber', { number: k.number })}
              </p>
            </div>
          ))}
          <p className="text-xs text-muted-foreground">{t('keypadHint')}</p>
        </div>
      ) : (
        <div className="text-center">
          <span className="font-mono text-3xl tracking-[0.3em]">{c.value}</span>
        </div>
      )}
      {validity}
      {confirmation}
    </li>
  );
}
