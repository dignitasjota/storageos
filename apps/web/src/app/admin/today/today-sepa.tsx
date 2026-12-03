'use client';

import Link from 'next/link';
import { toast } from 'sonner';

import { Row } from './today-rows';

import type { AdminTodaySepaRemittanceDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { downloadPlatformSepaRemittanceXml } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { formatDate, formatEur } from '@/lib/format';

const STATE_TEXT: Record<AdminTodaySepaRemittanceDto['state'], string> = {
  upload: 'Súbela al banco hoy',
  confirm: 'El cargo ya llegó: confírmala',
  waiting: 'Descargada: esperando al cargo',
};

/**
 * Remesa SEPA de la plataforma sin confirmar en «Hoy»: descargar el fichero
 * (último día para subirlo al banco) o confirmar el cobro.
 */
export function SepaRemittanceRow({
  item: r,
  onChanged,
}: {
  item: AdminTodaySepaRemittanceDto;
  onChanged?: () => void;
}) {
  const canEdit = useIsSuperadmin();
  const href = `/admin/platform-sepa/remittances?id=${r.id}`;
  return (
    <Row
      urgent={r.state !== 'waiting'}
      title={
        <Link href={href} className="text-sm font-medium hover:underline">
          {r.name}
        </Link>
      }
      detail={[
        r.state === 'waiting' && !r.downloaded ? 'Sin descargar' : STATE_TEXT[r.state],
        `${r.itemCount} ${r.itemCount === 1 ? 'adeudo' : 'adeudos'} · ${formatEur(r.total)}`,
        `cobro el ${formatDate(r.collectionDate)}`,
        r.state !== 'confirm' && !r.downloaded
          ? `subir como tarde el ${formatDate(r.uploadDeadline)}`
          : null,
      ]
        .filter(Boolean)
        .join(' · ')}
      actions={
        canEdit && r.state === 'upload' ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void downloadPlatformSepaRemittanceXml(r.id)
                .then(() => onChanged?.())
                .catch(() => toast.error('No se pudo descargar el fichero.'))
            }
          >
            Descargar fichero
          </Button>
        ) : (
          <Button size="sm" variant="outline" asChild>
            <Link href={href}>{r.state === 'confirm' ? 'Confirmar' : 'Ver'}</Link>
          </Button>
        )
      }
    />
  );
}
