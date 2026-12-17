'use client';

import {
  GOOGLE_ADS_ID_REGEX,
  GTM_CONTAINER_REGEX,
  type UpdateWebAnalyticsInput,
  type WebAnalyticsSettingsDto,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Ga4SecretCard } from './ga4-secret-card';
import { GtmContainerCard } from './gtm-container-card';

import { SectionError } from '@/components/dashboard/section-state';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { UnsavedChangesBar } from '@/components/unsaved-changes-bar';
import { ApiError } from '@/lib/auth/api';
import { useTenantBranding } from '@/lib/branding/hooks';
import { useUpdateWebAnalytics, useWebAnalyticsSettings } from '@/lib/branding/web-analytics-hooks';
import { useUnsavedChangesGuard } from '@/lib/unsaved-changes';

interface AnalyticsForm {
  enabled: boolean;
  googleAnalyticsId: string;
  gtmContainerId: string;
  ga4ViaGtm: boolean;
  googleAdsId: string;
  ecommerce: boolean;
  attribution: boolean;
}

function formFrom(d: WebAnalyticsSettingsDto): AnalyticsForm {
  return {
    enabled: d.enabled,
    googleAnalyticsId: d.googleAnalyticsId ?? '',
    gtmContainerId: d.gtmContainerId ?? '',
    ga4ViaGtm: d.ga4ViaGtm,
    googleAdsId: d.googleAdsId ?? '',
    ecommerce: d.ecommerce,
    attribution: d.attribution,
  };
}

const GA4_REGEX = /^G-[A-Z0-9]{4,}$/;
const idOk = (value: string, regex: RegExp) =>
  value.trim() === '' || regex.test(value.trim().toUpperCase());

