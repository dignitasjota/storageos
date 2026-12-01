'use client';

import { describeTwoFactorPolicy, twoFactorPolicyActive } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { toast } from 'sonner';

import type {
  TenantRoleDto,
  TenantSecuritySettingsResponse,
  TwoFactorPolicyScope,
} from '@storageos/shared';

import { SectionError } from '@/components/dashboard/section-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { ApiError } from '@/lib/auth/api';
import { useHasPermission, useMe } from '@/lib/auth/hooks';
import { useTenantRoles } from '@/lib/tenant-roles/hooks';
import {
  useTenantSecuritySettings,
  useUpdateTenantSecuritySettings,
} from '@/lib/tenant-settings/hooks';

/** Seguridad de la empresa: a quién se exige la verificación en dos pasos. */
export default function CompanySecuritySettingsPage() {
  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Seguridad de la empresa</h1>
        <p className="text-sm text-muted-foreground">
          Reglas que aplican a todo tu equipo. Tu propia verificación en dos pasos está en «Perfil».
        </p>
      </div>
      <TenantSecurityPolicyCard />
    </div>
  );
}

/**
 * Regla de la empresa: a quién se exige la verificación en dos pasos (nadie,
 * propietarios y gestores o todo el equipo) y, además, roles a medida
 * concretos. Quien esté incluido y no la tenga la activa al entrar o al
 * renovarse su sesión. Solo el propietario la cambia.
 */
function TenantSecurityPolicyCard() {
  const t = useTranslations('security.policy');
  const tCommon = useTranslations('common');
  const canManage = useHasPermission('settings:manage');
  const me = useMe();
  const isOwner = me.data?.user.role === 'owner';
  const settings = useTenantSecuritySettings(canManage);
  const roles = useTenantRoles(canManage && isOwner);
  const update = useUpdateTenantSecuritySettings();

  if (!canManage) return null;
  if (settings.isError) {
    return (
      <Card>
        <CardContent>
          <SectionError onRetry={() => void settings.refetch()} />
        </CardContent>
      </Card>
    );
  }
  if (settings.isLoading || !settings.data) {
    return (
      <Card>
        <CardContent className="flex items-center justify-center py-12">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </CardContent>
      </Card>
    );
  }

  return (
    <PolicyForm
      // Se vuelve a montar cuando cambia lo guardado, así el formulario parte de ello.
      key={`${settings.data.twoFactorScope}:${settings.data.twoFactorRoleIds.join(',')}`}
      saved={settings.data}
      roles={roles.data ?? []}
      canEdit={isOwner}
      saving={update.isPending}
      onSave={async (input) => {
        try {
          const res = await update.mutateAsync(input);
          toast.success(
            `${t('saved')} ${t('summary', {
              who: describeTwoFactorPolicy(
                { scope: res.twoFactorScope, roleIds: res.twoFactorRoleIds },
                res.twoFactorRoles.map((r) => r.name),
              ),
            })}`,
          );
        } catch (err) {
          const msg = err instanceof ApiError ? err.body.message : tCommon('errors.network');
          toast.error(msg);
        }
      }}
    />
  );
}

function PolicyForm({
  saved,
  roles,
  canEdit,
  saving,
  onSave,
}: {
  saved: TenantSecuritySettingsResponse;
  roles: TenantRoleDto[];
  canEdit: boolean;
  saving: boolean;
  onSave: (input: { twoFactorScope: TwoFactorPolicyScope; twoFactorRoleIds: string[] }) => void;
}) {
  const t = useTranslations('security.policy');
  const tCommon = useTranslations('common');
  const [scope, setScope] = useState<TwoFactorPolicyScope>(saved.twoFactorScope);
  const [roleIds, setRoleIds] = useState<string[]>(saved.twoFactorRoleIds);

  const active = twoFactorPolicyActive({
    scope: saved.twoFactorScope,
    roleIds: saved.twoFactorRoleIds,
  });
  const savedRoles = new Set(saved.twoFactorRoleIds);
  const dirty =
    scope !== saved.twoFactorScope ||
    (scope !== 'all' &&
      (roleIds.length !== savedRoles.size || roleIds.some((id) => !savedRoles.has(id))));

  const options: { value: TwoFactorPolicyScope; label: string; hint: string }[] = [
    { value: 'none', label: t('scopeNone'), hint: t('scopeNoneHint') },
    { value: 'managers', label: t('scopeManagers'), hint: t('scopeManagersHint') },
    { value: 'all', label: t('scopeAll'), hint: t('scopeAllHint') },
  ];
  // El propietario elige entre todos sus roles; quien solo ve la regla, los ya elegidos.
  const roleOptions = canEdit ? roles : saved.twoFactorRoles;

  function toggleRole(id: string, checked: boolean) {
    setRoleIds((prev) => (checked ? [...prev, id] : prev.filter((r) => r !== id)));
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <CardTitle>{t('title')}</CardTitle>
          <Badge variant={active ? 'default' : 'outline'}>{active ? t('on') : t('off')}</Badge>
        </div>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <p className="text-sm text-muted-foreground">{t('detail')}</p>
        {!canEdit && <p className="text-sm font-medium">{t('ownerOnly')}</p>}

        <fieldset className="space-y-2" disabled={!canEdit || saving}>
          <legend className="mb-2 text-sm font-medium">{t('scopeLabel')}</legend>
          {options.map((o) => (
            <label
              key={o.value}
              className="flex cursor-pointer items-start gap-3 rounded-md border p-3 has-[:checked]:border-primary has-[:disabled]:cursor-not-allowed"
            >
              <input
                type="radio"
                name="two-factor-scope"
                value={o.value}
                checked={scope === o.value}
                onChange={() => setScope(o.value)}
                className="mt-1 size-4 accent-primary"
              />
              <span>
                <span className="block text-sm font-medium">{o.label}</span>
                <span className="block text-xs text-muted-foreground">{o.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>

        <div className="space-y-2">
          <p className="text-sm font-medium">{t('rolesLabel')}</p>
          {scope === 'all' ? (
            <p className="text-xs text-muted-foreground">{t('rolesAll')}</p>
          ) : roleOptions.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('rolesEmpty')}</p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">{t('rolesHint')}</p>
              <ul className="space-y-2">
                {roleOptions.map((r) => (
                  <li key={r.id} className="flex items-center gap-2">
                    <Checkbox
                      id={`two-factor-role-${r.id}`}
                      checked={roleIds.includes(r.id)}
                      disabled={!canEdit || saving}
                      onCheckedChange={(v) => toggleRole(r.id, v === true)}
                    />
                    <Label htmlFor={`two-factor-role-${r.id}`} className="font-normal">
                      {r.name}
                    </Label>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        {canEdit && (
          <Button
            onClick={() =>
              onSave({ twoFactorScope: scope, twoFactorRoleIds: scope === 'all' ? [] : roleIds })
            }
            disabled={!dirty || saving}
          >
            {saving ? tCommon('loading') : t('save')}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
