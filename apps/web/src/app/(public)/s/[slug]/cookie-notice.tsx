'use client';

import { consentFromCategories, NO_CONSENT } from '@storageos/shared';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { legalHref } from './i18n/messages';

import type { TenantSiteRef } from './google-analytics';

import { writeTenantConsent } from '@/lib/tenant-consent';

/**
 * Aviso de cookies de la web del negocio: rechazar, aceptar o elegir por
 * categorías, con la misma importancia visual. Nada está marcado de inicio.
 */
export function CookieNotice({ site }: { site: TenantSiteRef }) {
  const t = useTranslations('publicWeb.legal');
  const [choosing, setChoosing] = useState(false);
  const [choice, setChoice] = useState(NO_CONSENT);
  const button = 'h-9 rounded-md border px-3 text-sm font-medium hover:bg-accent';

  return (
    <div
      role="region"
      aria-label={t('cookies')}
      className="fixed inset-x-0 bottom-0 z-[60] p-3 sm:p-4"
    >
      <div className="mx-auto flex max-h-[80vh] max-w-3xl flex-col gap-3 overflow-y-auto rounded-xl border bg-background/95 p-4 text-foreground shadow-lg backdrop-blur">
        <p className="text-sm text-muted-foreground">
          {t('bannerText')}{' '}
          <Link
            href={legalHref(site.tenantSlug, 'cookies', site.customDomain)}
            className="font-medium text-foreground underline"
          >
            {t('cookies')}
          </Link>
          .
        </p>
        {choosing && (
          <ul className="space-y-2 text-sm">
            <li>
              <label className="flex items-start gap-2">
                <input type="checkbox" checked disabled className="mt-1" />
                <span>
                  <strong>{t('categoryNecessary')}</strong>{' '}
                  <span className="text-muted-foreground">{t('categoryNecessaryText')}</span>
                </span>
              </label>
            </li>
            {(['analytics', 'ads'] as const).map((key) => (
              <li key={key}>
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={choice[key]}
                    onChange={(e) => setChoice((c) => ({ ...c, [key]: e.target.checked }))}
                  />
                  <span>
                    <strong>{t(key === 'analytics' ? 'categoryAnalytics' : 'categoryAds')}</strong>{' '}
                    <span className="text-muted-foreground">
                      {t(key === 'analytics' ? 'categoryAnalyticsText' : 'categoryAdsText')}
                    </span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          <button
            type="button"
            onClick={() => writeTenantConsent(site.tenantSlug, 'necessary')}
            className={button}
          >
            {t('necessaryOnly')}
          </button>
          {choosing ? (
            <button
              type="button"
              onClick={() => writeTenantConsent(site.tenantSlug, consentFromCategories(choice))}
              className={button}
            >
              {t('saveChoice')}
            </button>
          ) : (
            <button type="button" onClick={() => setChoosing(true)} className={button}>
              {t('configure')}
            </button>
          )}
          <button
            type="button"
            onClick={() => writeTenantConsent(site.tenantSlug, 'all')}
            className={button}
          >
            {t('acceptAll')}
          </button>
        </div>
      </div>
    </div>
  );
}
