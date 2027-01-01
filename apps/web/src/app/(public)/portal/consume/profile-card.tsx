'use client';

import {
  COUNTRY_CODES,
  isCommonPassword,
  type PortalLocaleValue,
  type PortalProfileDto,
  type PortalSessionDto,
} from '@storageos/shared';
import { KeyRound, Loader2, UserCog } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cloneElement, isValidElement, useEffect, useId, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { intlLocaleForPortal, isPortalLocale, type PortalLocale } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import { SecurityCodeField } from './security-code-field';

import { EmailTypoHint } from '@/components/email-typo-hint';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ApiError } from '@/lib/auth/api';
import { clearOfflineAccess } from '@/lib/portal/offline-access';
import { portalApiFetch } from '@/lib/portal/portal-fetch';
import { removePortalPushOnLogout } from '@/lib/portal/push-logout';
import { isInstalledApp } from '@/lib/pwa/installed';

const DOC_TYPES = ['DNI', 'NIE', 'NIF', 'CIF', 'Pasaporte', 'Otro'];
const NO_DOC_TYPE = '__none';

type FormState = {
  firstName: string;
  lastName: string;
  companyName: string;
  phone: string;
  address: string;
  postalCode: string;
  city: string;
  country: string;
  documentType: string;
  documentNumber: string;
  billingEmail: string;
};

function toForm(p: PortalProfileDto): FormState {
  return {
    firstName: p.firstName ?? '',
    lastName: p.lastName ?? '',
    companyName: p.companyName ?? '',
    phone: p.phone ?? '',
    address: p.address ?? '',
    postalCode: p.postalCode ?? '',
    city: p.city ?? '',
    country: p.country || 'ES',
    documentType: p.documentType ?? '',
    documentNumber: p.documentNumber ?? '',
    billingEmail: p.billingEmail ?? '',
  };
}

