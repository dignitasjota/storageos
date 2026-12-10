'use client';

import { CONTACT_UNITS_OPTIONS } from '@storageos/shared';
import { CheckCircle2, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';

import { platformTrafficFields } from '@/components/public/platform-attribution';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useContactFormToken } from '@/lib/marketing/form-token';
import { trackConversion } from '@/lib/marketing/track';
import { salesCodeFields } from '@/lib/sales-code';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

const SELECT_CLASS =
  'flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-base sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * «Quiero algo así para mi centro»: formulario del final de un caso de éxito.
 * Entra en Leads del panel admin con el origen «Caso de éxito» y el caso como
 * campaña (el mismo envío y límite que el formulario de contacto). Sin
 * `storySlug` (vista previa del panel) no envía nada.
 */
export function SuccessStoryLeadForm({
  storySlug,
  storyName,
}: {
  storySlug: string | null;
  storyName: string;
}) {
  const [form, setForm] = useState({
    name: '',
    email: '',
    phone: '',
    units: '',
    message: '',
    acceptPrivacy: false,
    hp: '',
  });
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [error, setError] = useState<string | null>(null);
  const formToken = useContactFormToken();
  const set = (k: keyof typeof form, v: string | boolean) => setForm((f) => ({ ...f, [k]: v }));
  const id = (field: string) => `success-story-lead-${field}`;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!storySlug) {
      setError('Es la vista previa: el formulario se envía desde el caso publicado.');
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
          kind: 'success_story',
          storySlug,
          name: form.name.trim(),
          email: form.email.trim(),
          acceptPrivacy: true,
          hp: form.hp,
          ...(form.phone.trim() ? { phone: form.phone.trim() } : {}),
          ...(form.units ? { units: form.units } : {}),
          ...(form.message.trim() ? { message: form.message.trim() } : {}),
          ...platformTrafficFields(),
          ...salesCodeFields(),
          ...formToken(),
        }),
      });
      if (res.ok) {
        trackConversion({ name: 'generate_lead', form: 'success_story', place: 'caso' });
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
      <div role="status" className="flex flex-col items-center gap-3 py-6 text-center">
        <CheckCircle2 className="size-10 text-emerald-600" aria-hidden />
        <p className="text-lg font-semibold">¡Recibido!</p>
        <p className="text-sm text-muted-foreground">
          Gracias, {form.name.split(' ')[0]}. Te escribimos a {form.email} en menos de 24 horas
          laborables para ver cómo lo harías en tu centro. Mientras, puedes{' '}
          <Link href="/register" className="font-medium text-primary underline">
            probar TrasterOS 30 días gratis
          </Link>
          .
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="space-y-4" aria-label="Quiero algo así">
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
          <Label htmlFor={id('units')}>¿Cuántos trasteros tienes?</Label>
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
          <Label htmlFor={id('message')}>Cuéntanos tu centro (opcional)</Label>
          <Textarea
            id={id('message')}
            rows={3}
            maxLength={2000}
            placeholder={`Qué te gustaría hacer como ${storyName}…`}
            value={form.message}
            onChange={(e) => set('message', e.target.value)}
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
      {error && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" size="lg" disabled={status === 'sending'}>
        {status === 'sending' && <Loader2 className="mr-2 size-4 animate-spin" />}
        Quiero algo así para mi centro
      </Button>
    </form>
  );
}
