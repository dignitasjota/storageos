import { featuresForPlan, permissionsForRole } from '@storageos/shared';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from './api';
import { rememberOwnTab } from './impersonation';
import { rememberTenantSlug } from './last-tenant';
import { useAuthStore } from './store';

import type {
  AuthSuccessResponse,
  ForgotPasswordInput,
  LoginInput,
  LoginRequires2faEnrolmentResponse,
  LoginRequires2faResponse,
  MeResponse,
  Permission,
  RegisterInput,
  RegisterPendingResponse,
  ResendVerificationInput,
  ResetPasswordInput,
  TenantBillingStatusDto,
  SepaMandateTierStatusDto,
  TenantFeature,
  VerifyEmailInput,
} from '@storageos/shared';

import { clearAppActivity, markAppActive } from '@/lib/app-lock/idle';
import { rememberStaffPush, removeStaffPushOnLogout } from '@/lib/push/staff-device';

type LoginResponse =
  | AuthSuccessResponse
  | LoginRequires2faResponse
  | LoginRequires2faEnrolmentResponse;

export const meQueryKey = ['auth', 'me'] as const;

/**
 * Tras entrar (contraseña, verificación en dos pasos, invitación…): rellena
 * `/auth/me` con un perfil provisional completo (permisos y funciones según
 * el rol y el plan) para que el panel pinte sin esperar, y lo pide de nuevo
 * al servidor, que tiene los permisos de un rol a medida y los locales.
 */
export function seedMeFromAuth(qc: QueryClient, data: AuthSuccessResponse): void {
  rememberOwnTab();
  // Lo que quedara de otra sesión en esta pestaña no es de este usuario.
  qc.clear();
  qc.setQueryData<MeResponse>(meQueryKey, {
    user: data.user,
    tenant: data.tenant,
    subscription: data.subscription,
    permissions: permissionsForRole(data.user.role),
    features: featuresForPlan(data.subscription.planSlug),
    facilityScope: null,
  });
  void qc.invalidateQueries({ queryKey: meQueryKey });
}

/** Carga del perfil del usuario autenticado. */
export function useMe(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: meQueryKey,
    queryFn: () => apiFetch<MeResponse>('/auth/me'),
    enabled: options.enabled ?? true,
    staleTime: 60_000,
  });
}

/** Permisos efectivos del usuario actual (derivados de su rol). */
export function usePermissions(): Permission[] {
  const { data } = useMe();
  return data?.permissions ?? [];
}

/**
 * ¿El usuario actual tiene el permiso indicado? Úsalo para mostrar/ocultar o
 * deshabilitar acciones en la UI. La autorización REAL la impone el backend
 * (`PermissionsGuard`); esto es solo cosmético.
 */
export function useHasPermission(permission: Permission): boolean {
  return usePermissions().includes(permission);
}

/**
 * ¿Ve todos los locales? Las pantallas de toda la empresa (remesas SEPA,
 * conciliación bancaria) son solo para ellos. Mientras carga, se da por sí.
 */
export function useCompanyWide(): boolean {
  const { data } = useMe();
  return !Array.isArray(data?.facilityScope);
}

/** Features premium incluidas en el plan del tenant. */
export function useFeatures(): TenantFeature[] {
  const { data } = useMe();
  return data?.features ?? [];
}

/**
 * ¿El plan del tenant incluye esta feature? Gating por plan (cosmético; sirve
 * para ocultar módulos del menú y mostrar upsell en las páginas premium).
 */
export function useHasFeature(feature: TenantFeature): boolean {
  return useFeatures().includes(feature);
}

/** POST /auth/login con email/password/tenantSlug. */
/**
 * Marca del tenant para el panel del equipo, solo si su plan incluye «Panel
 * con tu marca» (`branded_panel`); si no, null y el panel es de TrasterOS.
 */
export function usePanelBrand(): {
  slug: string;
  name: string;
  brandColor: string | null;
  logoUrl: string | null;
  logoUploaded: boolean;
} | null {
  const { data } = useMe();
  if (!data?.features?.includes('branded_panel')) return null;
  const t = data.tenant;
  return {
    slug: t.slug,
    name: t.name,
    brandColor: t.brandColor,
    logoUrl: t.logoUrl,
    logoUploaded: t.logoUploaded,
  };
}

