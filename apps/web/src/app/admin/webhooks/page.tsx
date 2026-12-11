'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';

import { CleanupTab } from './cleanup-tab';
import { HealthTab } from './health-tab';

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

export default function AdminWebhooksPage() {
  return (
    <Suspense>
      <AdminWebhooks />
    </Suspense>
  );
}

function AdminWebhooks() {
  const router = useRouter();
  const tab = useSearchParams().get('tab') === 'cleanup' ? 'cleanup' : 'health';

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <header>
        <h1 className="text-2xl font-bold">Webhooks de los tenants</h1>
        <p className="text-muted-foreground text-sm">
          Los avisos que TrasterOS envía a los sistemas de cada negocio: cómo les va y cuánto ocupa
          lo que se guarda.
        </p>
      </header>
      <Tabs
        value={tab}
        onValueChange={(next) =>
          router.replace(next === 'cleanup' ? '/admin/webhooks?tab=cleanup' : '/admin/webhooks', {
            scroll: false,
          })
        }
      >
        <TabsList>
          <TabsTrigger value="health">Salud</TabsTrigger>
          <TabsTrigger value="cleanup">Limpieza</TabsTrigger>
        </TabsList>
        <TabsContent value="health" className="mt-4">
          <HealthTab />
        </TabsContent>
        <TabsContent value="cleanup" className="mt-4">
          <CleanupTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
