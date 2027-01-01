'use client';

import { useTranslations } from 'next-intl';

import { AccessCredentialItem } from './access-credential';
import { DoorOpenCard } from './door-open-card';

import type { PortalAccessCredentialDto, PortalSessionDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

/** Área de clientes con el negocio suspendido o de baja: abrir la puerta y ver el código. */
export function LimitedAccess({
  session,
  credentials,
  onLogout,
}: {
  session: PortalSessionDto;
  credentials: PortalAccessCredentialDto[] | null;
  onLogout: () => void;
}) {
  const t = useTranslations('portal.consume.limited');
  const none = () => undefined;
  return (
    <div className="container max-w-md space-y-4 py-8">
      <Card className="border-border/60">
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('body', { tenantName: session.tenantName })}</CardDescription>
        </CardHeader>
      </Card>
      <DoorOpenCard session={session} />
      <Card className="border-border/60">
        <CardContent className="pt-6">
          {credentials === null ? (
            <p className="text-sm text-muted-foreground">{t('loadFailed')}</p>
          ) : credentials.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('noCodes')}</p>
          ) : (
            <ul className="space-y-3">
              {credentials.map((c) => (
                <AccessCredentialItem
                  key={c.id}
                  credential={c}
                  regenerating={false}
                  onRegenerate={none}
                  onRemove={none}
                  onPay={none}
                  readOnly
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <Button variant="outline" className="w-full" onClick={onLogout}>
        {t('logout')}
      </Button>
    </div>
  );
}