export function ProfileCard({
  session,
  onNameChanged,
  onSessionRenewed,
}: {
  session: PortalSessionDto;
  /** El saludo de la cabecera usa el nombre nuevo sin volver a entrar. */
  onNameChanged: (name: string) => void;
  /** Cambiar la contraseña cierra las demás sesiones y devuelve una nueva para este dispositivo. */
  onSessionRenewed: (s: PortalSessionDto) => void;
}) {
  const t = useTranslations('portal.consume.profile');
  const { locale, setLocale } = usePortalLocale();
  const [profile, setProfile] = useState<PortalProfileDto | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [savingLocale, setSavingLocale] = useState(false);
  const [closingAll, setClosingAll] = useState(false);
  const [changingEmail, setChangingEmail] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  // Para cambiarlo: la contraseña actual o, si no tiene, el código.
  const [emailProof, setEmailProof] = useState('');
  const [sendingEmail, setSendingEmail] = useState(false);
  const [downloading, setDownloading] = useState(false);

  async function requestEmailChange() {
    setSendingEmail(true);
    try {
      await portalApiFetch('/portal/me/email-change', {
        method: 'POST',
        json: {
          email: newEmail.trim(),
          ...(profile?.hasPortalPassword ? { currentPassword: emailProof } : { code: emailProof }),
        },
        headers: { Authorization: `Bearer ${session.accessToken}` },
        requiresAuth: false,
      });
      toast.success(t('emailChangeSent', { email: newEmail.trim() }));
      setChangingEmail(false);
      setNewEmail('');
      setEmailProof('');
    } catch (err) {
      const code = err instanceof ApiError ? err.body.code : null;
      toast.error(
        code === 'identity_code_invalid'
          ? t('code.invalid')
          : code === 'current_password_invalid'
            ? t('password.currentInvalid')
            : err instanceof ApiError
              ? err.body.message
              : t('saveError'),
      );
    } finally {
      setSendingEmail(false);
    }
  }

  /** Cierra la sesión en todos sus dispositivos (también aquí) y vuelve al acceso. */
  async function closeAll() {
    setClosingAll(true);
    try {
      await removePortalPushOnLogout(session.accessToken);
      await portalApiFetch('/portal/me/sessions/close-all', {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.accessToken}` },
        requiresAuth: false,
      });
      try {
        localStorage.removeItem('storageos.portal.session');
      } catch {
        /* ignore */
      }
      clearOfflineAccess();
      window.location.href = '/portal/login';
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('saveError'));
      setClosingAll(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    portalApiFetch<PortalProfileDto>('/portal/me/profile', {
      headers: { Authorization: `Bearer ${session.accessToken}` },
      requiresAuth: false,
    })
      .then((p) => {
        if (cancelled) return;
        setProfile(p);
        setForm(toForm(p));
      })
      .catch(() => {
        /* opcional */
      });
    return () => {
      cancelled = true;
    };
  }, [session.accessToken]);

  function set<K extends keyof FormState>(key: K, value: string) {
    setForm((f) => (f ? { ...f, [key]: value } : f));
  }

  async function save() {
    if (!form) return;
    setSaving(true);
    try {
      const updated = await portalApiFetch<PortalProfileDto>('/portal/me/profile', {
        method: 'PATCH',
        json: { ...form, ...(COUNTRY_CODES.includes(form.country) ? {} : { country: undefined }) },
        headers: { Authorization: `Bearer ${session.accessToken}` },
        requiresAuth: false,
      });
      setProfile(updated);
      setForm(toForm(updated));
      const name =
        updated.customerType === 'business'
          ? (updated.companyName ?? '')
          : [updated.firstName, updated.lastName].filter(Boolean).join(' ');
      if (name && name !== session.customerName) onNameChanged(name);
      toast.success(t('saveSuccess'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('saveError'));
    } finally {
      setSaving(false);
    }
  }

  /** Copia de sus datos en un fichero. */
  async function downloadData() {
    setDownloading(true);
    try {
      const data = await portalApiFetch<Record<string, unknown>>('/portal/me/data', {
        headers: { Authorization: `Bearer ${session.accessToken}` },
        requiresAuth: false,
      });
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
      );
      const a = document.createElement('a');
      a.href = url;
      a.download = 'mis-datos.json';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('downloadDataError'));
    } finally {
      setDownloading(false);
    }
  }

  async function changeLocale(next: string) {
    if (!isPortalLocale(next) || !profile) return;
    const previous = locale;
    setLocale(next);
    setSavingLocale(true);
    try {
      const updated = await portalApiFetch<PortalProfileDto>('/portal/me/profile', {
        method: 'PATCH',
        json: { locale: next as PortalLocaleValue },
        headers: { Authorization: `Bearer ${session.accessToken}` },
        requiresAuth: false,
      });
      setProfile(updated);
    } catch (err) {
      setLocale(previous);
      toast.error(err instanceof ApiError ? err.body.message : t('saveError'));
    } finally {
      setSavingLocale(false);
    }
  }

  // Países por su nombre, en el idioma del portal.
  const countries = useMemo(() => {
    const names = new Intl.DisplayNames([intlLocaleForPortal(locale)], { type: 'region' });
    return COUNTRY_CODES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) =>
      a.name.localeCompare(b.name, intlLocaleForPortal(locale)),
    );
  }, [locale]);

  if (!profile || !form) return null;
  const isBusiness = profile.customerType === 'business';
  // Sin esto sus facturas salen incompletas.
  const missing = [
    ...(isBusiness
      ? [!profile.companyName && t('companyLabel')]
      : [!profile.firstName && t('firstNameLabel'), !profile.lastName && t('lastNameLabel')]),
    !profile.documentNumber && t('documentNumberLabel'),
    !profile.address && t('addressLabel'),
    !profile.postalCode && t('postalCodeLabel'),
    !profile.city && t('cityLabel'),
  ].filter((x): x is string => !!x);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <UserCog className="h-5 w-5 text-muted-foreground" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('subtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {missing.length > 0 && (
          <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
            {t('missing', { fields: missing.join(', ').toLocaleLowerCase() })}
          </p>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {isBusiness ? (
            <Field label={t('companyLabel')} className="sm:col-span-2">
              <Input
                value={form.companyName}
                onChange={(e) => set('companyName', e.target.value)}
              />
            </Field>
          ) : (
            <>
              <Field label={t('firstNameLabel')}>
                <Input value={form.firstName} onChange={(e) => set('firstName', e.target.value)} />
              </Field>
              <Field label={t('lastNameLabel')}>
                <Input value={form.lastName} onChange={(e) => set('lastName', e.target.value)} />
              </Field>
            </>
          )}
          <Field label={t('emailLabel')} htmlFor="profile-email">
            {changingEmail ? (
              <div className="space-y-1">
                <div className="flex gap-2">
                  <Input
                    id="profile-email"
                    type="email"
                    value={newEmail}
                    autoComplete="email"
                    onChange={(e) => setNewEmail(e.target.value)}
                    placeholder={t('newEmailPlaceholder')}
                    className="text-base sm:text-sm"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={sendingEmail || !newEmail.includes('@') || !emailProof}
                    onClick={() => void requestEmailChange()}
                  >
                    {sendingEmail && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                    {t('sendConfirmation')}
                  </Button>
                </div>
                <EmailTypoHint value={newEmail} locale={locale} onAccept={setNewEmail} />
                {profile.hasPortalPassword ? (
                  <Input
                    type="password"
                    value={emailProof}
                    autoComplete="current-password"
                    aria-label={t('password.currentPasswordLabel')}
                    placeholder={t('password.currentPasswordLabel')}
                    onChange={(e) => setEmailProof(e.target.value)}
                    className="text-base sm:text-sm"
                  />
                ) : (
                  <SecurityCodeField
                    session={session}
                    purpose="email"
                    email={profile.email ?? ''}
                    value={emailProof}
                    onChange={setEmailProof}
                  />
                )}
              </div>
            ) : (
              <div className="flex gap-2">
                <Input id="profile-email" value={profile.email ?? ''} disabled />
                {profile.email && (
                  <Button size="sm" variant="ghost" onClick={() => setChangingEmail(true)}>
                    {t('changeEmail')}
                  </Button>
                )}
              </div>
            )}
          </Field>
          {isBusiness && (
            <Field label={t('billingEmailLabel')}>
              <Input
                type="email"
                value={form.billingEmail}
                placeholder={profile.email ?? ''}
                onChange={(e) => set('billingEmail', e.target.value)}
              />
            </Field>
          )}
          <Field label={t('phoneLabel')}>
            <Input type="tel" value={form.phone} onChange={(e) => set('phone', e.target.value)} />
          </Field>
          <Field label={t('addressLabel')} className="sm:col-span-2">
            <Input value={form.address} onChange={(e) => set('address', e.target.value)} />
          </Field>
          <Field label={t('postalCodeLabel')}>
            <Input value={form.postalCode} onChange={(e) => set('postalCode', e.target.value)} />
          </Field>
          <Field label={t('cityLabel')}>
            <Input value={form.city} onChange={(e) => set('city', e.target.value)} />
          </Field>
          <Field label={t('countryLabel')}>
            <select
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-base sm:text-sm"
              value={form.country}
              onChange={(e) => set('country', e.target.value)}
            >
              {!COUNTRY_CODES.includes(form.country) && (
                <option value={form.country}>{form.country}</option>
              )}
              {countries.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('documentTypeLabel')} htmlFor="profile-document-type">
            <Select
              value={form.documentType || NO_DOC_TYPE}
              onValueChange={(v) => set('documentType', v === NO_DOC_TYPE ? '' : v)}
            >
              <SelectTrigger id="profile-document-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_DOC_TYPE}>{t('documentTypePlaceholder')}</SelectItem>
                {[
                  ...DOC_TYPES,
                  ...(form.documentType && !DOC_TYPES.includes(form.documentType)
                    ? [form.documentType]
                    : []),
                ].map((d) => (
                  <SelectItem key={d} value={d}>
                    {d === 'Pasaporte'
                      ? t('docTypePassport')
                      : d === 'Otro'
                        ? t('docTypeOther')
                        : d}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label={t('documentNumberLabel')}>
            <Input
              value={form.documentNumber}
              onChange={(e) => set('documentNumber', e.target.value)}
            />
          </Field>
          <Field label={t('languageLabel')} htmlFor="profile-language">
            <Select
              value={locale}
              disabled={savingLocale}
              onValueChange={(v) => void changeLocale(v)}
            >
              <SelectTrigger id="profile-language">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={'es' satisfies PortalLocale}>{t('languageEs')}</SelectItem>
                <SelectItem value={'en' satisfies PortalLocale}>{t('languageEn')}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        </div>
        <Button onClick={save} disabled={saving}>
          {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
          {t('save')}
        </Button>

        {!profile.email && <p className="text-xs text-muted-foreground">{t('noEmail')}</p>}

        {profile.email && (
          <PasswordSection
            email={profile.email}
            session={session}
            hasPassword={profile.hasPortalPassword}
            onChanged={(renewed) => {
              setProfile((p) => (p ? { ...p, hasPortalPassword: true } : p));
              onSessionRenewed(renewed);
            }}
          />
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
          <div className="text-sm">
            <p className="font-medium">{t('dataTitle')}</p>
            <p className="text-xs text-muted-foreground">{t('dataDescription')}</p>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={downloading}
            onClick={() => void downloadData()}
          >
            {downloading && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t('downloadData')}
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
          <div className="text-sm">
            <p className="font-medium">{t('closeAllTitle')}</p>
            <p className="text-xs text-muted-foreground">{t('closeAllDescription')}</p>
          </div>
          <Button variant="outline" size="sm" disabled={closingAll} onClick={() => void closeAll()}>
            {closingAll && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t('closeAllButton')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/** Fijar/cambiar la contraseña de acceso al portal (opt-in). */
function PasswordSection({
  email,
  session,
  hasPassword,
  onChanged,
}: {
  email: string;
  session: PortalSessionDto;
  hasPassword: boolean;
  onChanged: (renewed: PortalSessionDto) => void;
}) {
  const t = useTranslations('portal.consume.profile.password');
  const tCode = useTranslations('portal.consume.profile.code');
  const [current, setCurrent] = useState('');
  const [code, setCode] = useState('');
  const [pwd, setPwd] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saving, setSaving] = useState(false);

  async function save() {
    if (pwd.length < 8) {
      toast.error(t('tooShort'));
      return;
    }
    if (isCommonPassword(pwd)) {
      toast.error(t('passwordCommon'));
      return;
    }
    if (pwd !== confirm) {
      toast.error(t('mismatch'));
      return;
    }
    setSaving(true);
    try {
      const renewed = await portalApiFetch<PortalSessionDto>('/portal/me/password', {
        method: 'POST',
        json: {
          password: pwd,
          installedApp: isInstalledApp(),
          ...(hasPassword ? { currentPassword: current } : { code }),
        },
        headers: { Authorization: `Bearer ${session.accessToken}` },
        requiresAuth: false,
      });
      setCurrent('');
      setPwd('');
      setConfirm('');
      setCode('');
      onChanged(renewed);
      toast.success(t('saved'));
    } catch (err) {
      const errorCode = err instanceof ApiError ? err.body.code : null;
      toast.error(
        errorCode === 'identity_code_invalid'
          ? tCode('invalid')
          : errorCode === 'current_password_invalid'
            ? t('currentInvalid')
            : err instanceof ApiError
              ? err.body.message
              : t('saveError'),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3 rounded-md border p-3">
      <div className="flex items-center gap-2 text-sm font-medium">
        <KeyRound className="h-4 w-4 text-muted-foreground" />
        {hasPassword ? t('changeTitle') : t('createTitle')}
      </div>
      <p className="text-xs text-muted-foreground">
        {hasPassword ? t('changeDescription') : t('createDescription')}
      </p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {hasPassword && (
          <Field label={t('currentPasswordLabel')} className="sm:col-span-2">
            <Input
              type="password"
              value={current}
              autoComplete="current-password"
              onChange={(e) => setCurrent(e.target.value)}
              className="text-base sm:text-sm"
            />
          </Field>
        )}
        <Field label={t('newPasswordLabel')}>
          <Input
            type="password"
            value={pwd}
            autoComplete="new-password"
            onChange={(e) => setPwd(e.target.value)}
            className="text-base sm:text-sm"
          />
        </Field>
        <Field label={t('confirmPasswordLabel')}>
          <Input
            type="password"
            value={confirm}
            autoComplete="new-password"
            onChange={(e) => setConfirm(e.target.value)}
            className="text-base sm:text-sm"
          />
        </Field>
      </div>
      {!hasPassword && (
        <SecurityCodeField
          session={session}
          purpose="password"
          email={email}
          value={code}
          onChange={setCode}
        />
      )}
      <Button
        variant="outline"
        size="sm"
        onClick={save}
        disabled={saving || !pwd || !confirm || (hasPassword ? !current : code.length !== 6)}
      >
        {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
        {hasPassword ? t('updateButton') : t('saveButton')}
      </Button>
    </div>
  );
}

function Field({
  label,
  className,
  htmlFor,
  children,
}: {
  label: string;
  className?: string;
  /** Id del control cuando no es el hijo directo. */
  htmlFor?: string;
  children: React.ReactNode;
}) {
  // La etiqueta va asociada a su campo para que un lector de pantalla lo nombre.
  const generated = useId();
  const id = htmlFor ?? generated;
  return (
    <div className={`space-y-1 ${className ?? ''}`}>
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      {!htmlFor && isValidElement<{ id?: string }>(children)
        ? cloneElement(children, { id })
        : children}
    </div>
  );
}
