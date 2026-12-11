import type { SuperAdminDto } from '@storageos/shared';

import { Badge } from '@/components/ui/badge';
import { formatDate } from '@/lib/format';

/** Activa, desactivada o con la invitación sin aceptar. */
export function StateBadge({ admin }: { admin: SuperAdminDto }) {
  if (admin.isActive) {
    return (
      <Badge variant="outline" className="text-emerald-600 dark:text-emerald-400">
        Activa
      </Badge>
    );
  }
  if (admin.invitation === 'pending') {
    return (
      <Badge variant="outline" className="text-amber-700 dark:text-amber-400">
        Invitación pendiente
        {admin.invitationExpiresAt ? ` · caduca el ${formatDate(admin.invitationExpiresAt)}` : ''}
      </Badge>
    );
  }
  if (admin.invitation === 'expired') {
    return <Badge variant="destructive">Invitación caducada</Badge>;
  }
  return <Badge variant="secondary">Desactivada</Badge>;
}
