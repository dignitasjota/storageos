import { AdminError } from '@/components/admin/admin-error';
import { Card, CardContent } from '@/components/ui/card';

/** Una tarjeta que no ha podido cargar: sin esto se quedaba girando o desaparecía. */
export function LoadErrorCard({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <Card>
      <CardContent>
        <AdminError message={`No se pudo cargar ${what}.`} onRetry={onRetry} />
      </CardContent>
    </Card>
  );
}
