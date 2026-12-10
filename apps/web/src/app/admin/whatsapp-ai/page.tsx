'use client';

import { Loader2 } from 'lucide-react';

import { CostsPanel } from './costs-panel';
import { SettingsPanel } from './settings-panel';
import { count, Stat } from './shared';
import { TenantsPanel } from './tenants-panel';

import { AdminError } from '@/components/admin/admin-error';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { useAdminWhatsappAi } from '@/lib/admin/whatsapp-ai-hooks';
import { formatDateTime } from '@/lib/format';

/**
 * IA del asistente de WhatsApp de la plataforma (distinta de la del asistente
 * del panel). La usan los tenants con el extra de WhatsApp en modo «IA de
 * TrasterOS», hasta su límite de respuestas al mes.
 */
export default function AdminWhatsappAiPage() {
  const canEdit = useIsSuperadmin();
  const settings = useAdminWhatsappAi();

  if (settings.isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  // Sin los datos guardados no se pinta el formulario: guardarlo vacío
  // apagaría la IA y borraría lo configurado.
  const data = settings.data;
  if (!data) {
    return <AdminError onRetry={() => void settings.refetch()} />;
  }
  const { usage, health } = data;

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">IA de WhatsApp</h1>
        <p className="text-sm text-muted-foreground">
          La IA con la que responde el asistente de WhatsApp de los tenants (distinta de la del
          asistente del panel). Cada tenant la usa hasta su límite de respuestas al mes; pasado el
          límite, si tiene su propia clave, se cambia sola a la suya.
        </p>
      </div>

      {health.failingSince && (
        <div
          role="alert"
          className="rounded-md border border-red-300 bg-red-50 p-4 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
        >
          <p className="font-medium">
            La IA de la plataforma está fallando desde el {formatDateTime(health.failingSince)}.
          </p>
          {health.lastError && <p className="mt-1 break-words">{health.lastError}</p>}
          <p className="mt-1">
            {data.backup.enabled && !data.backup.health.failingSince
              ? 'Está respondiendo el proveedor de respaldo.'
              : 'Las conversaciones que no puede contestar pasan al equipo de cada negocio.'}
          </p>
        </div>
      )}

      <Tabs defaultValue="summary">
        <TabsList>
          <TabsTrigger value="summary">Consumo y coste</TabsTrigger>
          <TabsTrigger value="tenants">Negocios</TabsTrigger>
          <TabsTrigger value="settings">Ajustes</TabsTrigger>
        </TabsList>

        <TabsContent value="summary" className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Stat label="Con número activo" value={count(usage.tenantsWithNumber)} />
            <Stat label="Con el asistente activo" value={count(usage.assistantEnabled)} />
            <Stat
              label="Con la IA de TrasterOS / con su clave"
              value={`${count(usage.onPlatformKey)} / ${count(usage.onOwnKey)}`}
            />
            <Stat label="Sin ninguna IA (no responden)" value={count(usage.withoutAi)} />
            <Stat
              label="Respuestas con la IA de TrasterOS"
              value={count(usage.platformRepliesThisMonth)}
            />
            <Stat
              label="Respuestas con claves de los tenants"
              value={count(usage.ownRepliesThisMonth)}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {health.lastOkAt
              ? `Última respuesta correcta de la IA de la plataforma: ${formatDateTime(health.lastOkAt)}.`
              : 'Todavía no hay ninguna respuesta correcta con esta configuración.'}
            {!health.failingSince && health.lastErrorAt
              ? ` Último fallo: ${formatDateTime(health.lastErrorAt)}.`
              : ''}
          </p>
          <CostsPanel />
        </TabsContent>

        <TabsContent value="tenants">
          <TenantsPanel canEdit={canEdit} />
        </TabsContent>

        {/* Montada siempre: cambiar de pestaña no borra lo escrito sin guardar. */}
        <TabsContent value="settings" forceMount className="data-[state=inactive]:hidden">
          <SettingsPanel data={data} canEdit={canEdit} />
        </TabsContent>
      </Tabs>

      {!canEdit && (
        <p className="text-sm text-muted-foreground">
          Solo un super admin puede cambiar o probar estos ajustes.
        </p>
      )}
    </div>
  );
}
