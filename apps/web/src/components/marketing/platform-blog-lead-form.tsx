'use client';

import { CONTACT_UNITS_OPTIONS } from '@storageos/shared';
import { CheckCircle2, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';

import { trackPlatformBlogCta } from './platform-blog-track';

import { platformTrafficFields } from '@/components/public/platform-attribution';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useContactFormToken } from '@/lib/marketing/form-token';
import { trackConversion } from '@/lib/marketing/track';
import { salesCodeFields } from '@/lib/sales-code';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

const SELECT_CLASS =
  'flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-base sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * Formulario corto de una entrada del blog de trasteros.pro: entra en Leads del
 * panel admin con el origen «Blog de TrasterOS» y la entrada como campaña (el
 * mismo envío y el mismo límite que el formulario de contacto). Sin `postSlug`
 * (vista previa del panel) no envía nada.
 */
export function PlatformBlogLeadForm({
  title,
  postSlug,
}: {
  title: string | null;
  postSlug: string | null;
}) {
  const [form, setForm] = useState({
    name: '',
    email: '',
    phone: '',
    company: '',
    units: '',
    acceptPrivacy: false,
    acceptsMarketing: false,
    hp: '',
  });
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [error, setError] = useState<string | null>(null);
  const formToken = useContactFormToken();
  const set = (k: keyof typeof form, v: string | boolean) => setForm((f) => ({ ...f, [k]: v }));
  const id = (field: string) => `platform-blog-lead-${field}`;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!postSlug) {
      setError('Es la vista previa: el formulario se envía desde la entrada publicada.');
      return;
    }
    if (!form.acceptPrivacy) {
      setError('Acepta la política de privacidad para enviar tus datos.');
      return;
    }
    setStatus('sending');
    try {
      const res = await fetch(`${API_URL}/v1/platform-contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'blog',
          postSlug,
          name: form.name.trim(),
          email: form.email.trim(),
          acceptPrivacy: true,
          acceptsMarketing: form.acceptsMarketing,
          hp: form.hp,
          ...(form.phone.trim() ? { phone: form.phone.trim() } : {}),
          ...(form.company.trim() ? { company: form.company.trim() } : {}),
          ...(form.units ? { units: form.units } : {}),
          ...platformTrafficFields(),
          ...salesCodeFields(),
          ...formToken(),
        }),
      });
      if (res.ok) {
        trackPlatformBlogCta(postSlug, 'lead_form', 'form');
        trackConversion({ name: 'generate_lead', form: 'blog', place: 'blog' });
        setStatus('sent');
        return;
      }
      setError(
        res.status === 429
          ? 'Has enviado varias peticiones seguidas. Prueba de nuevo en un rato.'
          : 'Revisa tu nombre y tu email.',
      );
    } catch {
      setError('No se pudo enviar. Comprueba tu conexión o escríbenos a info@trasteros.pro.');
    }
    setStatus('idle');
  }

  if (status === 'sent') {
    return (
      <div role="status" className="flex flex-col items-center gap-3 text-center">
        <CheckCircle2 className="size-10 text-emerald-600" aria-hidden />
        <p className="text-lg font-semibold">¡Recibido!</p>
        <p className="text-sm text-muted-foreground">
          Gracias, {form.name.split(' ')[0]}. Te escribimos a {form.email} en menos de 24 horas
          laborables. Mientras, puedes{' '}
          <Link href="/register" className="font-medium text-primary underline">
            probar TrasterOS 30 días gratis
          </Link>
          .
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="space-y-4">
      <p className="text-lg font-semibold text-foreground">
        {title ?? '¿Te ayudamos a ponerlo en marcha?'}
      </p>
      <div className="hidden" aria-hidden>
        <label>
          No rellenar
          <input
            tabIndex={-1}
            autoComplete="off"
            value={form.hp}
            onChange={(e) => set('hp', e.target.value)}
          />
        </label>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={id('name')}>Nombre *</Label>
          <Input
            id={id('name')}
            required
            minLength={2}
            maxLength={120}
            autoComplete="name"
            value={form.name}
            onChange={(e) => set('name', e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={id('email')}>Email *</Label>
          <Input
            id={id('email')}
            type="email"
            required
            maxLength={200}
            autoComplete="email"
            value={form.email}
            onChange={(e) => set('email', e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={id('phone')}>Teléfono</Label>
          <Input
            id={id('phone')}
            type="tel"
            maxLength={30}
            autoComplete="tel"
            value={form.phone}
            onChange={(e) => set('phone', e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={id('units')}>¿Cuántos trasteros gestionas?</Label>
          <select
            id={id('units')}
            className={SELECT_CLASS}
            value={form.units}
            onChange={(e) => set('units', e.target.value)}
          >
            <option value="">Elige una opción</option>
            {CONTACT_UNITS_OPTIONS.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor={id('company')}>Empresa</Label>
          <Input
            id={id('company')}
            maxLength={160}
            autoComplete="organization"
            value={form.company}
            onChange={(e) => set('company', e.target.value)}
          />
        </div>
      </div>
      <label className="flex items-start gap-2 text-sm text-muted-foreground">
        <input
          type="checkbox"
          className="mt-1"
          checked={form.acceptPrivacy}
          onChange={(e) => set('acceptPrivacy', e.target.checked)}
        />
        <span>
          He leído y acepto la{' '}
          <Link href="/privacidad" className="underline" target="_blank">
            política de privacidad
          </Link>
          . *
        </span>
      </label>
      <label className="flex items-start gap-2 text-sm text-muted-foreground">
        <input
          type="checkbox"
          className="mt-1"
          checked={form.acceptsMarketing}
          onChange={(e) => set('acceptsMarketing', e.target.checked)}
        />
        <span>Quiero recibir novedades y ofertas de TrasterOS (opcional).</span>
      </label>
      {error && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" disabled={status === 'sending'}>
        {status === 'sending' && <Loader2 className="mr-2 size-4 animate-spin" />}
        Quiero que me llaméis
      </Button>
    </form>
  );
}
