'use client';

import { useEffect, useState } from 'react';

import { EmailAddressSheet } from '@/components/admin/comms/email-address-sheet';
import { EmailHealthPanel } from '@/components/admin/comms/email-health-panel';
import { EmailProblemsPanel, EmailStatsPanel } from '@/components/admin/comms/email-insights';
import { PlatformEmailLog } from '@/components/admin/platform-email-log';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const TABS = ['log', 'health', 'stats', 'problems'] as const;
type Tab = (typeof TABS)[number];

/** Cambia un parámetro de la dirección sin recargar (y sin apilar historial). */
function setParam(key: string, value: string | null) {
  const url = new URL(window.location.href);
  if (value) url.searchParams.set(key, value);
  else url.searchParams.delete(key);
  window.history.replaceState(null, '', url);
}

export default function AdminEmailLogPage() {
  const [tab, setTab] = useState<Tab>('log');
  const [address, setAddress] = useState<string | null>(null);
  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    const t = qs.get('tab');
    if (t && (TABS as readonly string[]).includes(t)) setTab(t as Tab);
    // `?address=` abre la ficha de esa dirección (p. ej. desde «Hoy» o un enlace).
    const a = qs.get('address')?.trim().toLowerCase();
    if (a && a.includes('@')) setAddress(a);
  }, []);
  const openAddress = (email: string) => {
    setAddress(email);
    setParam('address', email);
  };
  const closeAddress = () => {
    setAddress(null);
    setParam('address', null);
  };
  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Correos enviados</h1>
        <p className="text-sm text-muted-foreground">
          Lo que manda la plataforma: a los tenants (cuenta, suscripción y facturas, tus correos,
          anuncios y propuestas, avisos al equipo e informes), a los contactos y comerciales del
          equipo de ventas, y las alertas que te llegan a ti. Los correos de cada tenant a sus
          inquilinos, propietarios y asesoría están en su panel (Comunicaciones). Pulsa una
          dirección para ver su ficha.
        </p>
      </div>
      <Tabs
        value={tab}
        onValueChange={(v) => {
          setTab(v as Tab);
          setParam('tab', v === 'log' ? null : v);
        }}
      >
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="log">Correos</TabsTrigger>
          <TabsTrigger value="health">Salud</TabsTrigger>
          <TabsTrigger value="stats">Resumen</TabsTrigger>
          <TabsTrigger value="problems">Direcciones con problemas</TabsTrigger>
        </TabsList>
        <TabsContent value="log" className="mt-4">
          <PlatformEmailLog onOpenAddress={openAddress} />
        </TabsContent>
        <TabsContent value="health" className="mt-4">
          <EmailHealthPanel
            onOpenKind={(kind) => {
              // La lista lee `?kind=` al abrirse.
              setParam('kind', kind);
              setParam('tab', null);
              setTab('log');
            }}
          />
        </TabsContent>
        <TabsContent value="stats" className="mt-4">
          <EmailStatsPanel />
        </TabsContent>
        <TabsContent value="problems" className="mt-4">
          <EmailProblemsPanel onOpenAddress={openAddress} />
        </TabsContent>
      </Tabs>
      <EmailAddressSheet email={address} onClose={closeAddress} />
    </div>
  );
}
