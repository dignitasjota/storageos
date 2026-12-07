'use client';

import { AlertTriangle, Info, OctagonAlert, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { PlatformBannerDto } from '@storageos/shared';

import {
  reportBannerClick,
  reportBannerSeen,
  useDismissPlatformBanner,
  usePlatformBanners,
} from '@/lib/platform/hooks';

const STYLES: Record<string, string> = {
  info: 'bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950 dark:text-blue-200 dark:border-blue-900',
  warning:
    'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-900',
  critical:
    'bg-red-50 text-red-800 border-red-200 dark:bg-red-950 dark:text-red-200 dark:border-red-900',
};

const ICONS = { info: Info, warning: AlertTriangle, critical: OctagonAlert } as const;
const LABELS = { info: 'Información', warning: 'Aviso', critical: 'Importante' } as const;

/** Reloj que avanza cuando caduca un banner (se quita sin esperar al refresco). */
function useNowAtEnds(banners: PlatformBannerDto[]): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const ends = banners
      .map((b) => (b.endsAt ? new Date(b.endsAt).getTime() : null))
      .filter((t): t is number => t != null && t > Date.now());
    if (ends.length === 0) return;
    const wait = Math.min(...ends) - Date.now() + 500;
    // setTimeout no admite esperas de más de ~24 días.
    if (wait > 2_000_000_000) return;
    const timer = window.setTimeout(() => setNow(Date.now()), wait);
    return () => window.clearTimeout(timer);
  }, [banners, now]);
  return now;
}

/**
 * Banner de la plataforma en el panel del tenant: el primero que le toca
 * (crítico antes que aviso antes que información) y que no ha cerrado. Al
 * cerrar uno aparece el siguiente.
 */
export function PlatformBanner() {
  const { data } = usePlatformBanners();
  const dismiss = useDismissPlatformBanner();
  // Cerrados en esta visita (en una sesión de soporte el servidor no los guarda).
  const [hidden, setHidden] = useState<Record<string, string>>({});
  const banners = data ?? [];
  const now = useNowAtEnds(banners);

  const current = banners.find(
    (b) =>
      b.enabled &&
      !!b.message &&
      !(b.endsAt && new Date(b.endsAt).getTime() <= now) &&
      !(b.dismissible && hidden[b.id] === b.updatedAt),
  );

  // El panel admin cuenta quién lo ha visto (una vez por versión del texto).
  const currentId = current?.id;
  const currentVersion = current?.updatedAt;
  useEffect(() => {
    if (currentId && currentVersion) reportBannerSeen(currentId, currentVersion);
  }, [currentId, currentVersion]);

  if (!current) return null;

  return (
    <BannerBar
      banner={current}
      onDismiss={() => {
        setHidden((h) => ({ ...h, [current.id]: current.updatedAt }));
        dismiss.mutate(current.id, {
          onError: () => {
            setHidden((h) => {
              const next = { ...h };
              delete next[current.id];
              return next;
            });
            toast.error('No se pudo cerrar el aviso. Inténtalo de nuevo.');
          },
        });
      }}
    />
  );
}

/** Cómo lo verá el tenant (panel admin): el enlace no navega y la X no cierra. */
export function PlatformBannerPreview({ banner }: { banner: PlatformBannerDto }) {
  return (
    <BannerBar
      banner={{ ...banner, dismissible: banner.dismissible && banner.level !== 'critical' }}
      onDismiss={() => undefined}
      preview
    />
  );
}

function BannerLink({ banner, preview }: { banner: PlatformBannerDto; preview: boolean }) {
  if (!banner.linkUrl) return null;
  const onClick = () => reportBannerClick(banner.id);
  const label = banner.linkLabel || 'Ver más';
  const className = 'font-medium underline underline-offset-2';
  if (preview) {
    return (
      <span className={className} title={banner.linkUrl}>
        {label}
      </span>
    );
  }
  // Una ruta del panel navega sin recargar; una dirección externa, en otra pestaña.
  if (banner.linkUrl.startsWith('/')) {
    return (
      <Link href={banner.linkUrl} className={className} onClick={onClick}>
        {label}
      </Link>
    );
  }
  return (
    <a
      href={banner.linkUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      onClick={onClick}
    >
      {label}
    </a>
  );
}

function BannerBar({
  banner,
  onDismiss,
  preview = false,
}: {
  banner: PlatformBannerDto;
  onDismiss: () => void;
  preview?: boolean;
}) {
  const Icon = ICONS[banner.level] ?? Info;
  return (
    <div
      role={preview ? undefined : banner.level === 'critical' ? 'alert' : 'status'}
      className={`flex items-center gap-2 border-b px-4 py-2 text-sm ${STYLES[banner.level] ?? STYLES.info}`}
    >
      <Icon className="size-4 shrink-0" aria-hidden />
      <span className="sr-only">{LABELS[banner.level] ?? LABELS.info}:</span>
      <p className="min-w-0 flex-1 text-center [overflow-wrap:anywhere]">
        {banner.message}
        {banner.linkUrl && (
          <>
            {' '}
            <BannerLink banner={banner} preview={preview} />
          </>
        )}
      </p>
      {banner.dismissible &&
        (preview ? (
          <span className="shrink-0 rounded p-1" aria-hidden>
            <X className="size-4" />
          </span>
        ) : (
          <button
            type="button"
            aria-label="Cerrar el aviso"
            title="Cerrar el aviso"
            className="shrink-0 rounded p-1 hover:bg-black/5 dark:hover:bg-white/10"
            onClick={onDismiss}
          >
            <X className="size-4" />
          </button>
        ))}
    </div>
  );
}