export default function AnalyticsSettingsPage() {
  const settings = useWebAnalyticsSettings();
  const branding = useTenantBranding();
  const update = useUpdateWebAnalytics();
  const [form, setForm] = useState<AnalyticsForm | null>(null);
  const saved = settings.data ? formFrom(settings.data) : null;
  const dirty = form !== null && saved !== null && JSON.stringify(form) !== JSON.stringify(saved);
  useUnsavedChangesGuard(dirty);

  useEffect(() => {
    if (settings.data && form === null) setForm(formFrom(settings.data));
  }, [settings.data, form]);

  if (settings.isError) return <SectionError onRetry={() => void settings.refetch()} />;
  if (!settings.data || !form || !saved) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const data = settings.data;
  function set<K extends keyof AnalyticsForm>(key: K, value: AnalyticsForm[K]) {
    setForm((f) => (f ? { ...f, [key]: value } : f));
  }

  const ga4Ok = idOk(form.googleAnalyticsId, GA4_REGEX);
  const gtmOk = idOk(form.gtmContainerId, GTM_CONTAINER_REGEX);
  const adsOk = idOk(form.googleAdsId, GOOGLE_ADS_ID_REGEX);
  const hasBoth = form.googleAnalyticsId.trim() !== '' && form.gtmContainerId.trim() !== '';

  async function save() {
    if (!form || !saved) return;
    const next = { ...form, ga4ViaGtm: form.ga4ViaGtm && hasBoth };
    const input = Object.fromEntries(
      Object.entries(next).filter(([k, v]) => v !== saved[k as keyof AnalyticsForm]),
    ) as UpdateWebAnalyticsInput;
    try {
      setForm(formFrom(await update.mutateAsync(input)));
      toast.success('Cambios guardados.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  return (
    <div className="max-w-xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Analítica y publicidad</h1>
        <p className="text-sm text-muted-foreground">
          Mide las visitas, las reservas y las contrataciones de tu web con Google. Solo de quien
          acepta las cookies.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Google</CardTitle>
          <CardDescription>
            Los cambios tardan en torno a un minuto en verse en tu web.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <Option
            id="enabled"
            checked={form.enabled}
            onChange={(v) => set('enabled', v)}
            label="Medir mi web con Google"
            help="Apagado, tu web no carga nada de Google. Los identificadores se conservan."
          />
          <IdField
            id="ga4"
            label="ID de medición de Google Analytics 4"
            value={form.googleAnalyticsId}
            onChange={(v) => set('googleAnalyticsId', v)}
            placeholder="G-XXXXXXXXXX"
            ok={ga4Ok}
            help="En Google Analytics: Administrador → Flujos de datos → tu web. Si ya tenías uno, no lo cambies: conservas tu histórico."
          />
          <IdField
            id="gtm"
            label="Contenedor de Google Tag Manager (opcional)"
            value={form.gtmContainerId}
            onChange={(v) => set('gtmContainerId', v)}
            placeholder="GTM-XXXXXXX"
            ok={gtmOk}
            help="Arriba a la derecha en Google Tag Manager. Quien administra el contenedor puede ejecutar código en tu web: da acceso solo a gente de confianza."
          />
          {form.gtmContainerId.trim() !== '' && !data.customDomain && (
            <p className="text-sm text-amber-700 dark:text-amber-300">
              Google Tag Manager solo se carga en tu dominio propio, y no tienes ninguno activo.
              Hasta entonces, Google Analytics sigue yendo directo.{' '}
              <Link href="/settings/domain" className="underline">
                Dominio propio
              </Link>
            </p>
          )}
          <Option
            id="via-gtm"
            checked={form.ga4ViaGtm && hasBoth}
            disabled={!hasBoth}
            onChange={(v) => set('ga4ViaGtm', v)}
            label="Google Analytics va por Google Tag Manager"
            help="Márcalo cuando hayas importado y publicado el contenedor de abajo. Sin marcar, tu web carga Google Analytics por su cuenta."
          />
          <IdField
            id="ads"
            label="ID de Google Ads (opcional)"
            value={form.googleAdsId}
            onChange={(v) => set('googleAdsId', v)}
            placeholder="AW-XXXXXXXXXX"
            ok={adsOk}
            help="Hoy no activa ninguna etiqueta: las conversiones se importan en Google Ads desde Google Analytics. Queda a mano para tu contenedor como google_ads_id."
          />
          {data.directAdsConversions && (
            <p className="text-sm text-amber-700 dark:text-amber-300">
              También mandas los contratos directamente a Google Ads. Si importas la compra de
              Google Analytics, la misma venta contaría dos veces: deja solo una de las dos.{' '}
              <Link href="/marketing/channels" className="underline">
                Ver canales
              </Link>
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Qué se mide</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <Option
            id="ecommerce"
            checked={form.ecommerce}
            onChange={(v) => set('ecommerce', v)}
            label="Comercio electrónico"
            help="Tamaños que se miran, importes sin IVA ni fianza, contrataciones pagadas y devoluciones. Hace falta para medir la rentabilidad de los anuncios."
          />
          <Option
            id="attribution"
            checked={form.attribution}
            onChange={(v) => set('attribution', v)}
            label="De dónde llega cada cliente"
            help="Guarda la campaña, la red social o el buscador de cada reserva y contacto. Sin ello, Marketing no sabe qué canal lo trajo."
          />
          <div className="space-y-1 text-sm">
            <p className="font-medium">Permiso de cookies (Consent Mode v2)</p>
            <p className="text-muted-foreground">
              Siempre activo. Tu web pregunta por separado por analítica y publicidad y no carga
              nada de Google hasta que el visitante acepta.{' '}
              <Link href="/settings/legal" className="underline">
                Textos de cookies y privacidad
              </Link>
            </p>
          </div>
        </CardContent>
      </Card>

      {branding.data && <Ga4SecretCard branding={branding.data} />}

      <GtmContainerCard />

      <UnsavedChangesBar
        dirty={dirty}
        saving={update.isPending}
        onSave={() => void save()}
        onDiscard={() => setForm(saved)}
        canSave={ga4Ok && gtmOk && adsOk}
        hint={ga4Ok && gtmOk && adsOk ? undefined : 'Revisa el formato de los identificadores.'}
      />
    </div>
  );
}

function Option({
  id,
  checked,
  disabled = false,
  onChange,
  label,
  help,
}: {
  id: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
  label: string;
  help: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onChange(v === true)}
        className="mt-0.5"
        aria-describedby={`${id}-help`}
      />
      <div className="space-y-1">
        <Label htmlFor={id}>{label}</Label>
        <p id={`${id}-help`} className="text-xs text-muted-foreground">
          {help}
        </p>
      </div>
    </div>
  );
}

function IdField({
  id,
  label,
  value,
  onChange,
  placeholder,
  ok,
  help,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ok: boolean;
  help: string;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="font-mono"
        autoComplete="off"
        aria-invalid={!ok}
        aria-describedby={`${id}-help`}
      />
      <p
        id={`${id}-help`}
        className={`text-xs ${ok ? 'text-muted-foreground' : 'text-destructive'}`}
      >
        {ok ? help : `Formato ${placeholder}`}
      </p>
    </div>
  );
}