export function useLogin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: LoginInput) =>
      apiFetch<LoginResponse>('/auth/login', {
        method: 'POST',
        json: input,
        requiresAuth: false,
      }),
    onSuccess: (data) => {
      if ('requires2fa' in data || 'requires2faEnrolment' in data) return;
      useAuthStore.getState().setAccessToken(data.accessToken);
      markAppActive();
      seedMeFromAuth(queryClient, data);
    },
  });
}

/**
 * POST /auth/register. NO emite tokens: el frontend debe redirigir al
 * usuario a la pantalla "te hemos enviado un email".
 */
export function useRegister() {
  return useMutation({
    mutationFn: (input: RegisterInput) =>
      apiFetch<RegisterPendingResponse>('/auth/register', {
        method: 'POST',
        json: input,
        requiresAuth: false,
      }),
    onSuccess: (data) => rememberTenantSlug(data.tenant.slug),
  });
}

/** POST /auth/verify-email. Devuelve tokens y arranca sesion. */
export function useVerifyEmail() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: VerifyEmailInput) =>
      apiFetch<LoginResponse>('/auth/verify-email', {
        method: 'POST',
        json: input,
        requiresAuth: false,
      }),
    onSuccess: (data) => {
      // Falta el segundo paso: todavía no hay sesión.
      if (!('accessToken' in data)) return;
      rememberTenantSlug(data.tenant.slug);
      useAuthStore.getState().setAccessToken(data.accessToken);
      markAppActive();
      seedMeFromAuth(queryClient, data);
    },
  });
}

export function useResendVerification() {
  return useMutation({
    mutationFn: (input: ResendVerificationInput) =>
      apiFetch<void>('/auth/resend-verification', {
        method: 'POST',
        json: input,
        requiresAuth: false,
      }),
  });
}

export function useForgotPassword() {
  return useMutation({
    mutationFn: (input: ForgotPasswordInput) =>
      apiFetch<void>('/auth/password/forgot', {
        method: 'POST',
        json: input,
        requiresAuth: false,
      }),
  });
}

export function useResetPassword() {
  return useMutation({
    mutationFn: (input: ResetPasswordInput) =>
      apiFetch<void>('/auth/password/reset', {
        method: 'POST',
        json: input,
        requiresAuth: false,
      }),
  });
}

/** POST /auth/logout. */
export function useLogout() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      // Antes de perder la sesión: el dispositivo deja de recibir sus avisos.
      // Con tope, para que un navegador atascado no impida salir.
      await Promise.race([
        removeStaffPushOnLogout().catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      try {
        await apiFetch<void>('/auth/logout', { method: 'POST' });
      } catch {
        // ignore
      }
    },
    onSettled: () => {
      useAuthStore.getState().clear();
      clearAppActivity();
      // Nada de esta sesión puede quedar para quien entre después en la pestaña.
      queryClient.clear();
    },
  });
}

/** POST /auth/logout-all. */
export function useLogoutAll() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<{ revokedCount: number }>('/auth/logout-all', { method: 'POST' }),
    onSettled: () => {
      // El servidor ya ha borrado los dispositivos: que no se repongan solos.
      rememberStaffPush(null);
      useAuthStore.getState().clear();
      clearAppActivity();
      // Nada de esta sesión puede quedar para quien entre después en la pestaña.
      queryClient.clear();
    },
  });
}

/**
 * Clientes domiciliados y tramo de la domiciliación SEPA de la plataforma
 * (línea de Remesas SEPA). `status` null si no tiene SEPA.
 */
export function useSepaTierStatus(enabled = true) {
  return useQuery({
    queryKey: ['billing-status', 'sepa-tier'],
    queryFn: () =>
      apiFetch<{ status: SepaMandateTierStatusDto | null }>('/settings/billing-status/sepa-tier'),
    enabled,
    staleTime: 60_000,
  });
}

/** Estado de cuenta del tenant (pagos pendientes) para el banner y el FeatureGate. */
export function useBillingStatus() {
  return useQuery({
    queryKey: ['billing-status'],
    queryFn: () => apiFetch<TenantBillingStatusDto>('/settings/billing-status'),
    refetchInterval: 120_000,
  });
}
