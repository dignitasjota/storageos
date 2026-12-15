import {
  keepPreviousData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

import { compressImage } from '../images/compress';
import { liveRefetchInterval } from '../realtime/store';

import { adminApiFetch, adminApiFetchBlob } from './api';
import { useAdminAuthStore } from './auth-store';
import { LIVE_METRICS } from './live-metrics';

import type {
  BlogCoverUploadResponseDto,
  CreatePlatformBlogPostInput,
  PlatformBlogPostDto,
  PlatformBlogPostListItemDto,
  UpdatePlatformBlogPostInput,
  PlatformBlogPreviewDto,
  PlatformBlogSettings,
  PlatformBlogStatsDto,
  PlatformBlogLinkTargetsDto,
  PlatformBlogSearchStatsDto,
  PlatformBlogVersionDto,
  PlatformBlogVersionSummaryDto,
  BlogImageDto,
  CreateTodaySnoozeInput,
  TodayBatchInput,
  TodayFailedJobsInput,
  UndoTodaySnoozeInput,
  AssignTodayInput,
  TodaySummarySettingsInput,
  AdminTodaySummarySettingsDto,
  AdminTodayTrendDayDto,
  AdminFailedJobsPageDto,
  CreateSecurityBlockInput,
  SecurityBlockDto,
  SuperAdminOpenSessionDto,
  PlatformSecuritySettingsDto,
  SuperAdminChangePasswordInput,
  SuperAdminForgotPasswordInput,
  SuperAdminResetPasswordInput,
  SuperAdminRoleValue,
  UpdatePlatformSecuritySettingsInput,
  ApplicationFeeReportDto,
  CatalogPriceChangeDto,
  PlanPricePreviewDto,
  PlatformCouponRedemptionsDto,
  PlatformQuoteOfferDto,
  PlatformQuoteOffersDto,
  TenantApplicationFeeDto,
  MessageAttachmentUploadDto,
  AdminSearchResultDto,
  AdminTenantOverviewDto,
  AdminBillingCalendarDto,
  AdminReceivablesDto,
  AdminTenantAccountDto,
  AdminQuoteDto,
  AdminQuoteInput,
  AdminQuoteStartDto,
  SendAdminQuoteInput,
  AdminAddonOpportunityDto,
  AdminProposeAddonResultDto,
  ProposeAddonInput,
  AdminApprovalRequestDto,
  PlatformCouponTenantsDto,
  SubscriptionCouponPreviewDto,
  ApprovalStatus,
  CreateApprovalRequestInput,
  ChatAlertSaveResultDto,
  ChatAlertSendResultDto,
  ChatAlertSettingsDto,
  UpdateChatAlertSettingsInput,
  AdminTimelineKind,
  AdminTimelinePageDto,
  AdminTenantSummaryDto,
  PlatformPaymentSettingsDto,
  UpdatePlatformPaymentSettingsInput,
  PlatformContactSettingsDto,
  UpdatePlatformContactSettingsInput,
  TenantDataExportDto,
  AdminSupportIncidentDto,
  AdminSupportStatsDto,
  AdminTicketContextDto,
  AdminTicketView,
  AdminTicketViewCounts,
  SupportCannedResponseDto,
  UpdateAdminTicketInput,
  UpsertSupportCannedResponseInput,
  AdminProductUpdateDto,
  UpsertProductUpdateInput,
  AdminUsageDto,
  AdminTenantConfigDto,
  AdminBillingHealthDto,
  AdminCronStatusDto,
  AdminSystemMaintenanceDto,
  StartMaintenanceInput,
  AccountantExportDto,
  RectifyPlatformInvoiceInput,
  HoldedSeriesListDto,
  HoldedTestResultDto,
  PlatformHoldedSettingsDto,
  PlatformHoldedReviewItemDto,
  ResolvePlatformHoldedReviewInput,
  UpdatePlatformHoldedSettingsInput,
  AdminAddonAnalyticsDto,
  AdminTenantNotesDto,
  UpdateTenantNotesInput,
  AdminTrialDto,
  PlatformCouponDto,
  CreatePlatformCouponInput,
  UpdatePlatformCouponInput,
  ExtendTrialsBatchInput,
  ExtendTrialsBatchResultDto,
  AdminChangePlanPreviewDto,
  AdminFinanceOverviewDto,
  PlatformBillingSettingsDto,
  PlatformInvoiceDto,
  PlatformInvoiceResendDto,
  PlatformInvoicesPdfRepairDto,
  PlatformInvoicesReviewDto,
  UpdatePlatformBillingSettingsInput,
  DunningRunResultDto,
  PlatformDunningSettingsDto,
  UpdatePlatformDunningSettingsInput,
  PlatformSepaSettingsDto,
  UpdatePlatformSepaSettingsInput,
  PlatformSepaMandateDto,
  PlatformSepaMandateRowDto,
  PlatformSepaRemittanceDto,
  PlatformSepaRemittancePreviewDto,
  PlatformSepaBankResponsePreviewDto,
  PlatformSepaBankResponseResultDto,
  CreatePlatformSepaRemittanceInput,
  PlatformFounderOfferDto,
  PlatformLogoUploadDto,
  PlatformWebsiteDto,
  PlatformHomeTextsInput,
  EmailUsageDto,
  LegalVersionDto,
  LegalFillDataDto,
  UpdatePlatformFooterInput,
  UpdatePlatformSeoInput,
  LegalDocumentDto,
  LegalSlug,
  UpdateLegalDocumentInput,
  UpdatePlatformFounderOfferInput,
  SuperAdminNotificationDto,
  AddTicketMessageInput,
  AdminAdoptionDto,
  AdminAtRiskDto,
  RetentionPlaybookResultDto,
  AdminCustomDomainDto,
  AdminSubdomainCheckDto,
  AdminSubdomainSettingsDto,
  WildcardCheckResultDto,
  AdminTenantSubdomainDto,
  AssignAddonInput,
  SaasAddonDto,
  TenantBillingSummaryDto,
  SepaContractPreviewDto,
  AdminTodayBatchResultDto,
  AdminTodayCountDto,
  AdminTodayDto,
  AdminTodayVisitDto,
  TenantLimitsDto,
  UpsertSaasAddonInput,
  AdminOnboardingDto,
  AdminTenantFeaturesDto,
  AdminImpersonationSessionDto,
  AdminImpersonationActivityDto,
  PlatformAlertSettingsDto,
  PlatformAlertRunResultDto,
  TenantLifecycleRunResultDto,
  AdminWeeklyDigestResultDto,
  UpdatePlatformAlertSettingsInput,
  PlatformEmailSettingsDto,
  UpdatePlatformEmailSettingsInput,
  UpdatePlatformSendersInput,
  TestEmailResultDto,
  TestEmailStatusDto,
  SendTestEmailInput,
  PlatformDomainStatusDto,
  PlatformSendersDto,
  UnusedBrevoDomainDto,
  EmailSuppressionDto,
  UnblockEmailAddressResultDto,
  AdminHealthSegment,
  AdminTenantHealthDto,
  AdminTenantsHealthDto,
  TenantFeature,
  AdminBroadcastInput,
  AdminBroadcastResultDto,
  AdminEmailTenantInput,
  AdminEmailTenantResultDto,
  AdminChurnByReasonDto,
  AdminLtvDto,
  AdminMetricsDto,
  AdminMetricsMrrMovementsDto,
  AdminMrrForecastDto,
  AdminPaymentRetryAnalysisDto,
  AdminRetentionDto,
  AdminSupportTicketsPageDto,
  AdminSystemHealthDto,
  AdminTenantActionInput,
  SuspendTenantInput,
  AdminTenantCustomerDto,
  AdminTenantDto,
  AdminTenantsListResponseDto,
  PlatformEmailLogPageDto,
  AdminUpdateTenantInput,
  AdminTenantFacilityDto,
  AdminTenantInvoicingDto,
  AdminTenantUnitDto,
  AdminTenantUserDto,
  AnonymizeTenantResultDto,
  AssignTicketInput,
  ChangePlanInput,
  ExtendTrialInput,
  SubscriptionPlanDto,
  UpsertSubscriptionPlanFormInput,
  ImpersonateInput,
  ImpersonationTokenDto,
  SecurityEventTypeValue,
  SecurityEventsListResponseDto,
  SuperAdminAuditLogsListResponseDto,
  SuperAdminAuditTenantOptionDto,
  CreateSuperAdminInput,
  SetSuperAdminActiveInput,
  SuperAdminAccountDetailDto,
  SuperAdminDto,
  SuperAdminEmailResultDto,
  SuperAdminHandoverDto,
  UpdateSuperAdminInput,
  SuperAdminLoginInput,
  SuperAdminLoginRequires2faResponse,
  SuperAdminRecoveryCodesResponse,
  SuperAdminSessionDto,
  SuperAdminSetup2faResponse,
  SuperAdminTwoFactorChallengeInput,
  SuperAdminTwoFactorDisableInput,
  SuperAdminTwoFactorRegenerateInput,
  SuperAdminTwoFactorStatusResponse,
  SuperAdminTwoFactorVerifyInput,
  SupportTicketDto,
  SupportTicketPriorityValue,
  SupportTicketStatusValue,
  CreateManualSaasPaymentInput,
  CreateTenantFollowupInput,
  CreateTenantInteractionInput,
  TenantFollowupDto,
  TenantInteractionDto,
  TenantSubscriptionPaymentDto,
  TransitionTicketInput,
  RedsysSettingsDto as PlatformRedsysSettingsDto,
  UpdateRedsysSettingsInput as UpdatePlatformRedsysSettingsInput,
  PlatformRedsysActivityDto,
  PlatformRedsysCardNoticesDto,
  PlatformRedsysCardNoticesRunDto,
  PlatformRedsysOrdersPageDto,
  RedsysOrderViewStatus,
  RedsysTestResultDto,
  TestRedsysSettingsInput,
  TenantResetInput,
  TenantResetPreviewDto,
  TenantResetResultDto,
  AdminTenantWebIndexingDto,
  AdminWebIndexingPreviewDto,
  WebIndexingMode,
  AdminQueueStatusDto,
  AdminRetryPreviewDto,
  AdminRetryResultDto,
} from '@storageos/shared';

// ============================================================================
// Auth — login / refresh / logout / me
// ============================================================================

export const adminMeKey = ['admin', 'me'] as const;

type AdminLoginResponse = SuperAdminSessionDto | SuperAdminLoginRequires2faResponse;

/**
 * Todo lo de la ficha de un tenant (las claves usan `tenants`, `tenant`,
 * `tenant-billing-summary` y la pestaña Negocio): tras una acción que cambia su
 * suscripción, su resumen o su historial.
 */
export function invalidateTenant(qc: QueryClient, tenantId: string): void {
  void qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId] });
  void qc.invalidateQueries({ queryKey: ['admin', 'tenant', tenantId] });
  void qc.invalidateQueries({ queryKey: ['admin', 'tenant-billing-summary', tenantId] });
  void qc.invalidateQueries({ queryKey: ['admin', 'tenant-limits', tenantId] });
  void qc.invalidateQueries({ queryKey: ['admin', 'business', 'tenant', tenantId] });
}

export function useAdminMe() {
  const token = useAdminAuthStore((s) => s.superAdminToken);
  return useQuery({
    queryKey: adminMeKey,
    queryFn: () => adminApiFetch<SuperAdminDto>('/admin/auth/me'),
    enabled: Boolean(token),
    staleTime: 60_000,
    // Si le cambian el rol, el panel lo nota al volver a la pestaña o en unos minutos.
    refetchOnWindowFocus: true,
    refetchInterval: 5 * 60_000,
    retry: false,
  });
}

export function useAdminLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SuperAdminLoginInput) =>
      adminApiFetch<AdminLoginResponse>('/admin/auth/login', {
        method: 'POST',
        json: input,
        requiresAuth: false,
      }),
    onSuccess: (data) => {
      // Si requires2fa la sesion aun no esta abierta — esperamos a que la
      // pantalla complete el challenge.
      if ('requires2fa' in data) return;
      useAdminAuthStore.getState().setSession(data.accessToken, data.admin);
      qc.setQueryData(adminMeKey, data.admin);
    },
  });
}

export function useAdmin2faChallenge() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SuperAdminTwoFactorChallengeInput) =>
      adminApiFetch<SuperAdminSessionDto>('/admin/auth/2fa/challenge', {
        method: 'POST',
        json: input,
        requiresAuth: false,
      }),
    onSuccess: (data) => {
      useAdminAuthStore.getState().setSession(data.accessToken, data.admin);
      qc.setQueryData(adminMeKey, data.admin);
    },
  });
}

export function useAdminLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      try {
        await adminApiFetch<void>('/admin/auth/logout', { method: 'POST' });
      } catch {
        // Ignoramos: aunque el backend rechace, limpiamos local.
      }
    },
    onSettled: () => {
      useAdminAuthStore.getState().clear();
      qc.removeQueries({ queryKey: ['admin'] });
    },
  });
}

// ============================================================================
// 2FA management
// ============================================================================

export const admin2faStatusKey = ['admin', '2fa', 'status'] as const;

export function useAdmin2faStatus(enabled = true) {
  const token = useAdminAuthStore((s) => s.superAdminToken);
  return useQuery({
    queryKey: admin2faStatusKey,
    queryFn: () => adminApiFetch<SuperAdminTwoFactorStatusResponse>('/admin/auth/2fa/status'),
    enabled: enabled && Boolean(token),
    staleTime: 0,
    retry: false,
  });
}

export function useAdmin2faSetup() {
  return useMutation({
    mutationFn: () =>
      adminApiFetch<SuperAdminSetup2faResponse>('/admin/auth/2fa/setup', { method: 'POST' }),
  });
}

export function useAdmin2faVerify() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SuperAdminTwoFactorVerifyInput) =>
      adminApiFetch<SuperAdminRecoveryCodesResponse>('/admin/auth/2fa/verify', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: admin2faStatusKey });
    },
  });
}

export function useAdmin2faDisable() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SuperAdminTwoFactorDisableInput) =>
      adminApiFetch<void>('/admin/auth/2fa/disable', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      // Backend revoca todas las sesiones del admin tras desactivar 2FA —
      // limpiamos store; el layout redirige a /admin/login.
      useAdminAuthStore.getState().clear();
      qc.removeQueries({ queryKey: ['admin'] });
    },
  });
}

export function useAdmin2faRegenerateRecoveryCodes() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SuperAdminTwoFactorRegenerateInput) =>
      adminApiFetch<SuperAdminRecoveryCodesResponse>('/admin/auth/2fa/recovery-codes/regenerate', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: admin2faStatusKey });
    },
  });
}

// ============================================================================
// Tenants
// ============================================================================

export interface AdminTenantsFilters {
  status?: string | undefined;
  search?: string | undefined;
  tag?: string | undefined;
}

export const adminTenantsKey = (filters?: AdminTenantsFilters) =>
  ['admin', 'tenants', filters ?? {}] as const;

/** Lista de tenants paginada por cursor («cargar más»). */
export function useAdminTenants(filters?: AdminTenantsFilters) {
  return useInfiniteQuery({
    queryKey: adminTenantsKey(filters),
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => {
      const qs = new URLSearchParams();
      if (filters?.status) qs.set('status', filters.status);
      if (filters?.search) qs.set('search', filters.search);
      if (filters?.tag) qs.set('tag', filters.tag);
      if (pageParam) qs.set('cursor', pageParam);
      return adminApiFetch<AdminTenantsListResponseDto>(
        `/admin/tenants${qs.toString() ? `?${qs}` : ''}`,
      );
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
}

export interface PlatformEmailLogFilters {
  search?: string;
  tenantId?: string;
  kind?: string;
  status?: string;
  announcementId?: string;
  /** Una dirección exacta (ficha de la dirección). */
  recipient?: string;
  /** Días (YYYY-MM-DD) en hora de España, los dos incluidos. */
  from?: string;
  to?: string;
}

/** Historial de los correos de la plataforma, paginado por cursor. */
export function useAdminEmailLog(filters: PlatformEmailLogFilters) {
  return useInfiniteQuery({
    queryKey: ['admin', 'email-log', filters] as const,
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => {
      const qs = new URLSearchParams({ limit: '50' });
      if (filters.search) qs.set('search', filters.search);
      if (filters.tenantId) qs.set('tenantId', filters.tenantId);
      if (filters.kind) qs.set('kind', filters.kind);
      if (filters.status) qs.set('status', filters.status);
      if (filters.announcementId) qs.set('announcementId', filters.announcementId);
      if (filters.recipient) qs.set('recipient', filters.recipient);
      if (filters.from) qs.set('from', filters.from);
      if (filters.to) qs.set('to', filters.to);
      if (pageParam) qs.set('cursor', pageParam);
      return adminApiFetch<PlatformEmailLogPageDto>(`/admin/email-log?${qs}`);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: (prev) => prev,
  });
}

/** Etiquetas estratégicas distintas en uso (para el selector de filtro/segmentación). */
/** Visión general de todos los tenants (una fila con pagos, extras, salud…). */
export function useAdminTenantsOverview() {
  return useQuery({
    queryKey: ['admin', 'tenants', 'overview'] as const,
    queryFn: () => adminApiFetch<AdminTenantOverviewDto[]>('/admin/tenants-overview'),
    staleTime: 30_000,
  });
}

/** Búsqueda global del panel admin (⌘K). */
export function useAdminSearch(q: string) {
  const term = q.trim();
  return useQuery({
    queryKey: ['admin', 'search', term] as const,
    queryFn: () =>
      adminApiFetch<AdminSearchResultDto>(`/admin/search?q=${encodeURIComponent(term)}`),
    enabled: term.length >= 2,
    staleTime: 15_000,
  });
}

export function useAdminTenantTags() {
  return useQuery({
    queryKey: ['admin', 'tenants', 'tags'] as const,
    queryFn: () => adminApiFetch<string[]>('/admin/tenants/tags'),
  });
}

export function useAdminTenant(id: string | undefined) {
  return useQuery({
    queryKey: ['admin', 'tenants', id] as const,
    queryFn: () => adminApiFetch<AdminTenantDto>(`/admin/tenants/${id}`),
    enabled: Boolean(id),
  });
}

/** Edita datos básicos del tenant (soporte). */
export function useUpdateTenant(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AdminUpdateTenantInput) =>
      adminApiFetch<AdminTenantDto>(`/admin/tenants/${id}`, { method: 'PATCH', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'tenants', id] }),
  });
}

export type TenantUserActionName =
  | 'resend-verification'
  | 'verify-email'
  | 'password-reset'
  | 'revoke-sessions'
  | 'disable-2fa'
  | 'deactivate'
  | 'reactivate';

/** Acción de soporte sobre un usuario del tenant (POST al endpoint correspondiente). */
export function useTenantUserAction(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, action }: { userId: string; action: TenantUserActionName }) =>
      adminApiFetch<{ ok?: true; revoked?: number }>(
        `/admin/tenants/${tenantId}/users/${userId}/${action}`,
        { method: 'POST' },
      ),
    onSuccess: () => {
      // «Activar cuenta» cambia también la puesta en marcha (otra clave).
      invalidateTenant(qc, tenantId);
    },
  });
}

/** Usuarios del tenant; `enabled` para cargarlos solo al abrir el desglose. */
export function useAdminTenantUsers(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'users'] as const,
    queryFn: () => adminApiFetch<AdminTenantUserDto[]>(`/admin/tenants/${id}/users`),
    enabled: Boolean(id) && enabled,
  });
}

/** Inquilinos del tenant; `enabled` para cargarlos al abrir el desglose. */
export function useAdminTenantCustomers(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'customers'] as const,
    queryFn: () => adminApiFetch<AdminTenantCustomerDto[]>(`/admin/tenants/${id}/customers`),
    enabled: Boolean(id) && enabled,
  });
}

/** Facturación del negocio del tenant; `enabled` para cargarla al abrir. */
export function useAdminTenantInvoicing(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'invoicing'] as const,
    queryFn: () => adminApiFetch<AdminTenantInvoicingDto>(`/admin/tenants/${id}/invoicing`),
    enabled: Boolean(id) && enabled,
  });
}

/** Locales del tenant; `enabled` para cargarlos al abrir el drill-down. */
export function useAdminTenantFacilities(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'facilities'] as const,
    queryFn: () => adminApiFetch<AdminTenantFacilityDto[]>(`/admin/tenants/${id}/facilities`),
    enabled: Boolean(id) && enabled,
  });
}

/** Trasteros de un local del tenant; carga cuando hay `facilityId`. */
export function useAdminTenantFacilityUnits(
  id: string | undefined,
  facilityId: string | null | undefined,
) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'facilities', facilityId, 'units'] as const,
    queryFn: () =>
      adminApiFetch<AdminTenantUnitDto[]>(`/admin/tenants/${id}/facilities/${facilityId}/units`),
    enabled: Boolean(id) && Boolean(facilityId),
  });
}

export function useSuspendTenant() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: SuspendTenantInput }) =>
      adminApiFetch<AdminTenantDto>(`/admin/tenants/${args.id}/suspend`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
    },
  });
}

export function useReactivateTenant() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      id: string;
      input: AdminTenantActionInput & { forgivePeriod?: boolean };
    }) =>
      adminApiFetch<AdminTenantDto>(`/admin/tenants/${args.id}/reactivate`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
    },
  });
}

export function useExtendTrial() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: ExtendTrialInput }) =>
      adminApiFetch<AdminTenantDto>(`/admin/tenants/${args.id}/extend-trial`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      qc.invalidateQueries({ queryKey: ['admin', 'trials'] });
      qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

/** Finaliza el trial → el tenant pasa a `active` (sin esperar a un pago). */
export function useEndTrial() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: AdminTenantActionInput }) =>
      adminApiFetch<AdminTenantDto>(`/admin/tenants/${args.id}/end-trial`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      qc.invalidateQueries({ queryKey: ['admin', 'tenants', variables.id] });
      qc.invalidateQueries({ queryKey: ['admin', 'trials'] });
    },
  });
}

export function useSetBillingExempt() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; exempt: boolean }) =>
      adminApiFetch<AdminTenantDto>(`/admin/tenants/${args.id}/billing-exempt`, {
        method: 'POST',
        json: { exempt: args.exempt },
      }),
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      qc.invalidateQueries({ queryKey: ['admin', 'tenants', variables.id] });
      qc.invalidateQueries({ queryKey: ['admin', 'metrics'] });
    },
  });
}

/** Pasa el tenant de Stripe a pago manual (cancela Stripe + desvincula). */
export function useSwitchToManualBilling() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<AdminTenantDto>(`/admin/tenants/${id}/switch-to-manual`, { method: 'POST' }),
    onSuccess: (_data, id) => invalidateTenant(qc, id),
  });
}

/** Cambia el modo de cobro de la suscripción ('manual' | 'sepa'). */
export function useSetBillingMode() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; mode: 'manual' | 'sepa' }) =>
      adminApiFetch<AdminTenantDto>(`/admin/tenants/${args.id}/billing-mode`, {
        method: 'POST',
        json: { mode: args.mode },
      }),
    onSuccess: (_data, variables) => invalidateTenant(qc, variables.id),
  });
}

/** Mandato SEPA del tenant (soporte: solo lectura + cancelación). */
export function useAdminTenantSepaMandate(id: string) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'sepa-mandate'] as const,
    queryFn: () =>
      adminApiFetch<{ mandate: PlatformSepaMandateDto | null }>(
        `/admin/tenants/${id}/sepa-mandate`,
      ),
    select: (data) => data.mandate,
    enabled: !!id,
  });
}

/** Todos los mandatos del tenant (también cancelados, sustituidos y caducados). */
export function useAdminTenantSepaMandates(id: string) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'sepa-mandates'] as const,
    queryFn: () => adminApiFetch<PlatformSepaMandateDto[]>(`/admin/tenants/${id}/sepa-mandates`),
    enabled: !!id,
  });
}

/**
 * Cancela el mandato del tenant: si su cuota se domiciliaba, pasa a pago manual
 * en el mismo paso (y su adeudo sale de la remesa sin confirmar).
 */
export function useCancelTenantSepaMandate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; reason: string }) =>
      adminApiFetch<{ cancelled: true }>(`/admin/tenants/${args.id}/sepa-mandate/cancel`, {
        method: 'POST',
        json: { reason: args.reason },
      }),
    onSuccess: (_data, args) => {
      invalidateTenant(qc, args.id);
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', args.id, 'sepa-mandate'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', args.id, 'sepa-mandates'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-sepa'] });
    },
  });
}

/** Mandatos de los tenants para la pantalla «Cuenta SEPA». */
export function useAdminPlatformSepaMandates() {
  return useQuery({
    queryKey: ['admin', 'platform-sepa', 'mandates'] as const,
    queryFn: () => adminApiFetch<PlatformSepaMandateRowDto[]>('/admin/platform-sepa/mandates'),
  });
}

/** Vuelve a incluir en las remesas a un tenant que salió tras dos devoluciones. */
export function useReincludePlatformSepaTenant() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tenantId: string) =>
      adminApiFetch<{ reincluded: true }>(`/admin/platform-sepa/tenants/${tenantId}/reinclude`, {
        method: 'POST',
      }),
    onSuccess: (_data, tenantId) => {
      invalidateTenant(qc, tenantId);
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-sepa'] });
    },
  });
}

// --- Config del acreedor SEPA de la plataforma (cuenta de BBVA de Jota) ---
export function useAdminPlatformSepaSettings() {
  return useQuery({
    queryKey: ['admin', 'platform-sepa', 'settings'] as const,
    queryFn: () => adminApiFetch<PlatformSepaSettingsDto>('/admin/platform-sepa/settings'),
  });
}

export function useUpdatePlatformSepaSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformSepaSettingsInput) =>
      adminApiFetch<PlatformSepaSettingsDto>('/admin/platform-sepa/settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () =>
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-sepa', 'settings'] }),
  });
}

// --- Remesas SEPA de plataforma (domiciliación de la cuota) ---
const platformSepaRemittancesKey = ['admin', 'platform-sepa', 'remittances'] as const;

export function useAdminPlatformSepaRemittances() {
  return useQuery({
    queryKey: platformSepaRemittancesKey,
    queryFn: () => adminApiFetch<PlatformSepaRemittanceDto[]>('/admin/platform-sepa/remittances'),
  });
}

export function useAdminPlatformSepaRemittance(id: string, enabled: boolean) {
  return useQuery({
    queryKey: [...platformSepaRemittancesKey, id] as const,
    queryFn: () =>
      adminApiFetch<PlatformSepaRemittanceDto>(`/admin/platform-sepa/remittances/${id}`),
    enabled,
  });
}

export function usePlatformSepaRemittancePreview() {
  return useMutation({
    mutationFn: () =>
      adminApiFetch<PlatformSepaRemittancePreviewDto>('/admin/platform-sepa/remittances/preview', {
        method: 'POST',
      }),
  });
}

export function useCreatePlatformSepaRemittance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreatePlatformSepaRemittanceInput) =>
      adminApiFetch<PlatformSepaRemittanceDto>('/admin/platform-sepa/remittances', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: platformSepaRemittancesKey }),
  });
}

export function useConfirmPlatformSepaRemittance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; rejectedItemIds?: string[] }) =>
      adminApiFetch<PlatformSepaRemittanceDto>(
        `/admin/platform-sepa/remittances/${args.id}/confirm`,
        { method: 'POST', json: { rejectedItemIds: args.rejectedItemIds ?? [] } },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: platformSepaRemittancesKey });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
    },
  });
}

/** Lee la respuesta del banco (pain.002) sin tocar nada: qué pasará con cada adeudo. */
export function usePlatformSepaBankResponsePreview() {
  return useMutation({
    mutationFn: (args: { content: string; filename?: string }) =>
      adminApiFetch<PlatformSepaBankResponsePreviewDto>(
        '/admin/platform-sepa/remittances/bank-response/preview',
        { method: 'POST', json: args },
      ),
  });
}

/** Aplica la respuesta del banco (rechazos y devoluciones; opcionalmente confirma). */
export function useApplyPlatformSepaBankResponse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { content: string; filename?: string; confirmAccepted?: boolean }) =>
      adminApiFetch<PlatformSepaBankResponseResultDto>(
        '/admin/platform-sepa/remittances/bank-response',
        { method: 'POST', json: args },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: platformSepaRemittancesKey });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

/** Pide al tenant que domicilie la cuota en otra cuenta (correo al tenant). */
export function useRequestPlatformSepaNewAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { tenantId: string; message?: string }) =>
      adminApiFetch<{ recipients: number; requestedAt: string }>(
        `/admin/platform-sepa/tenants/${args.tenantId}/request-new-account`,
        { method: 'POST', json: args.message ? { message: args.message } : {} },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'platform-sepa'] }),
  });
}

/** Cancela una remesa sin confirmar: sus adeudos vuelven a poder domiciliarse. */
export function useCancelPlatformSepaRemittance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<PlatformSepaRemittanceDto>(`/admin/platform-sepa/remittances/${id}/cancel`, {
        method: 'POST',
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: platformSepaRemittancesKey }),
  });
}

/** Reenvía los preavisos que no salieron de una remesa sin confirmar. */
export function useRetryPlatformSepaPrenotices() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<{ sent: number; failed: number; noEmail: number }>(
        `/admin/platform-sepa/remittances/${id}/prenotices/retry`,
        { method: 'POST' },
      ),
    onSuccess: (_data, id) => {
      void qc.invalidateQueries({ queryKey: [...platformSepaRemittancesKey, id] });
    },
  });
}

/** Quita un adeudo de una remesa sin confirmar (se genera otro fichero). */
export function useRemovePlatformSepaRemittanceItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { itemId: string; remittanceId: string; reason: string }) =>
      adminApiFetch<PlatformSepaRemittanceDto>(
        `/admin/platform-sepa/remittance-items/${args.itemId}/remove`,
        { method: 'POST', json: { reason: args.reason } },
      ),
    onSuccess: (_data, variables) => {
      void qc.invalidateQueries({ queryKey: platformSepaRemittancesKey });
      void qc.invalidateQueries({
        queryKey: [...platformSepaRemittancesKey, variables.remittanceId],
      });
    },
  });
}

/** El banco devolvió un adeudo ya cobrado (R-transaction). */
export function useBouncePlatformSepaRemittanceItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      itemId: string;
      remittanceId: string;
      reason?: string;
      returnCode?: string;
    }) =>
      adminApiFetch<{ bounced: true }>(
        `/admin/platform-sepa/remittance-items/${args.itemId}/bounce`,
        {
          method: 'POST',
          json: {
            ...(args.reason ? { reason: args.reason } : {}),
            ...(args.returnCode ? { returnCode: args.returnCode } : {}),
          },
        },
      ),
    onSuccess: (_data, variables) => {
      void qc.invalidateQueries({ queryKey: platformSepaRemittancesKey });
      void qc.invalidateQueries({
        queryKey: [...platformSepaRemittancesKey, variables.remittanceId],
      });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', 'at-risk'] });
    },
  });
}

export async function downloadPlatformSepaRemittanceXml(id: string): Promise<void> {
  const { filename, xml } = await adminApiFetch<{ filename: string; xml: string }>(
    `/admin/platform-sepa/remittances/${id}/xml`,
  );
  const blob = new Blob([xml], { type: 'application/xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Planes activos para los selectores del admin (cambio de plan, simulador,
 * alta): incluye los ocultos, que solo asigna el super admin.
 */
/**
 * Planes activos. Con `assignable`, sin el plan gratuito (ya no se asigna ni se
 * propone; sigue en los filtros porque aún hay cuentas que lo tienen).
 */
export function useAdminSubscriptionPlans(opts: { assignable?: boolean } = {}) {
  return useQuery({
    queryKey: ['admin', 'subscription-plans', 'active'],
    queryFn: async () =>
      (await adminApiFetch<SubscriptionPlanDto[]>('/subscription-plans/admin')).filter(
        (p) => p.isActive,
      ),
    select: opts.assignable ? (rows) => rows.filter((p) => p.slug !== 'free') : undefined,
  });
}

export function useChangePlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: ChangePlanInput }) =>
      adminApiFetch<AdminTenantDto>(`/admin/tenants/${args.id}/change-plan`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: (_data, variables) => {
      const id = variables.id;
      // Cambiar de plan cambia features, límites y precio: invalidar todo lo
      // que la ficha del tenant muestra (antes solo la lista → quedaba stale).
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', id] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant', id, 'features'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant-limits', id] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant-billing-summary', id] });
      invalidateTenant(qc, id);
      void qc.invalidateQueries({ queryKey: ['admin', 'change-plan-preview', id] });
    },
  });
}

/** Impacto (sin aplicar) de cambiar de plan: delta de precio, add-ons redundantes, over-límites. */
export function useChangePlanPreview(tenantId: string, planSlug: string, enabled: boolean) {
  return useQuery({
    queryKey: ['admin', 'change-plan-preview', tenantId, planSlug],
    queryFn: () =>
      adminApiFetch<AdminChangePlanPreviewDto>(
        `/admin/tenants/${tenantId}/change-plan-preview?planSlug=${encodeURIComponent(planSlug)}`,
      ),
    enabled: enabled && Boolean(planSlug),
  });
}

export function useImpersonateTenant() {
  return useMutation({
    mutationFn: (args: { id: string; input: ImpersonateInput }) =>
      adminApiFetch<ImpersonationTokenDto>(`/admin/tenants/${args.id}/impersonate`, {
        method: 'POST',
        json: args.input,
      }),
  });
}

export function useAnonymizeTenant() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: AdminTenantActionInput & { exported: true } }) =>
      adminApiFetch<AnonymizeTenantResultDto>(`/admin/tenants/${args.id}/anonymize`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
    },
  });
}

// ============================================================================
// Metrics
// ============================================================================

export const adminMetricsKey = ['admin', 'metrics'] as const;

export function useAdminMetrics(months = 12) {
  return useQuery({
    queryKey: [...adminMetricsKey, 'overview', months] as const,
    queryFn: () => adminApiFetch<AdminMetricsDto>(`/admin/metrics?months=${months}`),
    ...LIVE_METRICS,
  });
}

export function useAdminMrrMovements(months = 12) {
  return useQuery({
    queryKey: ['admin', 'metrics', 'mrr-movements', months] as const,
    queryFn: () =>
      adminApiFetch<AdminMetricsMrrMovementsDto>(`/admin/metrics/mrr-movements?months=${months}`),
    ...LIVE_METRICS,
  });
}

export function useAdminRetention(months = 12) {
  return useQuery({
    queryKey: ['admin', 'metrics', 'retention', months] as const,
    queryFn: () => adminApiFetch<AdminRetentionDto>(`/admin/metrics/retention?months=${months}`),
    ...LIVE_METRICS,
  });
}

export function useAdminLtv(months = 12) {
  return useQuery({
    queryKey: ['admin', 'metrics', 'ltv', months] as const,
    queryFn: () => adminApiFetch<AdminLtvDto>(`/admin/metrics/ltv?months=${months}`),
    ...LIVE_METRICS,
  });
}

export function useAdminChurnByReason(months = 12) {
  return useQuery({
    queryKey: ['admin', 'metrics', 'churn-by-reason', months] as const,
    queryFn: () =>
      adminApiFetch<AdminChurnByReasonDto>(`/admin/metrics/churn-by-reason?months=${months}`),
    ...LIVE_METRICS,
  });
}

export function useAdminPaymentRetries(months = 12) {
  return useQuery({
    queryKey: ['admin', 'metrics', 'payment-retries', months] as const,
    queryFn: () =>
      adminApiFetch<AdminPaymentRetryAnalysisDto>(
        `/admin/metrics/payment-retries?months=${months}`,
      ),
    ...LIVE_METRICS,
  });
}

export function useAdminMrrForecast(months = 6) {
  return useQuery({
    queryKey: ['admin', 'metrics', 'mrr-forecast', months] as const,
    queryFn: () =>
      adminApiFetch<AdminMrrForecastDto>(`/admin/metrics/mrr-forecast?months=${months}`),
    ...LIVE_METRICS,
  });
}

// ============================================================================
// Support tickets (admin view)
// ============================================================================

export interface AdminSupportFilters {
  status?: SupportTicketStatusValue | undefined;
  priority?: SupportTicketPriorityValue | undefined;
  assignedAdminId?: string | undefined;
  tenantId?: string | undefined;
  search?: string | undefined;
  view?: AdminTicketView | undefined;
}

export const adminSupportTicketsKey = (filters?: AdminSupportFilters) =>
  ['admin', 'support', 'tickets', filters ?? {}] as const;

/** Tickets del panel admin, paginados por cursor («Cargar más»). */
export function useAdminSupportTickets(filters?: AdminSupportFilters) {
  return useInfiniteQuery({
    queryKey: adminSupportTicketsKey(filters),
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => {
      const qs = new URLSearchParams();
      if (filters?.status) qs.set('status', filters.status);
      if (filters?.priority) qs.set('priority', filters.priority);
      if (filters?.assignedAdminId) qs.set('assignedAdminId', filters.assignedAdminId);
      if (filters?.tenantId) qs.set('tenantId', filters.tenantId);
      if (filters?.search) qs.set('search', filters.search);
      if (filters?.view) qs.set('view', filters.view);
      if (pageParam) qs.set('cursor', pageParam);
      return adminApiFetch<AdminSupportTicketsPageDto>(
        `/admin/support/tickets${qs.toString() ? `?${qs}` : ''}`,
      );
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
}

export function useAdminSupportTicket(id: string | undefined) {
  return useQuery({
    queryKey: ['admin', 'support', 'tickets', id] as const,
    queryFn: () => adminApiFetch<SupportTicketDto>(`/admin/support/tickets/${id}`),
    enabled: Boolean(id),
    refetchInterval: liveRefetchInterval(),
    refetchIntervalInBackground: false,
  });
}

/** URL firmada para adjuntar una imagen o PDF a la respuesta de un ticket. */
export function presignAdminTicketAttachment(ticketId: string, mimeType: string) {
  return adminApiFetch<MessageAttachmentUploadDto>(
    `/admin/support/tickets/${ticketId}/attachments/upload-url`,
    { method: 'POST', json: { mimeType } },
  );
}

export function useAddAdminTicketMessage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: AddTicketMessageInput }) =>
      adminApiFetch<SupportTicketDto>(`/admin/support/tickets/${args.id}/messages`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['admin', 'support', 'tickets', vars.id] });
      qc.invalidateQueries({ queryKey: ['admin', 'support', 'tickets'] });
      qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

export function useTransitionTicket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: TransitionTicketInput }) =>
      adminApiFetch<SupportTicketDto>(`/admin/support/tickets/${args.id}/transition`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['admin', 'support', 'tickets', vars.id] });
      qc.invalidateQueries({ queryKey: ['admin', 'support', 'tickets'] });
      qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

// ============================================================================
// Security events (Fase 11A.1)
// ============================================================================

export interface AdminSecurityEventsFilters {
  eventType?: SecurityEventTypeValue | undefined;
  emailAttempted?: string | undefined;
  ipAddress?: string | undefined;
  fromDate?: string | undefined;
  toDate?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export const adminSecurityEventsKey = (filters?: AdminSecurityEventsFilters) =>
  ['admin', 'security-events', filters ?? {}] as const;

export function useAdminSecurityEvents(filters?: AdminSecurityEventsFilters) {
  const qs = new URLSearchParams();
  if (filters?.eventType) qs.set('eventType', filters.eventType);
  if (filters?.emailAttempted) qs.set('emailAttempted', filters.emailAttempted);
  if (filters?.ipAddress) qs.set('ipAddress', filters.ipAddress);
  if (filters?.fromDate) qs.set('fromDate', filters.fromDate);
  if (filters?.toDate) qs.set('toDate', filters.toDate);
  if (filters?.cursor) qs.set('cursor', filters.cursor);
  if (filters?.limit) qs.set('limit', String(filters.limit));
  return useQuery({
    queryKey: adminSecurityEventsKey(filters),
    queryFn: () =>
      adminApiFetch<SecurityEventsListResponseDto>(
        `/admin/security-events${qs.toString() ? `?${qs}` : ''}`,
      ),
    staleTime: 15_000,
  });
}

// ============================================================================
// Security dashboard stats
// ============================================================================

export interface SecurityEventStatsResponse {
  windowHours: number;
  bucket: 'hour' | 'day';
  bruteForceThreshold: number;
  bruteForceWindowMinutes: number;
  total: number;
  uniqueIps: number;
  adminLogins: Array<{ bucket: string; success: number; failed: number }>;
  byEventType: Array<{ eventType: string; count: number }>;
  topEmails: Array<{
    email: string;
    count: number;
    exceedsThreshold: boolean;
    tenantId: string | null;
    tenantName: string | null;
  }>;
  topIps: Array<{ ip: string; count: number; exceedsThreshold: boolean }>;
  timeseries: Array<{ bucket: string; count: number }>;
  activeAlerts: Array<{
    kind: 'email' | 'ip' | 'reuse' | 'recovered';
    identifier: string;
    count: number;
    blocked: boolean;
  }>;
}

export const adminSecurityStatsKey = (window: '24h' | '7d' | '30d') =>
  ['admin', 'security-events', 'stats', window] as const;

export function useAdminSecurityStats(window: '24h' | '7d' | '30d' = '24h') {
  return useQuery({
    queryKey: adminSecurityStatsKey(window),
    queryFn: () =>
      adminApiFetch<SecurityEventStatsResponse>(`/admin/security-events/stats?window=${window}`),
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

// ============================================================================
// Super admin audit logs (Fase 12A.3)
// ============================================================================

export interface AdminAuditLogsFilters {
  superAdminId?: string | undefined;
  action?: string | undefined;
  targetTenantId?: string | undefined;
  fromDate?: string | undefined;
  toDate?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export const adminAuditLogsKey = (filters?: AdminAuditLogsFilters) =>
  ['admin', 'audit-logs', filters ?? {}] as const;

export function useAdminAuditLogs(filters?: AdminAuditLogsFilters) {
  const qs = new URLSearchParams();
  if (filters?.superAdminId) qs.set('superAdminId', filters.superAdminId);
  if (filters?.action) qs.set('action', filters.action);
  if (filters?.targetTenantId) qs.set('targetTenantId', filters.targetTenantId);
  if (filters?.fromDate) qs.set('fromDate', filters.fromDate);
  if (filters?.toDate) qs.set('toDate', filters.toDate);
  if (filters?.cursor) qs.set('cursor', filters.cursor);
  if (filters?.limit) qs.set('limit', String(filters.limit));
  return useQuery({
    queryKey: adminAuditLogsKey(filters),
    queryFn: () =>
      adminApiFetch<SuperAdminAuditLogsListResponseDto>(
        `/admin/audit-logs${qs.toString() ? `?${qs}` : ''}`,
      ),
    staleTime: 15_000,
  });
}

/** Tenants para el filtro del registro: también los dados de baja y anonimizados. */
export function useAdminAuditTenants(args: { search: string; id?: string | null }) {
  const qs = new URLSearchParams();
  if (args.id) qs.set('id', args.id);
  else qs.set('search', args.search.trim());
  return useQuery({
    queryKey: ['admin', 'audit-logs-tenants', qs.toString()] as const,
    queryFn: () =>
      adminApiFetch<SuperAdminAuditTenantOptionDto[]>(`/admin/audit-logs/tenants?${qs}`),
    enabled: !!args.id || args.search.trim().length >= 2,
    staleTime: 30_000,
  });
}

export function useUpdateAdminTicket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: UpdateAdminTicketInput }) =>
      adminApiFetch<SupportTicketDto>(`/admin/support/tickets/${args.id}`, {
        method: 'PATCH',
        json: args.input,
      }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['admin', 'support', 'tickets', vars.id] });
      qc.invalidateQueries({ queryKey: ['admin', 'support', 'tickets'] });
      qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

export function useAdminTicketViewCounts() {
  return useQuery({
    // Cuelga de `support` para refrescarse con los avisos en vivo.
    queryKey: ['admin', 'support', 'view-counts'],
    queryFn: () => adminApiFetch<AdminTicketViewCounts>('/admin/support/tickets/view-counts'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

export function useAdminTicketContext(id: string) {
  return useQuery({
    queryKey: ['admin', 'support', 'context', id],
    queryFn: () => adminApiFetch<AdminTicketContextDto>(`/admin/support/tickets/${id}/context`),
  });
}

/** Avisa de que se está respondiendo y devuelve quién más lo hace. */
export function sendTicketPresence(id: string, typing: boolean) {
  return adminApiFetch<{ others: string[] }>(`/admin/support/tickets/${id}/presence`, {
    method: 'POST',
    json: { typing },
  });
}

export function useSuggestTicketReply(id: string) {
  return useMutation({
    mutationFn: () =>
      adminApiFetch<{ text: string }>(`/admin/support/tickets/${id}/suggest-reply`, {
        method: 'POST',
      }),
  });
}

export function useSupportIncidents() {
  return useQuery({
    queryKey: ['admin', 'support', 'incidents'],
    queryFn: () => adminApiFetch<AdminSupportIncidentDto[]>('/admin/support/tickets/incidents'),
  });
}

/** Posponer, unir, enlazar con incidencia y responder a una incidencia. */
export function useTicketTool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { path: string; method: 'POST' | 'PUT'; json: unknown }) =>
      adminApiFetch<{ sent: number; failed: number } | undefined>(
        `/admin/support/tickets/${args.path}`,
        { method: args.method, json: args.json },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'support'] });
      qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

export function markCannedResponseUsed(id: string) {
  return adminApiFetch<void>(`/admin/support/canned-responses/${id}/used`, { method: 'POST' });
}

export function useAssignTicket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: AssignTicketInput }) =>
      adminApiFetch<SupportTicketDto>(`/admin/support/tickets/${args.id}/assign`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['admin', 'support', 'tickets', vars.id] });
      qc.invalidateQueries({ queryKey: ['admin', 'support', 'tickets'] });
      qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

// ============================================================================
// Webhooks cleanup dashboard
// ============================================================================

export interface WebhookCleanupStatsResponse {
  total: number;
  eligibleForCleanup: number;
  olderThanDays: number;
  cutoff: string;
  oldestAt: string | null;
  newestAt: string | null;
  byStatus: Array<{ status: string; count: number }>;
  /** Plazo de la limpieza nocturna. */
  retentionDays: number;
  minDays: number;
  maxDays: number;
  lastAutomaticRun: {
    at: string;
    retentionDays: number;
    deleted: number;
    durationMs: number;
    error: string | null;
  } | null;
}

export const adminWebhooksCleanupStatsKey = (olderThanDays?: number) =>
  ['admin', 'webhooks-cleanup', 'stats', olderThanDays ?? 'default'] as const;

export function useAdminWebhooksCleanupStats(olderThanDays?: number) {
  const qs = olderThanDays ? `?olderThanDays=${olderThanDays}` : '';
  return useQuery({
    queryKey: adminWebhooksCleanupStatsKey(olderThanDays),
    queryFn: () => adminApiFetch<WebhookCleanupStatsResponse>(`/admin/webhooks-cleanup/stats${qs}`),
    staleTime: 30_000,
    // Al cambiar el plazo se mantienen las cifras mientras llegan las nuevas.
    placeholderData: keepPreviousData,
  });
}

export function useAdminWebhooksCleanupRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { olderThanDays?: number }) =>
      adminApiFetch<{ deleted: number; olderThanDays: number; remaining: boolean }>(
        '/admin/webhooks-cleanup/run',
        { method: 'POST', json: args },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'webhooks-cleanup'] });
    },
  });
}

// ============================================================================
// Colas BullMQ
// ============================================================================

export function useAdminQueues() {
  return useQuery({
    queryKey: ['admin', 'queues'],
    queryFn: () => adminApiFetch<AdminQueueStatusDto[]>('/admin/queues'),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
}

/** Envía un email directo a un tenant. */
export function useEmailTenant(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AdminEmailTenantInput) =>
      adminApiFetch<AdminEmailTenantResultDto>(`/admin/tenants/${id}/email`, {
        method: 'POST',
        json: input,
      }),
    // Conversaciones, tickets, correos enviados, historial y resumen.
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', id] });
      void qc.invalidateQueries({ queryKey: ['admin', 'support', 'tickets'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'email-log'] });
    },
  });
}

/** Envía un anuncio masivo a los tenants. */
export function useAdminBroadcast() {
  return useMutation({
    mutationFn: (input: AdminBroadcastInput) =>
      adminApiFetch<AdminBroadcastResultDto>('/admin/announcements', {
        method: 'POST',
        json: input,
      }),
  });
}

/** Tenants en riesgo (retención): trials por expirar, past_due, inactivos. */
export function useAdminAtRisk() {
  return useQuery({
    queryKey: ['admin', 'at-risk'],
    queryFn: () => adminApiFetch<AdminAtRiskDto>('/admin/tenants/at-risk'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

/**
 * Playbook de retención (1 clic): crea seguimiento + email de retención al
 * owner + registra la interacción. Invalida at-risk y los seguimientos.
 */
export function useRetentionPlaybook() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tenantId: string) =>
      adminApiFetch<RetentionPlaybookResultDto>(`/admin/tenants/${tenantId}/retention-playbook`, {
        method: 'POST',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'at-risk'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'followups'] });
    },
  });
}

export function useAdminCustomDomains() {
  return useQuery({
    queryKey: ['admin', 'custom-domains'],
    queryFn: () => adminApiFetch<AdminCustomDomainDto[]>('/admin/tenants/custom-domains'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

export function useCustomDomainAction(action: 'verify' | 'revoke') {
  const qc = useQueryClient();
  return useMutation({
    /** `force` (solo al activar): salta las comprobaciones de DNS, https y plan. */
    mutationFn: (arg: string | { tenantId: string; force?: boolean }) => {
      const { tenantId, force } = typeof arg === 'string' ? { tenantId: arg, force: false } : arg;
      return adminApiFetch<AdminCustomDomainDto>(
        `/admin/tenants/${tenantId}/custom-domain/${action}`,
        { method: 'POST', json: action === 'verify' && force ? { force: true } : {} },
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'custom-domains'] });
    },
  });
}

// --- Subdominios de la plataforma (SEO web D4) ---
export function useAdminSubdomains() {
  return useQuery({
    queryKey: ['admin', 'subdomains'],
    queryFn: () => adminApiFetch<AdminTenantSubdomainDto[]>('/admin/subdomains'),
  });
}

/** Marca el subdominio como creado en el proxy (o lo devuelve a pendiente). Solo superadmin. */
export function useSetSubdomainReady() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ tenantId, ready }: { tenantId: string; ready: boolean }) =>
      adminApiFetch<{ ok: true }>(`/admin/subdomains/${tenantId}`, {
        method: 'PUT',
        json: { ready },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'subdomains'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

/** Pide el subdominio y dice si responde (solo lectura). */
export function useCheckSubdomain() {
  return useMutation({
    mutationFn: (tenantId: string) =>
      adminApiFetch<AdminSubdomainCheckDto>(`/admin/subdomains/${tenantId}/check`),
  });
}

/** Ajuste global «Subdominios comodín activos» y la última prueba. */
export function useSubdomainSettings() {
  return useQuery({
    queryKey: ['admin', 'subdomains', 'settings'],
    queryFn: () => adminApiFetch<AdminSubdomainSettingsDto>('/admin/subdomains/settings'),
  });
}

/** Activa o apaga los subdominios comodín. Solo superadmin. */
export function useSetSubdomainWildcard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (wildcardEnabled: boolean) =>
      adminApiFetch<AdminSubdomainSettingsDto>('/admin/subdomains/settings', {
        method: 'PUT',
        json: { wildcardEnabled },
      }),
    onSuccess: (data) => {
      qc.setQueryData(['admin', 'subdomains', 'settings'], data);
      void qc.invalidateQueries({ queryKey: ['admin', 'subdomains'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

/** Prueba el comodín con un subdominio inventado. Solo superadmin. */
export function useCheckSubdomainWildcard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<WildcardCheckResultDto>('/admin/subdomains/wildcard-check', {
        method: 'POST',
        json: {},
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'subdomains', 'settings'] });
    },
  });
}

// --- Add-ons facturables del SaaS ---
export function useAdminAddons() {
  return useQuery({
    queryKey: ['admin', 'addons'],
    queryFn: () => adminApiFetch<SaasAddonDto[]>('/admin/addons'),
  });
}

export function useUpsertAddon(id?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpsertSaasAddonInput) =>
      adminApiFetch<SaasAddonDto>(id ? `/admin/addons/${id}` : '/admin/addons', {
        method: id ? 'PATCH' : 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'addons'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'addon-analytics'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'price-history'] });
    },
  });
}

/** Antes de asignar la domiciliación SEPA: clientes domiciliados y tramo en que caería. */
export function useTenantSepaContractPreview(tenantId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['admin', 'tenant-sepa-preview', tenantId],
    queryFn: () =>
      adminApiFetch<SepaContractPreviewDto>(`/admin/tenants/${tenantId}/sepa-contract-preview`),
    enabled: Boolean(tenantId) && enabled,
  });
}

export function useTenantBillingSummary(tenantId: string) {
  return useQuery({
    queryKey: ['admin', 'tenant-billing-summary', tenantId],
    queryFn: () =>
      adminApiFetch<TenantBillingSummaryDto>(`/admin/tenants/${tenantId}/billing-summary`),
    enabled: Boolean(tenantId),
  });
}

export function useTenantLimits(tenantId: string) {
  return useQuery({
    queryKey: ['admin', 'tenant-limits', tenantId],
    queryFn: () => adminApiFetch<TenantLimitsDto>(`/admin/tenants/${tenantId}/limits`),
    enabled: Boolean(tenantId),
  });
}

export function useAssignAddon(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AssignAddonInput) =>
      adminApiFetch<TenantBillingSummaryDto>(`/admin/tenants/${tenantId}/addons`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant-billing-summary', tenantId] });
      // 🐛 era ['admin','tenant',id] (singular) → la ficha del tenant es
      // ['admin','tenants',id] (plural), así que la cabecera nunca refrescaba.
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant-limits', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant', tenantId, 'features'] });
    },
  });
}

export function useRemoveAddon(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    /** `forgiveDebt`: quitarlo condonando lo que debe (si no, queda «cancelado con deuda»). */
    mutationFn: (
      args: string | { assignmentId: string; forgiveDebt?: boolean; atPeriodEnd?: boolean },
    ) => {
      const { assignmentId, forgiveDebt, atPeriodEnd } =
        typeof args === 'string'
          ? { assignmentId: args, forgiveDebt: false, atPeriodEnd: false }
          : args;
      // `atPeriodEnd`: al final del mes pagado (como cuando lo cancela el tenant).
      const query = forgiveDebt ? '?forgiveDebt=true' : atPeriodEnd ? '?atPeriodEnd=true' : '';
      return adminApiFetch<TenantBillingSummaryDto>(
        `/admin/tenants/${tenantId}/addons/${assignmentId}${query}`,
        { method: 'DELETE' },
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant-billing-summary', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant-limits', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant', tenantId, 'features'] });
    },
  });
}

/** Deja sin efecto la baja programada de un extra del tenant. */
export function useKeepTenantAddon(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (assignmentId: string) =>
      adminApiFetch<TenantBillingSummaryDto>(
        `/admin/tenants/${tenantId}/addons/${assignmentId}/keep`,
        { method: 'POST' },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant-billing-summary', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId] });
    },
  });
}

/** Cambia el modo de cobro de un add-on del tenant (manual ↔ stripe). */
export function useSetAddonBillingMode(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { assignmentId: string; mode: 'manual' | 'stripe' }) =>
      adminApiFetch<TenantBillingSummaryDto>(
        `/admin/tenants/${tenantId}/addons/${args.assignmentId}/billing-mode`,
        { method: 'POST', json: { mode: args.mode } },
      ),
    onSuccess: () => {
      invalidateTenant(qc, tenantId);
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

/** Suspender / reactivar un add-on por impago (action: 'suspend' | 'reactivate'). */
export function useAddonSuspension(tenantId: string, action: 'suspend' | 'reactivate') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (assignmentId: string) =>
      adminApiFetch<TenantBillingSummaryDto>(
        `/admin/tenants/${tenantId}/addons/${assignmentId}/${action}`,
        { method: 'POST' },
      ),
    onSuccess: () => {
      // Funciones, resumen y estado de cuenta cambian con el extra.
      invalidateTenant(qc, tenantId);
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

/** Nº de tickets de soporte esperando respuesta del admin — para el badge del menú. */
export function useAdminOpenTicketsCount() {
  return useQuery({
    queryKey: ['admin', 'support', 'open-count'],
    queryFn: () => adminApiFetch<{ count: number }>('/admin/support/tickets/open-count'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

/** Salud de un grupo de tenants (`paying` por defecto; las pruebas, con su activación). */
export function useAdminTenantsHealth(segment: AdminHealthSegment = 'paying') {
  return useQuery({
    queryKey: ['admin', 'tenants', 'health', segment] as const,
    queryFn: () => adminApiFetch<AdminTenantsHealthDto>(`/admin/tenants/health?segment=${segment}`),
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  });
}

export function useAdminAdoption() {
  return useQuery({
    queryKey: ['admin', 'tenants', 'adoption'] as const,
    queryFn: () => adminApiFetch<AdminAdoptionDto>('/admin/tenants/adoption'),
    staleTime: 60_000,
  });
}

export function useAdminTenantHealth(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'health'] as const,
    queryFn: () => adminApiFetch<AdminTenantHealthDto>(`/admin/tenants/${id}/health`),
    enabled: Boolean(id) && enabled,
  });
}

/** Salud de las dependencias de infraestructura (status page). */
export function useAdminSystemHealth() {
  return useQuery({
    queryKey: ['admin', 'system-health'],
    queryFn: () => adminApiFetch<AdminSystemHealthDto>('/admin/system-health'),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
}

/** Qué relanzaría «Reintentar» en una cola, para confirmarlo antes. */
export function fetchRetryPreview(queueName: string) {
  return adminApiFetch<AdminRetryPreviewDto>(`/admin/queues/${queueName}/retry-preview`);
}

/** Reintenta los fallidos recientes de una cola. */
export function useQueueRetryFailed() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (queueName: string) =>
      adminApiFetch<AdminRetryResultDto>(`/admin/queues/${queueName}/retry-failed`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'queues'] }),
  });
}

/** Elimina los jobs fallidos de una cola. */
export function useQueueCleanFailed() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (queueName: string) =>
      adminApiFetch<{ cleaned: number }>(`/admin/queues/${queueName}/clean-failed`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'queues'] }),
  });
}

/** Reintenta o elimina un job fallido concreto. */
export function useQueueJobAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { queue: string; id: string; action: 'retry' | 'remove' }) => {
      const url = `/admin/queues/${args.queue}/jobs/${encodeURIComponent(args.id)}`;
      return args.action === 'retry'
        ? adminApiFetch<{ expired?: boolean }>(`${url}/retry`, { method: 'POST' })
        : adminApiFetch<{ expired?: boolean }>(url, { method: 'DELETE' });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'queues'] }),
  });
}

/** Los datos de un job sin tapar (queda anotado en el registro). */
export function useQueueJobData() {
  return useMutation({
    mutationFn: (args: { queue: string; id: string }) =>
      adminApiFetch<{ data: string }>(
        `/admin/queues/${args.queue}/jobs/${encodeURIComponent(args.id)}/data`,
      ),
  });
}

export function useAdminTenantSaasPayments(id: string | undefined) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'saas-payments'] as const,
    queryFn: () =>
      adminApiFetch<TenantSubscriptionPaymentDto[]>(`/admin/tenants/${id}/saas-payments`),
    enabled: Boolean(id),
  });
}

export function useSyncTenantSaasPayments() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<{ synced: number }>(`/admin/tenants/${id}/saas-payments/sync`, {
        method: 'POST',
      }),
    onSuccess: (_data, id) =>
      qc.invalidateQueries({ queryKey: ['admin', 'tenants', id, 'saas-payments'] }),
  });
}

/**
 * Datos auxiliares para el diálogo de pago manual: precio mensual y divisa del
 * plan del tenant (para sugerir la duración) + fin de periodo actual.
 */
export function useAddManualPaymentDeps(tenantId: string) {
  const tenant = useAdminTenant(tenantId);
  const plans = useAdminSubscriptionPlans();
  const billing = useTenantBillingSummary(tenantId);
  const slug = tenant.data?.subscription?.planSlug ?? null;
  const plan = (plans.data ?? []).find((p) => p.slug === slug) ?? null;
  // Con precios +IVA, lo que se cobra es el precio más el IVA.
  const vatFactor =
    billing.data && !billing.data.pricesIncludeVat && billing.data.effectiveMonthly > 0
      ? billing.data.effectiveMonthlyToCharge / billing.data.effectiveMonthly
      : 1;
  return {
    planPriceMonthly: plan ? Math.round(plan.priceMonthly * vatFactor * 100) / 100 : null,
    /** Importe mensual efectivo (plan + add-ons); para sugerir la duración. */
    effectiveMonthly: billing.data?.effectiveMonthly ?? null,
    planCurrency: plan?.currency ?? 'EUR',
    periodEnd: tenant.data?.subscription?.currentPeriodEnd ?? null,
    hasStripe: Boolean(tenant.data?.subscription?.stripeSubscriptionId),
  };
}

export function useAddManualSaasPayment(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateManualSaasPaymentInput) =>
      adminApiFetch<TenantSubscriptionPaymentDto>(`/admin/tenants/${id}/saas-payments/manual`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      // Refresca los pagos y el detalle del tenant (el periodo de suscripción cambió).
      qc.invalidateQueries({ queryKey: ['admin', 'today'] });
      // Pagos, facturas de suscripción, estado de cuenta y resumen.
      invalidateTenant(qc, id);
    },
  });
}

// ============================================================================
// Tenant interactions — histórico de conversaciones con el tenant
// ============================================================================

export function useAdminTenantInteractions(id: string | undefined) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'interactions'] as const,
    queryFn: () => adminApiFetch<TenantInteractionDto[]>(`/admin/tenants/${id}/interactions`),
    enabled: Boolean(id),
  });
}

export function useCreateTenantInteraction(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateTenantInteractionInput) =>
      adminApiFetch<TenantInteractionDto>(`/admin/tenants/${id}/interactions`, {
        method: 'POST',
        json: input,
      }),
    // Conversaciones, resumen de cabecera e historial.
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'tenants', id] }),
  });
}

export function useDeleteTenantInteraction(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (interactionId: string) =>
      adminApiFetch<void>(`/admin/tenants/${id}/interactions/${interactionId}`, {
        method: 'DELETE',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'tenants', id, 'interactions'] }),
  });
}

// --- Seguimientos / recordatorios ------------------------------------------

/** Bandeja global de seguimientos pendientes. */
export function useAdminFollowupsPending(mine = false) {
  return useQuery({
    queryKey: ['admin', 'followups', 'pending', mine ? 'mine' : 'all'] as const,
    queryFn: () => adminApiFetch<TenantFollowupDto[]>(`/admin/followups${mine ? '?mine=1' : ''}`),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

export function useAdminTenantFollowups(id: string | undefined) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'followups'] as const,
    queryFn: () => adminApiFetch<TenantFollowupDto[]>(`/admin/tenants/${id}/followups`),
    enabled: Boolean(id),
  });
}

export function useCreateFollowup(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateTenantFollowupInput) =>
      adminApiFetch<TenantFollowupDto>(`/admin/tenants/${id}/followups`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      // Seguimientos, resumen de cabecera e historial.
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', id] });
      void qc.invalidateQueries({ queryKey: ['admin', 'followups', 'pending'] });
    },
  });
}

/** Marca un seguimiento como hecho / lo reabre (bandeja global). */
export function useUpdateFollowup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      followupId,
      ...input
    }: {
      followupId: string;
      status?: 'pending' | 'done';
      dueDate?: string;
      assignedToId?: string | null;
    }) =>
      adminApiFetch<TenantFollowupDto>(`/admin/followups/${followupId}`, {
        method: 'PATCH',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'followups', 'pending'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

export function useDeleteFollowup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (followupId: string) =>
      adminApiFetch<void>(`/admin/followups/${followupId}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'followups', 'pending'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
    },
  });
}

/** Features (plan + overrides) de un tenant. */
export function useAdminTenantFeatures(id: string, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'tenant', id, 'features'] as const,
    queryFn: () => adminApiFetch<AdminTenantFeaturesDto>(`/admin/tenants/${id}/features`),
    enabled,
  });
}

export function useSetTenantFeatures(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (
      overrides: { feature: TenantFeature; enabled: boolean; expiresAt?: string | null }[],
    ) =>
      adminApiFetch<AdminTenantFeaturesDto>(`/admin/tenants/${id}/features`, {
        method: 'PUT',
        json: { overrides },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant', id, 'features'] });
    },
  });
}

/** Prueba gratis de un extra durante unos días (activa su función con fecha de fin). */
export function useStartAddonTrial(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { addonId: string; days: number }) =>
      adminApiFetch<{ feature: string; expiresAt: string }>(
        `/admin/tenants/${tenantId}/addon-trials/${args.addonId}`,
        { method: 'POST', json: { days: args.days } },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

/** Checklist de puesta a punto de un tenant. */
/** Configuración del tenant (solo lectura). */
export function useAdminTenantConfig(id: string) {
  return useQuery({
    queryKey: ['admin', 'tenant', id, 'config'] as const,
    queryFn: () => adminApiFetch<AdminTenantConfigDto>(`/admin/tenants/${id}/config`),
  });
}

export function useAdminTenantOnboarding(id: string, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'tenant', id, 'onboarding'] as const,
    queryFn: () => adminApiFetch<AdminOnboardingDto>(`/admin/tenants/${id}/onboarding`),
    enabled,
  });
}

// ============================================================================
// Super admins (CRUD)
// ============================================================================

export function useAdminSuperAdmins() {
  return useQuery({
    queryKey: ['admin', 'super-admins'] as const,
    queryFn: () => adminApiFetch<SuperAdminDto[]>('/admin/super-admins'),
  });
}

export function useCreateSuperAdmin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateSuperAdminInput) =>
      adminApiFetch<SuperAdminDto & SuperAdminEmailResultDto>('/admin/super-admins', {
        method: 'POST',
        json: input,
      }),
    // También si falla: la cuenta puede haber quedado creada.
    onSettled: () => qc.invalidateQueries({ queryKey: ['admin', 'super-admins'] }),
  });
}

/** Cualquier cambio en una cuenta refresca la lista y el equipo comercial. */
function useSuperAdminMutation<TArgs, TResult>(mutationFn: (args: TArgs) => Promise<TResult>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'super-admins'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'sales-team'] });
    },
  });
}

export function useSetSuperAdminActive() {
  return useSuperAdminMutation(({ id, ...json }: { id: string } & SetSuperAdminActiveInput) =>
    adminApiFetch<SuperAdminDto & SuperAdminEmailResultDto>(`/admin/super-admins/${id}/active`, {
      method: 'PATCH',
      json,
    }),
  );
}

export function useSetSuperAdminRole() {
  return useSuperAdminMutation(
    ({ id, ...json }: { id: string; role: SuperAdminRoleValue; actorPassword?: string }) =>
      adminApiFetch<SuperAdminDto>(`/admin/super-admins/${id}/role`, { method: 'PATCH', json }),
  );
}

/** La ficha de una cuenta. */
export function useSuperAdminAccount(id: string) {
  return useQuery({
    queryKey: ['admin', 'super-admins', id, 'detail'] as const,
    queryFn: () => adminApiFetch<SuperAdminAccountDetailDto>(`/admin/super-admins/${id}`),
  });
}

export function useSetSuperAdminOwner() {
  return useSuperAdminMutation((args: { id: string; password: string }) =>
    adminApiFetch<SuperAdminDto>(`/admin/super-admins/${args.id}/owner`, {
      method: 'PUT',
      json: { password: args.password },
    }),
  );
}

export function useCancelSuperAdminEmailChange() {
  return useSuperAdminMutation((id: string) =>
    adminApiFetch<void>(`/admin/super-admins/${id}/email-change`, { method: 'DELETE' }),
  );
}

export function useConfirmSuperAdminEmail() {
  return useMutation({
    mutationFn: (token: string) =>
      adminApiFetch<void>('/admin/auth/email-change/confirm', {
        method: 'POST',
        json: { token },
        requiresAuth: false,
      }),
  });
}

export function useUpdateSuperAdmin() {
  return useSuperAdminMutation(({ id, ...json }: { id: string } & UpdateSuperAdminInput) =>
    adminApiFetch<SuperAdminDto & SuperAdminEmailResultDto>(`/admin/super-admins/${id}`, {
      method: 'PATCH',
      json,
    }),
  );
}

export function useDeleteSuperAdmin() {
  return useSuperAdminMutation((id: string) =>
    adminApiFetch<void>(`/admin/super-admins/${id}`, { method: 'DELETE' }),
  );
}

export function useResendSuperAdminInvitation() {
  return useSuperAdminMutation((id: string) =>
    adminApiFetch<SuperAdminEmailResultDto>(`/admin/super-admins/${id}/resend-invitation`, {
      method: 'POST',
    }),
  );
}

export function useResetSuperAdminTwoFactor() {
  return useSuperAdminMutation((args: { id: string; password: string }) =>
    adminApiFetch<SuperAdminDto>(`/admin/super-admins/${args.id}/reset-two-factor`, {
      method: 'POST',
      json: { password: args.password },
    }),
  );
}

/** Lo que una cuenta tiene a su nombre (antes de desactivarla). */
export function useSuperAdminHandover(id: string) {
  return useQuery({
    queryKey: ['admin', 'super-admins', id, 'handover'] as const,
    queryFn: () => adminApiFetch<SuperAdminHandoverDto>(`/admin/super-admins/${id}/handover`),
    staleTime: 0,
  });
}

export function useCloseSuperAdminSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; sessionId: string }) =>
      adminApiFetch<void>(`/admin/super-admins/${args.id}/sessions/${args.sessionId}`, {
        method: 'DELETE',
      }),
    onSettled: (_data, _err, args) =>
      qc.invalidateQueries({ queryKey: ['admin', 'super-admins', args.id] }),
  });
}

export function useAdminChangePassword() {
  return useMutation({
    mutationFn: (input: SuperAdminChangePasswordInput) =>
      adminApiFetch<void>('/admin/auth/change-password', { method: 'POST', json: input }),
  });
}

export function useAdminForgotPassword() {
  return useMutation({
    mutationFn: (input: SuperAdminForgotPasswordInput) =>
      adminApiFetch<void>('/admin/auth/password/forgot', {
        method: 'POST',
        json: input,
        requiresAuth: false,
      }),
  });
}

export function useAdminResetPassword() {
  return useMutation({
    mutationFn: (input: SuperAdminResetPasswordInput) =>
      adminApiFetch<void>('/admin/auth/password/reset', {
        method: 'POST',
        json: input,
        requiresAuth: false,
      }),
  });
}

export function useAdminOwnSessions() {
  return useQuery({
    queryKey: ['admin', 'own-sessions'],
    queryFn: () => adminApiFetch<SuperAdminOpenSessionDto[]>('/admin/auth/sessions'),
  });
}

export function useCloseAdminSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/admin/auth/sessions/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'own-sessions'] }),
  });
}

/** Cierra todas las sesiones propias menos la de este navegador. */
export function useRevokeOtherAdminSessions() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<{ revoked: number }>('/admin/auth/sessions/revoke-others', { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'own-sessions'] }),
  });
}

export function useSuperAdminSessions(id: string | null) {
  return useQuery({
    queryKey: ['admin', 'super-admins', id, 'sessions'],
    queryFn: () => adminApiFetch<SuperAdminOpenSessionDto[]>(`/admin/super-admins/${id}/sessions`),
    enabled: Boolean(id),
  });
}

export function useRevokeSuperAdminSessions() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<{ revoked: number }>(`/admin/super-admins/${id}/revoke-sessions`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'super-admins'] }),
  });
}

export function useSecurityBlocks() {
  return useQuery({
    queryKey: ['admin', 'security-blocks'],
    queryFn: () => adminApiFetch<SecurityBlockDto[]>('/admin/security-blocks'),
  });
}

export function useCreateSecurityBlock() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateSecurityBlockInput) =>
      adminApiFetch<void>('/admin/security-blocks', { method: 'POST', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'security-blocks'] }),
  });
}

export function useRemoveSecurityBlock() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/admin/security-blocks/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'security-blocks'] }),
  });
}

export function useAdminFailedJobs(queue: string, page: number) {
  return useQuery({
    queryKey: ['admin', 'queues', queue, 'failed', page],
    queryFn: () =>
      adminApiFetch<AdminFailedJobsPageDto>(`/admin/queues/${queue}/failed?page=${page}`),
  });
}

export function useQueuePause() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { queue: string; paused: boolean }) =>
      adminApiFetch(`/admin/queues/${args.queue}/${args.paused ? 'pause' : 'resume'}`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'queues'] }),
  });
}

export function useAdminSecuritySettings() {
  return useQuery({
    queryKey: ['admin', 'security-settings'],
    queryFn: () => adminApiFetch<PlatformSecuritySettingsDto>('/admin/security-settings'),
  });
}

export function useUpdateAdminSecuritySettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformSecuritySettingsInput) =>
      adminApiFetch<PlatformSecuritySettingsDto>('/admin/security-settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'security-settings'] });
      void qc.invalidateQueries({ queryKey: admin2faStatusKey });
    },
  });
}

// ============================================================================
// Alertas proactivas de plataforma
// ============================================================================

export function useAdminPlatformAlerts() {
  return useQuery({
    queryKey: ['admin', 'platform-alerts'] as const,
    queryFn: () => adminApiFetch<PlatformAlertSettingsDto>('/admin/platform-alerts'),
  });
}

export function useUpdatePlatformAlerts() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformAlertSettingsInput) =>
      adminApiFetch<PlatformAlertSettingsDto>('/admin/platform-alerts', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'platform-alerts'] }),
  });
}

export function useAdminEmailSettings() {
  return useQuery({
    queryKey: ['admin', 'email-settings'] as const,
    queryFn: () => adminApiFetch<PlatformEmailSettingsDto>('/admin/email-settings'),
  });
}

export function useUpdateEmailSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformEmailSettingsInput) =>
      adminApiFetch<PlatformEmailSettingsDto>('/admin/email-settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'email-settings'], data),
  });
}

/** Remitentes de los correos de la plataforma (común y por tipo). */
export function usePlatformSenders() {
  return useQuery({
    queryKey: ['admin', 'email-settings', 'senders'] as const,
    queryFn: () => adminApiFetch<PlatformSendersDto>('/admin/email-settings/senders'),
  });
}

export function useUpdatePlatformSenders() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformSendersInput) =>
      adminApiFetch<PlatformSendersDto>('/admin/email-settings/senders', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => {
      qc.setQueryData(['admin', 'email-settings', 'senders'], data);
      void qc.invalidateQueries({ queryKey: ['admin', 'email-settings'] });
    },
  });
}

/** ¿Están autenticados los dominios de los remitentes de la plataforma en Brevo/Resend? */
export function usePlatformDomainStatus() {
  return useQuery({
    queryKey: ['admin', 'email-settings', 'platform-domain'] as const,
    queryFn: () =>
      adminApiFetch<PlatformDomainStatusDto[]>('/admin/email-settings/platform-domain'),
    retry: false,
  });
}

/** Vuelve a preguntar a Brevo y Resend (el estado se guarda 5 minutos). */
export function useRefreshEmailDomains() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const [domains, unused] = await Promise.all([
        adminApiFetch<PlatformDomainStatusDto[]>('/admin/email-settings/platform-domain?refresh=1'),
        adminApiFetch<UnusedBrevoDomainDto[]>(
          '/admin/email-settings/brevo-domains/unused?refresh=1',
        ).catch(() => null),
      ]);
      qc.setQueryData(['admin', 'email-settings', 'platform-domain'], domains);
      if (unused) qc.setQueryData(['admin', 'email-settings', 'brevo-unused'], unused);
    },
  });
}

export function useUnusedBrevoDomains() {
  return useQuery({
    queryKey: ['admin', 'email-settings', 'brevo-unused'] as const,
    queryFn: () =>
      adminApiFetch<UnusedBrevoDomainDto[]>('/admin/email-settings/brevo-domains/unused'),
    retry: false,
  });
}

export function useDeleteBrevoDomain() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (domain: string) =>
      adminApiFetch<void>(`/admin/email-settings/brevo-domains/${encodeURIComponent(domain)}`, {
        method: 'DELETE',
      }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ['admin', 'email-settings', 'brevo-unused'] }),
  });
}

/** Lista de supresión de correo (rebotes permanentes y quejas de spam). */
/** Lista de supresión, de 50 en 50 («Cargar más»). */
export function useEmailSuppressions(search: string) {
  return useInfiniteQuery({
    queryKey: ['admin', 'email-settings', 'suppressions', search] as const,
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => {
      const qs = new URLSearchParams();
      if (search) qs.set('search', search);
      if (pageParam) qs.set('cursor', pageParam);
      return adminApiFetch<{ items: EmailSuppressionDto[]; nextCursor: string | null }>(
        `/admin/email-settings/suppressions${qs.size ? `?${qs}` : ''}`,
      );
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function useRemoveEmailSuppression() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<UnblockEmailAddressResultDto>(`/admin/email-settings/suppressions/${id}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'email-settings', 'suppressions'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'email-log'] });
    },
  });
}

export function useSendTestEmail() {
  return useMutation({
    mutationFn: (input: SendTestEmailInput) =>
      adminApiFetch<TestEmailResultDto>('/admin/email-settings/test', {
        method: 'POST',
        json: input,
      }),
  });
}

/** Sigue un correo de prueba hasta que el proveedor dice qué ha pasado. */
export function useTestEmailStatus(logId: string | null, polling: boolean) {
  return useQuery({
    queryKey: ['admin', 'email-settings', 'test', logId],
    queryFn: () => adminApiFetch<TestEmailStatusDto>(`/admin/email-settings/test/${logId}`),
    enabled: !!logId,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!polling || (data && (data.status !== 'sent' || !data.deliveryEventsConfigured))) {
        return false;
      }
      return 3000;
    },
  });
}

export function useRunPlatformAlerts() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<PlatformAlertRunResultDto>('/admin/platform-alerts/run', { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['admin', 'platform-alerts', 'log'] }),
  });
}

export function useRunTenantLifecycleEmails() {
  return useMutation({
    mutationFn: () =>
      adminApiFetch<TenantLifecycleRunResultDto>('/admin/tenant-lifecycle/run', { method: 'POST' }),
  });
}

export function useRunWeeklyDigest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<AdminWeeklyDigestResultDto>('/admin/weekly-digest/run', { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['admin', 'platform-alerts', 'log'] }),
  });
}

// ============================================================================
// Auditoría de impersonación
// ============================================================================

export function useAdminImpersonationLogs(filters: {
  superAdminId?: string | undefined;
  tenantId?: string | undefined;
}) {
  return useInfiniteQuery({
    queryKey: ['admin', 'impersonation-logs', 'list', filters] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams();
      if (filters.superAdminId) qs.set('superAdminId', filters.superAdminId);
      if (filters.tenantId) qs.set('tenantId', filters.tenantId);
      if (pageParam) qs.set('cursor', pageParam);
      return adminApiFetch<{ items: AdminImpersonationSessionDto[]; nextCursor: string | null }>(
        `/admin/impersonation-logs${qs.toString() ? `?${qs}` : ''}`,
      );
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function useAdminImpersonationActivity(id: string | null) {
  return useQuery({
    queryKey: ['admin', 'impersonation-logs', id, 'activity'] as const,
    queryFn: () =>
      adminApiFetch<AdminImpersonationActivityDto[]>(`/admin/impersonation-logs/${id}/activity`),
    enabled: Boolean(id),
  });
}

/** Kill switch: corta una sesión de impersonación en curso (invalida el JWT ya emitido). */
export function useRevokeImpersonation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<AdminImpersonationSessionDto>(`/admin/impersonation-logs/${id}/revoke`, {
        method: 'POST',
      }),
    // También si falla: «ya había caducado» deja la lista desfasada.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'impersonation-logs'] });
    },
  });
}

/** «Cortar todas»: las abiertas (las propias si no es superadmin); la demo, no. */
export function useRevokeAllImpersonations() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<{ closed: number }>('/admin/impersonation-logs/revoke-all', { method: 'POST' }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'impersonation-logs'] });
    },
  });
}

// ============================================================================
// Gestión de planes (CRUD)
// ============================================================================

/** Todos los planes incluyendo inactivos (gestión). */
export function useAdminAllPlans() {
  return useQuery({
    queryKey: ['admin', 'subscription-plans', 'all'] as const,
    queryFn: () => adminApiFetch<SubscriptionPlanDto[]>('/subscription-plans/admin'),
  });
}

export function useCreatePlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpsertSubscriptionPlanFormInput) =>
      adminApiFetch<SubscriptionPlanDto>('/subscription-plans', { method: 'POST', json: input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'subscription-plans'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'price-history'] });
    },
  });
}

export function useUpdatePlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: Partial<UpsertSubscriptionPlanFormInput> }) =>
      adminApiFetch<SubscriptionPlanDto>(`/subscription-plans/${args.id}`, {
        method: 'PATCH',
        json: args.input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'subscription-plans'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'price-history'] });
    },
  });
}

/** «Restaurar valores de serie»: las funciones del código en un plan de serie. */
export function useRestorePlanDefaults() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<SubscriptionPlanDto>(`/subscription-plans/${id}/restore-defaults`, {
        method: 'POST',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'subscription-plans'] });
    },
  });
}

export function useDeactivatePlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/subscription-plans/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'subscription-plans'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'price-history'] });
    },
  });
}

// --- Facturación del SaaS (TrasterOS → tenant) ---
export function useAdminPlatformBillingSettings() {
  return useQuery({
    queryKey: ['admin', 'platform-billing', 'settings'] as const,
    queryFn: () => adminApiFetch<PlatformBillingSettingsDto>('/admin/platform-billing/settings'),
  });
}

export function useUpdatePlatformBillingSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformBillingSettingsInput) =>
      adminApiFetch<PlatformBillingSettingsDto>('/admin/platform-billing/settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () =>
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-billing', 'settings'] }),
  });
}

const platformHoldedKey = ['admin', 'platform-billing', 'holded'] as const;

/** Copia en Holded de las facturas de suscripción. */
export function usePlatformHolded() {
  return useQuery({
    queryKey: platformHoldedKey,
    queryFn: () => adminApiFetch<PlatformHoldedSettingsDto>('/admin/platform-billing/holded'),
  });
}

export function usePlatformHoldedSeries(enabled: boolean) {
  return useQuery({
    queryKey: [...platformHoldedKey, 'series'],
    queryFn: () => adminApiFetch<HoldedSeriesListDto>('/admin/platform-billing/holded/series'),
    enabled,
    retry: false,
  });
}

export function useUpdatePlatformHolded() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformHoldedSettingsInput) =>
      adminApiFetch<PlatformHoldedSettingsDto>('/admin/platform-billing/holded', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: platformHoldedKey }),
  });
}

export function useTestPlatformHolded() {
  return useMutation({
    mutationFn: () =>
      adminApiFetch<HoldedTestResultDto>('/admin/platform-billing/holded/test', { method: 'POST' }),
  });
}

export function useBackfillPlatformHolded() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<{ synced: number }>('/admin/platform-billing/holded/backfill', {
        method: 'POST',
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: platformHoldedKey }),
  });
}

export function usePlatformHoldedReview(enabled: boolean) {
  return useQuery({
    queryKey: [...platformHoldedKey, 'review'],
    queryFn: () =>
      adminApiFetch<PlatformHoldedReviewItemDto[]>('/admin/platform-billing/holded/review'),
    enabled,
  });
}

export function useResolvePlatformHoldedReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { invoiceId: string; input: ResolvePlatformHoldedReviewInput }) =>
      adminApiFetch<void>(`/admin/platform-billing/holded/review/${args.invoiceId}`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: platformHoldedKey }),
  });
}

/** Vista previa de la exportación para la asesoría (suscripciones + negocio propio). */
export function useAccountantExport(from: string, to: string) {
  return useQuery({
    queryKey: ['admin', 'platform-billing', 'accountant-export', from, to] as const,
    queryFn: () =>
      adminApiFetch<AccountantExportDto>(
        `/admin/platform-billing/accountant-export?from=${from}&to=${to}`,
      ),
  });
}

export function useAdminTenantPlatformInvoices(tenantId: string, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'tenant', tenantId, 'platform-invoices'] as const,
    queryFn: () =>
      adminApiFetch<PlatformInvoiceDto[]>(`/admin/tenants/${tenantId}/platform-invoices`),
    enabled,
  });
}

/** Rectificativa de una factura de suscripción (sustitución o abono). */
export function useRectifyPlatformInvoice(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: RectifyPlatformInvoiceInput }) =>
      adminApiFetch<PlatformInvoiceDto>(`/admin/platform-invoices/${id}/rectify`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      invalidateTenant(qc, tenantId);
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-invoices'] });
    },
  });
}

/** Todas las facturas de suscripción emitidas en un rango (días de España). */
export function useAdminPlatformInvoices(from: string, to: string) {
  return useQuery({
    queryKey: ['admin', 'platform-invoices', from, to] as const,
    queryFn: () =>
      adminApiFetch<PlatformInvoiceDto[]>(`/admin/platform-invoices?from=${from}&to=${to}`),
  });
}

/** Reenvía la factura por correo al tenant (dice a quién se envió). */
export function useResendPlatformInvoice() {
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<PlatformInvoiceResendDto>(`/admin/platform-invoices/${id}/resend`, {
        method: 'POST',
      }),
  });
}

/** Emite la factura de un cobro (desde la ficha del tenant o desde «Cobros sin factura»). */
export function useIssuePlatformInvoice(tenantId?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (paymentId: string) =>
      adminApiFetch<PlatformInvoiceDto>('/admin/platform-invoices/issue', {
        method: 'POST',
        json: { paymentId },
      }),
    onSettled: (res) => {
      const id = tenantId ?? res?.tenantId;
      if (id) invalidateTenant(qc, id);
      // La lista global y lo que hay que revisar también cambian.
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-invoices'] });
    },
  });
}

/** Lo que hay que revisar en «Facturas emitidas». */
export function useAdminPlatformInvoicesReview() {
  return useQuery({
    queryKey: ['admin', 'platform-invoices', 'review'] as const,
    queryFn: () => adminApiFetch<PlatformInvoicesReviewDto>('/admin/platform-invoices/review'),
  });
}

/** Genera los PDF que faltan (por tandas). */
export function useGenerateMissingPlatformPdfs() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<PlatformInvoicesPdfRepairDto>(
        '/admin/platform-invoices/generate-missing-pdfs',
        { method: 'POST' },
      ),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['admin', 'platform-invoices'] }),
  });
}

/** Vuelve a generar el PDF de una factura y devuelve su URL firmada. */
export function useRegeneratePlatformInvoicePdf() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<{ url: string }>(`/admin/platform-invoices/${id}/pdf`, { method: 'POST' }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['admin', 'platform-invoices'] }),
  });
}

/** Reintenta el abono pendiente de una factura. */
export function useRetryPlatformCredit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<PlatformInvoiceDto>(`/admin/platform-invoices/${id}/retry-credit`, {
        method: 'POST',
      }),
    onSettled: (res) => {
      if (res) invalidateTenant(qc, res.tenantId);
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-invoices'] });
    },
  });
}

/** «Corregir datos» de una factura emitida por el negocio propio (sustitución). */
export function useSubstituteOwnPlatformInvoice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      adminApiFetch<PlatformInvoiceDto>(`/admin/platform-invoices/${id}/substitute`, {
        method: 'POST',
        json: { reason },
      }),
    onSettled: (res) => {
      if (res) invalidateTenant(qc, res.tenantId);
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-invoices'] });
    },
  });
}

/** Devuelve la URL firmada del PDF para abrirla. */
export async function fetchPlatformInvoicePdf(id: string): Promise<string> {
  const res = await adminApiFetch<{ url: string }>(`/admin/platform-invoices/${id}/pdf`);
  return res.url;
}

// --- Recordatorios de impago de la suscripción ---
export function useAdminPlatformDunningSettings() {
  return useQuery({
    queryKey: ['admin', 'platform-dunning', 'settings'] as const,
    queryFn: () => adminApiFetch<PlatformDunningSettingsDto>('/admin/platform-dunning/settings'),
  });
}

export function useUpdatePlatformDunningSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformDunningSettingsInput) =>
      adminApiFetch<PlatformDunningSettingsDto>('/admin/platform-dunning/settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () =>
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-dunning', 'settings'] }),
  });
}

export function useRunDunning() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<DunningRunResultDto>('/admin/platform-dunning/run', { method: 'POST' }),
    onSuccess: () => {
      // El dunning puede suspender tenants morosos → refrescar las vistas que
      // dependen del estado (antes quedaban stale hasta el refetchInterval).
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', 'at-risk'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-dunning'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'billing', 'receivables'] });
    },
  });
}

// --- Notificaciones del super admin ---
// --- Logo de la web de TrasterOS ---
export function useAdminPlatformWebsite() {
  return useQuery({
    queryKey: ['admin', 'platform', 'website'] as const,
    queryFn: () => adminApiFetch<PlatformWebsiteDto>('/admin/platform/website'),
  });
}

/** Sube el logo directo al bucket público y lo fija como logo de la web. */
export function useUploadPlatformLogo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (file: File) => {
      const up = await adminApiFetch<PlatformLogoUploadDto>(
        '/admin/platform/website/logo-upload-url',
        { method: 'POST', json: { mimeType: file.type, sizeBytes: file.size } },
      );
      const put = await fetch(up.uploadUrl, {
        method: 'PUT',
        headers: up.requiredHeaders,
        body: file,
      });
      if (!put.ok) throw new Error('No se pudo subir la imagen');
      return adminApiFetch<PlatformWebsiteDto>('/admin/platform/website/logo', {
        method: 'PUT',
        json: { key: up.key },
      });
    },
    onSuccess: (data) => qc.setQueryData(['admin', 'platform', 'website'], data),
  });
}

export function useUpdatePlatformSeo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformSeoInput) =>
      adminApiFetch<PlatformWebsiteDto>('/admin/platform/website/seo', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'platform', 'website'], data),
  });
}

/** Clave de Measurement Protocol del GA4 de trasteros.pro (`''` la quita). */
export function useSetPlatformGa4ApiSecret() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (secret: string) =>
      adminApiFetch<PlatformWebsiteDto>('/admin/platform/website/ga4-api-secret', {
        method: 'PUT',
        json: { secret },
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'platform', 'website'], data),
  });
}

/** Sube la imagen para redes (1200×630) al bucket público y la fija. */
export function useUploadPlatformOgImage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (file: File) => {
      const up = await adminApiFetch<PlatformLogoUploadDto>(
        '/admin/platform/website/og-image-upload-url',
        { method: 'POST', json: { mimeType: file.type, sizeBytes: file.size } },
      );
      const put = await fetch(up.uploadUrl, {
        method: 'PUT',
        headers: up.requiredHeaders,
        body: file,
      });
      if (!put.ok) throw new Error('No se pudo subir la imagen');
      return adminApiFetch<PlatformWebsiteDto>('/admin/platform/website/og-image', {
        method: 'PUT',
        json: { key: up.key },
      });
    },
    onSuccess: (data) => qc.setQueryData(['admin', 'platform', 'website'], data),
  });
}

export function useResetPlatformOgImage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<PlatformWebsiteDto>('/admin/platform/website/og-image', {
        method: 'PUT',
        json: { key: null },
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'platform', 'website'], data),
  });
}

export function useUpdatePlatformFooter() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformFooterInput) =>
      adminApiFetch<PlatformWebsiteDto>('/admin/platform/website/footer', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'platform', 'website'], data),
  });
}

export function useResetPlatformLogo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<PlatformWebsiteDto>('/admin/platform/website/logo', {
        method: 'PUT',
        json: { key: null },
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'platform', 'website'], data),
  });
}

// --- Formulario de contacto de la web de TrasterOS ---
export function useAdminContactSettings() {
  return useQuery({
    queryKey: ['admin', 'platform', 'contact'] as const,
    queryFn: () => adminApiFetch<PlatformContactSettingsDto>('/admin/platform/contact'),
  });
}

export function useUpdateContactSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformContactSettingsInput) =>
      adminApiFetch<PlatformContactSettingsDto>('/admin/platform/contact', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'platform', 'contact'], data),
  });
}

export function useUpdatePlatformHome() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: PlatformHomeTextsInput) =>
      adminApiFetch<PlatformWebsiteDto>('/admin/platform/website/home', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'platform', 'website'], data),
  });
}

/** Avisos al administrador enviados (email y chat). */
/** Correos de las últimas 24 horas por proveedor. */
export function useEmailUsage() {
  return useQuery({
    queryKey: ['admin', 'email-settings', 'usage'] as const,
    queryFn: () => adminApiFetch<EmailUsageDto>('/admin/email-settings/usage'),
  });
}

// --- Oferta fundador de la web de TrasterOS ---
export function useAdminFounderOffer() {
  return useQuery({
    queryKey: ['admin', 'platform', 'founder-offer'] as const,
    queryFn: () => adminApiFetch<PlatformFounderOfferDto>('/admin/platform/founder-offer'),
  });
}

export function useUpdateFounderOffer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformFounderOfferInput) =>
      adminApiFetch<PlatformFounderOfferDto>('/admin/platform/founder-offer', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'platform', 'founder-offer'], data),
  });
}

export function useAdminNotifications() {
  const token = useAdminAuthStore((s) => s.superAdminToken);
  return useQuery({
    queryKey: ['admin', 'platform', 'notifications'] as const,
    queryFn: () => adminApiFetch<SuperAdminNotificationDto[]>('/admin/platform/notifications'),
    enabled: Boolean(token),
  });
}

export function useAdminNotifUnreadCount() {
  const token = useAdminAuthStore((s) => s.superAdminToken);
  return useQuery({
    queryKey: ['admin', 'platform', 'notifications', 'unread'] as const,
    queryFn: () => adminApiFetch<{ count: number }>('/admin/platform/notifications/unread-count'),
    enabled: Boolean(token),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

export function useMarkNotifsRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<void>('/admin/platform/notifications/read-all', { method: 'POST' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'platform', 'notifications'] });
    },
  });
}

/** Notificaciones del super admin paginadas (página «Notificaciones»). */
export function useAdminNotificationsPage(unread: boolean) {
  const token = useAdminAuthStore((s) => s.superAdminToken);
  return useInfiniteQuery({
    queryKey: ['admin', 'platform', 'notifications', 'page', { unread }] as const,
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => {
      const qs = new URLSearchParams({ limit: '30' });
      if (unread) qs.set('unread', 'true');
      if (pageParam) qs.set('cursor', pageParam);
      return adminApiFetch<{ items: SuperAdminNotificationDto[]; nextCursor: string | null }>(
        `/admin/platform/notifications/page?${qs}`,
      );
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: Boolean(token),
  });
}

export function useMarkNotifRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/admin/platform/notifications/${id}/read`, { method: 'POST' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'platform', 'notifications'] });
    },
  });
}

/** Historial unificado del tenant, paginado por fecha. */
export interface TimelineFilters {
  q?: string;
  from?: string;
  to?: string;
  actorId?: string;
}

/** Parámetros del historial (filtros + tipos). */
export function timelineQuery(
  kinds: AdminTimelineKind[],
  f: TimelineFilters = {},
): URLSearchParams {
  const qs = new URLSearchParams({ limit: '40' });
  if (kinds.length) qs.set('kinds', kinds.join(','));
  if (f.q?.trim()) qs.set('q', f.q.trim());
  if (f.from) qs.set('from', f.from);
  if (f.to) qs.set('to', f.to);
  if (f.actorId) qs.set('actorId', f.actorId);
  return qs;
}

export function useAdminTenantTimeline(
  tenantId: string,
  kinds: AdminTimelineKind[],
  filters: TimelineFilters = {},
) {
  return useInfiniteQuery({
    queryKey: ['admin', 'tenants', tenantId, 'timeline', kinds, filters] as const,
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => {
      const qs = timelineQuery(kinds, filters);
      if (pageParam) qs.set('before', pageParam);
      return adminApiFetch<AdminTimelinePageDto>(`/admin/tenants/${tenantId}/timeline?${qs}`);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
    enabled: Boolean(tenantId),
  });
}

/** Resumen de un vistazo de la ficha del tenant. */
export function useAdminTenantSummary(tenantId: string) {
  return useQuery({
    queryKey: ['admin', 'tenants', tenantId, 'summary'] as const,
    queryFn: () => adminApiFetch<AdminTenantSummaryDto>(`/admin/tenants/${tenantId}/summary`),
    enabled: Boolean(tenantId),
  });
}

// ============================================================================
// Documentos legales (términos, privacidad)
// ============================================================================

export function useAdminLegalDoc(slug: LegalSlug) {
  return useQuery({
    queryKey: ['admin', 'legal', slug] as const,
    queryFn: () => adminApiFetch<LegalDocumentDto>(`/admin/platform/legal/${slug}`),
  });
}

export function useUpdateLegalDoc(slug: LegalSlug) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (
      input: UpdateLegalDocumentInput & { notifyTenants?: boolean; baseUpdatedAt?: string | null },
    ) =>
      adminApiFetch<LegalDocumentDto>(`/admin/platform/legal/${slug}`, {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'legal', slug] }),
  });
}

export function useLegalVersions(slug: LegalSlug) {
  return useQuery({
    queryKey: ['admin', 'legal', slug, 'versions'] as const,
    queryFn: () => adminApiFetch<LegalVersionDto[]>(`/admin/platform/legal/${slug}/versions`),
  });
}

export function fetchLegalVersion(slug: LegalSlug, id: string): Promise<LegalVersionDto> {
  return adminApiFetch<LegalVersionDto>(`/admin/platform/legal/${slug}/versions/${id}`);
}

/** Retirar la petición de aceptación de una versión o reenviar su correo. */
export function useLegalVersionAction(slug: LegalSlug) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'withdraw' | 'resend-notice' }) =>
      adminApiFetch<LegalVersionDto>(`/admin/platform/legal/${slug}/versions/${id}/${action}`, {
        method: 'POST',
      }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['admin', 'legal', slug, 'versions'] }),
  });
}

export function useLegalFill() {
  return useQuery({
    queryKey: ['admin', 'legal-fill'] as const,
    queryFn: () => adminApiFetch<LegalFillDataDto>('/admin/platform/legal-fill'),
  });
}

// --- «Hoy» del super admin ---
/** La bandeja «Hoy» entera, siempre fresca (la pide quien la está mirando). */
export function useAdminToday() {
  return useQuery({
    queryKey: ['admin', 'today'],
    queryFn: () => adminApiFetch<AdminTodayDto>('/admin/today?fresh=1'),
    // Calcularla cuesta: cada 2 minutos (las acciones de la página la refrescan).
    refetchInterval: 120_000,
    refetchIntervalInBackground: false,
  });
}

/** Solo el número de urgentes, para el contador del menú (el servidor lo guarda 30 s). */
export function useAdminTodayCount() {
  return useQuery({
    queryKey: ['admin', 'today', 'count'],
    queryFn: () => adminApiFetch<AdminTodayCountDto>('/admin/today/count'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

export function useTodaySnooze() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateTodaySnoozeInput) =>
      adminApiFetch<void>('/admin/today/snoozes', { method: 'POST', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'today'] }),
  });
}

/** Encargar un aviso a alguien (o a nadie). */
export function useAssignToday() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AssignTodayInput) =>
      adminApiFetch<void>('/admin/today/assign', { method: 'POST', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'today'] }),
  });
}

export function useTodaySummary() {
  return useQuery({
    queryKey: ['admin', 'today-summary'],
    queryFn: () => adminApiFetch<AdminTodaySummarySettingsDto>('/admin/today/summary-settings'),
  });
}

export function useSaveTodaySummary() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: TodaySummarySettingsInput) =>
      adminApiFetch<AdminTodaySummarySettingsDto>('/admin/today/summary-settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'today-summary'], data),
  });
}

export function useTestTodaySummary() {
  return useMutation({
    mutationFn: () => adminApiFetch<void>('/admin/today/summary-settings/test', { method: 'POST' }),
  });
}

export function useTodayTrend() {
  return useQuery({
    queryKey: ['admin', 'today-trend'],
    queryFn: () => adminApiFetch<AdminTodayTrendDayDto[]>('/admin/today/trend'),
  });
}

/** «Deshacer» de un aviso recién apartado. */
export function useUndoTodaySnooze() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UndoTodaySnoozeInput) =>
      adminApiFetch<void>('/admin/today/snoozes/undo', { method: 'POST', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'today'] }),
  });
}

export function useRemoveTodaySnooze() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/admin/today/snoozes/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'today'] }),
  });
}

export function useChargeAddon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      tenantAddonId,
      provider,
      expectedDue,
    }: {
      tenantAddonId: string;
      provider: string;
      /** Fecha de cobro que se veía: si ya cambió, el servidor no cobra otro mes. */
      expectedDue?: string | null;
    }) =>
      adminApiFetch<AdminTodayDto>(`/admin/today/addon-charges/${tenantAddonId}/charge`, {
        method: 'POST',
        json: { provider, ...(expectedDue ? { expectedDue } : {}) },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
    },
  });
}

/** «Desde tu última visita»: se pide una vez al abrir «Hoy» (y guarda la foto de ahora). */
export function useTodayVisit() {
  return useMutation({
    mutationFn: () => adminApiFetch<AdminTodayVisitDto>('/admin/today/visit', { method: 'POST' }),
  });
}

/** Acción sobre varios avisos de «Hoy» a la vez. */
export function useTodayBatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: TodayBatchInput) =>
      adminApiFetch<AdminTodayBatchResultDto>('/admin/today/batch', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'support'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'leads'] });
    },
  });
}

/** Reintentar o marcar revisados trabajos fallidos de las colas desde «Hoy». */
export function useTodayFailedJobs(action: 'retry' | 'review') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: TodayFailedJobsInput) =>
      adminApiFetch<AdminTodayBatchResultDto>(`/admin/today/failed-jobs/${action}`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'queues'] });
    },
  });
}

/** «Enviar recordatorio ahora»: el aviso de impago, sin contar como paso del escalado. */
export function useRemindReceivable() {
  return useMutation({
    mutationFn: (tenantId: string) =>
      adminApiFetch<{ recipients: number }>(`/admin/billing/receivables/${tenantId}/remind`, {
        method: 'POST',
      }),
  });
}

export function useAdminFinance(months = 12, vat: 'with' | 'without' = 'with') {
  return useQuery({
    queryKey: ['admin', 'finance', months, vat],
    queryFn: () =>
      adminApiFetch<AdminFinanceOverviewDto>(`/admin/finance?months=${months}&vat=${vat}`),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

export function useAddonAnalytics() {
  return useQuery({
    queryKey: ['admin', 'addon-analytics'],
    queryFn: () => adminApiFetch<AdminAddonAnalyticsDto[]>('/admin/addons/analytics'),
  });
}

export function useAdminTrials() {
  return useQuery({
    queryKey: ['admin', 'trials'],
    queryFn: () => adminApiFetch<AdminTrialDto[]>('/admin/tenants/trials'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

export function useAdminTenantNotes(tenantId: string) {
  return useQuery({
    queryKey: ['admin', 'tenant-notes', tenantId],
    queryFn: () => adminApiFetch<AdminTenantNotesDto>(`/admin/tenants/${tenantId}/notes`),
    enabled: Boolean(tenantId),
  });
}

export function useUpdateTenantNotes(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateTenantNotesInput) =>
      adminApiFetch<AdminTenantNotesDto>(`/admin/tenants/${tenantId}/notes`, {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'tenant-notes', tenantId] });
    },
  });
}

// ============================================================================
// Cupones de plataforma (descuentos del cobro SaaS) + trials por lote
// ============================================================================

export function useAdminCoupons() {
  return useQuery({
    queryKey: ['admin', 'coupons'],
    queryFn: () => adminApiFetch<PlatformCouponDto[]>('/admin/coupons'),
  });
}

export function useCreateCoupon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreatePlatformCouponInput) =>
      adminApiFetch<PlatformCouponDto>('/admin/coupons', { method: 'POST', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'coupons'] }),
  });
}

export function useUpdateCoupon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: UpdatePlatformCouponInput }) =>
      adminApiFetch<PlatformCouponDto>(`/admin/coupons/${args.id}`, {
        method: 'PATCH',
        json: args.input,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'coupons'] }),
  });
}

/** Extiende el trial de varios tenants a la vez. */
/** Cola de aprobación (el rol soporte pide, el super admin decide). */
export function useApprovals(filter: { status?: ApprovalStatus; tenantId?: string } = {}) {
  const qs = new URLSearchParams();
  if (filter.status) qs.set('status', filter.status);
  if (filter.tenantId) qs.set('tenantId', filter.tenantId);
  return useQuery({
    queryKey: ['admin', 'approvals', filter] as const,
    queryFn: () => adminApiFetch<AdminApprovalRequestDto[]>(`/admin/approvals?${qs}`),
  });
}

export function useCreateApproval() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateApprovalRequestInput) =>
      adminApiFetch<AdminApprovalRequestDto>('/admin/approvals', { method: 'POST', json: input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'approvals'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

export function useDecideApproval() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; decision: 'approve' | 'reject'; note?: string }) =>
      adminApiFetch<AdminApprovalRequestDto>(`/admin/approvals/${input.id}/${input.decision}`, {
        method: 'POST',
        json: input.note ? { note: input.note } : {},
      }),
    onSuccess: () => {
      // La acción aprobada puede cambiar casi cualquier dato del tenant.
      void qc.invalidateQueries({ queryKey: ['admin'] });
    },
  });
}

/** Avisos del panel admin por Telegram y Slack. */
export function useChatAlertSettings() {
  return useQuery({
    queryKey: ['admin', 'chat-alerts'] as const,
    queryFn: () => adminApiFetch<ChatAlertSettingsDto>('/admin/chat-alerts'),
  });
}

export function useUpdateChatAlertSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateChatAlertSettingsInput) =>
      adminApiFetch<ChatAlertSaveResultDto>('/admin/chat-alerts', { method: 'PUT', json: input }),
    onSuccess: (data) => {
      qc.setQueryData(['admin', 'chat-alerts'], data);
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-alerts'] });
    },
  });
}

export function useChatAlertAction(action: 'test' | 'daily/run') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<ChatAlertSendResultDto>(`/admin/chat-alerts/${action}`, { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['admin', 'platform-alerts', 'log'] }),
  });
}

/** Añade o quita etiquetas a varios tenants. */
export function useBulkTags() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { tenantIds: string[]; add: string[]; remove: string[] }) =>
      adminApiFetch<{ updated: number }>('/admin/tenants/bulk-tags', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
    },
  });
}

export function useExtendTrialsBatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ExtendTrialsBatchInput) =>
      adminApiFetch<ExtendTrialsBatchResultDto>('/admin/tenants/extend-trials', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      qc.invalidateQueries({ queryKey: ['admin', 'trials'] });
    },
  });
}

/** Facturación de los tenants: Veri*Factu, Holded y certificados. */
export function useAdminBillingHealth() {
  return useQuery({
    queryKey: ['admin', 'billing-health'],
    queryFn: () => adminApiFetch<AdminBillingHealthDto>('/admin/billing-health'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

export function useAcknowledgeAdminCron() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      adminApiFetch(`/admin/crons/${encodeURIComponent(name)}/acknowledge`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'crons'] }),
  });
}

export function useRemoveAdminCron() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      adminApiFetch(`/admin/crons/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'crons'] }),
  });
}

export function useSystemMaintenance() {
  return useQuery({
    queryKey: ['admin', 'system-maintenance'],
    queryFn: () => adminApiFetch<AdminSystemMaintenanceDto>('/admin/system-maintenance'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

export function useStartMaintenance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: StartMaintenanceInput) =>
      adminApiFetch<AdminSystemMaintenanceDto>('/admin/system-maintenance', {
        method: 'POST',
        json: body,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'system-maintenance'], data),
  });
}

export function useEndMaintenance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<AdminSystemMaintenanceDto>('/admin/system-maintenance', { method: 'DELETE' }),
    onSuccess: (data) => qc.setQueryData(['admin', 'system-maintenance'], data),
  });
}

export function useAdminCrons() {
  return useQuery({
    queryKey: ['admin', 'crons'],
    queryFn: () => adminApiFetch<AdminCronStatusDto[]>('/admin/crons'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

/** Correo, IA y almacenamiento por tenant. */
export function useAdminUsage(days: number) {
  return useQuery({
    queryKey: ['admin', 'usage', days],
    queryFn: () => adminApiFetch<AdminUsageDto>(`/admin/usage?days=${days}`),
  });
}

export function useMeasureStorage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<{ tenants: number; bytes: number }>('/admin/usage/measure-storage', {
        method: 'POST',
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'usage'] }),
  });
}

/** «Novedades» de la plataforma (gestión del super admin). */
export function useAdminProductUpdates() {
  return useQuery({
    queryKey: ['admin', 'product-updates'],
    queryFn: () => adminApiFetch<AdminProductUpdateDto[]>('/admin/product-updates'),
  });
}

export function useSaveProductUpdate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: UpsertProductUpdateInput }) =>
      adminApiFetch<AdminProductUpdateDto>(
        id ? `/admin/product-updates/${id}` : '/admin/product-updates',
        { method: id ? 'PUT' : 'POST', json: input },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'product-updates'] }),
  });
}

export function useDeleteProductUpdate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/admin/product-updates/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'product-updates'] }),
  });
}

/** Tiempos de respuesta del soporte. */
export function useAdminSupportStats(days = 30) {
  return useQuery({
    queryKey: ['admin', 'support', 'stats', days],
    queryFn: () => adminApiFetch<AdminSupportStatsDto>(`/admin/support/stats?days=${days}`),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

/** Respuestas guardadas del soporte. */
export function useSupportCannedResponses() {
  return useQuery({
    queryKey: ['admin', 'support', 'canned'],
    queryFn: () => adminApiFetch<SupportCannedResponseDto[]>('/admin/support/canned-responses'),
  });
}

export function useSaveCannedResponse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: UpsertSupportCannedResponseInput }) =>
      adminApiFetch<SupportCannedResponseDto>(
        id ? `/admin/support/canned-responses/${id}` : '/admin/support/canned-responses',
        { method: id ? 'PUT' : 'POST', json: input },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'support', 'canned'] }),
  });
}

export function useDeleteCannedResponse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/admin/support/canned-responses/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'support', 'canned'] }),
  });
}

/** Exportación completa de los datos de un tenant (Excel con enlace temporal). */
export function useTenantDataExport(tenantId: string) {
  return useMutation({
    mutationFn: () =>
      adminApiFetch<TenantDataExportDto>(`/admin/tenants/${tenantId}/data-export`, {
        method: 'POST',
      }),
  });
}

/** Lo que borraría «Vaciar los datos de prueba» (solo se pide con el diálogo abierto). */
export function useTenantResetPreview(tenantId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['admin', 'tenants', tenantId, 'reset-preview'] as const,
    queryFn: () => adminApiFetch<TenantResetPreviewDto>(`/admin/tenants/${tenantId}/reset-preview`),
    enabled,
    staleTime: 0,
  });
}

/** Vacía los datos de prueba del tenant (inquilinos, contratos, facturas…). */
export function useResetTenantData(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: TenantResetInput) =>
      adminApiFetch<TenantResetResultDto>(`/admin/tenants/${tenantId}/reset-operational-data`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      invalidateTenant(qc, tenantId);
    },
  });
}

// --- Comisión de los cobros con Stripe de los tenants (Stripe Connect) ---

export function useAdminPaymentSettings() {
  return useQuery({
    queryKey: ['admin', 'payment-settings'] as const,
    queryFn: () => adminApiFetch<PlatformPaymentSettingsDto>('/admin/payment-settings'),
  });
}

export function useUpdateAdminPaymentSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformPaymentSettingsInput) =>
      adminApiFetch<PlatformPaymentSettingsDto>('/admin/payment-settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'payment-settings'], data),
  });
}

// --- Pagos de los tenants: cuenta, cobros pendientes y calendario ---------

/** Estado de cuenta de un tenant (próximo cargo, deuda, historial). */
export function useAdminTenantAccount(id: string, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'account'] as const,
    queryFn: () => adminApiFetch<AdminTenantAccountDto>(`/admin/tenants/${id}/account`),
    enabled,
  });
}

/** Cobros pendientes de todos los tenants (cuotas impagadas y extras sin cobrar). */
export function useAdminReceivables() {
  return useQuery({
    queryKey: ['admin', 'billing', 'receivables'] as const,
    queryFn: () => adminApiFetch<AdminReceivablesDto>('/admin/billing/receivables'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

/** Calendario de cobros: los próximos `days` días y lo cobrado en los `pastDays` anteriores. */
export function useAdminBillingCalendar(days: number, pastDays: number) {
  return useQuery({
    queryKey: ['admin', 'billing', 'calendar', days, pastDays] as const,
    queryFn: () =>
      adminApiFetch<AdminBillingCalendarDto>(
        `/admin/billing/calendar?days=${days}&pastDays=${pastDays}`,
      ),
    // Al cambiar de 30/60/90 días se sigue viendo lo anterior mientras carga.
    placeholderData: (prev) => prev,
  });
}

// --- Oportunidades de extras ----------------------------------------------

/** Candidatos a cada extra (interés en la función o uso que lo pide). */
export function useAdminOpportunities() {
  return useQuery({
    queryKey: ['admin', 'opportunities'] as const,
    queryFn: () => adminApiFetch<AdminAddonOpportunityDto[]>('/admin/opportunities'),
    staleTime: 60_000,
  });
}

/** Propone un extra a un tenant por correo (con prueba gratis opcional). */
export function useProposeAddon(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ProposeAddonInput) =>
      adminApiFetch<AdminProposeAddonResultDto>(`/admin/tenants/${tenantId}/addon-offers`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'opportunities'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'adoption'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenant', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'followups'] });
    },
  });
}

// --- Simulador de cuota ----------------------------------------------------

/** Calcula una cuota (plan + extras + ciclo + cupón) sin guardar nada. */
/** Lo que tiene hoy un tenant: punto de partida del simulador. */
export function useAdminQuoteStart(tenantId: string | null) {
  return useQuery({
    queryKey: ['admin', 'quote-start', tenantId] as const,
    queryFn: () => adminApiFetch<AdminQuoteStartDto>(`/admin/quote/start?tenantId=${tenantId}`),
    enabled: Boolean(tenantId),
  });
}

export function useAdminQuote() {
  return useMutation({
    mutationFn: (input: AdminQuoteInput) =>
      adminApiFetch<AdminQuoteDto>('/admin/quote', { method: 'POST', json: input }),
  });
}

/** Envía la cuota simulada a un tenant como propuesta. */
export function useSendAdminQuote() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ tenantId, input }: { tenantId: string; input: SendAdminQuoteInput }) =>
      adminApiFetch<{ recipients: number; quote: AdminQuoteDto; offerId: string }>(
        `/admin/tenants/${tenantId}/quote-offers`,
        { method: 'POST', json: input },
      ),
    onSuccess: (_d, v) => {
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', v.tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'followups'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'quote-offers'] });
    },
  });
}

// --- Catálogo: propuestas, histórico de precios, usos de cupones, comisión ---

export function useQuoteOffers(tenantId?: string) {
  return useQuery({
    queryKey: ['admin', 'quote-offers', tenantId ?? 'all'] as const,
    queryFn: () =>
      adminApiFetch<PlatformQuoteOffersDto>(
        `/admin/quote-offers${tenantId ? `?tenantId=${tenantId}` : ''}`,
      ),
  });
}

export function useSetQuoteOfferStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'sent' | 'accepted' | 'rejected' }) =>
      adminApiFetch<PlatformQuoteOfferDto>(`/admin/quote-offers/${id}`, {
        method: 'PATCH',
        json: { status },
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'quote-offers'] }),
  });
}

export function useCatalogPriceHistory(kind: 'plan' | 'addon', itemId: string | null) {
  return useQuery({
    queryKey: ['admin', 'price-history', kind, itemId] as const,
    enabled: !!itemId,
    queryFn: () =>
      adminApiFetch<CatalogPriceChangeDto[]>(
        `/admin/catalog/price-history?kind=${kind}&itemId=${itemId}`,
      ),
  });
}

/** A quién afecta un precio nuevo del plan (mensual, anual o los dos). */
export function usePlanPricePreview(
  planId: string | null,
  price: { monthly: number | null; yearly: number | null } | null,
) {
  const monthly = price?.monthly ?? null;
  const yearly = price?.yearly ?? null;
  return useQuery({
    queryKey: ['admin', 'plan-price-preview', planId, monthly, yearly] as const,
    enabled: !!planId && (monthly != null || yearly != null),
    queryFn: () => {
      const qs = new URLSearchParams();
      if (monthly != null) qs.set('priceMonthly', String(monthly));
      if (yearly != null) qs.set('priceYearly', String(yearly));
      return adminApiFetch<PlanPricePreviewDto>(
        `/subscription-plans/admin/${planId}/price-preview?${qs.toString()}`,
      );
    },
  });
}

export function useCouponRedemptions(couponId: string | null) {
  return useQuery({
    queryKey: ['admin', 'coupons', couponId, 'redemptions'] as const,
    enabled: !!couponId,
    queryFn: () =>
      adminApiFetch<PlatformCouponRedemptionsDto>(`/admin/coupons/${couponId}/redemptions`),
  });
}

/** Vuelve a crear el cupón en Stripe. */
export function useResyncCouponStripe() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<PlatformCouponDto>(`/admin/coupons/${id}/stripe-resync`, { method: 'POST' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'coupons'] }),
  });
}

/** Quita el cupón asignado a la suscripción de un tenant. */
export function useRemoveSubscriptionCoupon(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<{ removed: boolean; code: string | null }>(
        `/admin/tenants/${tenantId}/subscription-coupon`,
        { method: 'DELETE' },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'coupons'] });
    },
  });
}

/** Asigna un cupón a la suscripción de un tenant. */
export function useAssignSubscriptionCoupon(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (code: string) =>
      adminApiFetch<unknown>(`/admin/tenants/${tenantId}/subscription-coupon`, {
        method: 'POST',
        json: { code },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'coupons'] });
    },
  });
}

/** Tenants que tienen el cupón asignado ahora (mejora 2). */
export function useCouponTenants(couponId: string | null) {
  return useQuery({
    queryKey: ['admin', 'coupons', couponId, 'tenants'] as const,
    enabled: !!couponId,
    queryFn: () => adminApiFetch<PlatformCouponTenantsDto>(`/admin/coupons/${couponId}/tenants`),
  });
}

/** Lo que pagaría el tenant con ese cupón (diálogo «Asignar cupón»). */
export function useSubscriptionCouponPreview(tenantId: string, code: string) {
  const clean = code.trim().toUpperCase();
  return useQuery({
    queryKey: ['admin', 'tenants', tenantId, 'coupon-preview', clean] as const,
    enabled: clean.length >= 2,
    retry: false,
    queryFn: () =>
      adminApiFetch<SubscriptionCouponPreviewDto>(
        `/admin/tenants/${tenantId}/subscription-coupon/preview?code=${encodeURIComponent(clean)}`,
      ),
  });
}

/** Descarga el informe de comisiones en CSV (aquí y en Finanzas). */
export async function downloadApplicationFeeCsv(months = 12): Promise<void> {
  const blob = await adminApiFetchBlob(`/admin/payment-settings/fee-report.csv?months=${months}`);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `comisiones-${months}m.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function useDeleteCoupon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => adminApiFetch<void>(`/admin/coupons/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'coupons'] }),
  });
}

export function useTenantApplicationFees() {
  return useQuery({
    queryKey: ['admin', 'payment-settings', 'tenants'] as const,
    queryFn: () => adminApiFetch<TenantApplicationFeeDto[]>('/admin/payment-settings/tenants'),
  });
}

export function useSetTenantApplicationFee() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ tenantId, pct }: { tenantId: string; pct: number | null }) =>
      adminApiFetch<TenantApplicationFeeDto[]>(`/admin/payment-settings/tenants/${tenantId}`, {
        method: 'PUT',
        json: { applicationFeePct: pct },
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'payment-settings', 'tenants'], data),
  });
}

export function useApplicationFeeReport(months = 12) {
  return useQuery({
    queryKey: ['admin', 'payment-settings', 'fee-report', months] as const,
    queryFn: () =>
      adminApiFetch<ApplicationFeeReportDto>(`/admin/payment-settings/fee-report?months=${months}`),
  });
}

// ---------------- TPV Redsys de la plataforma ----------------

const platformRedsysKey = ['admin', 'platform-redsys', 'settings'] as const;

export function useAdminPlatformRedsysSettings() {
  return useQuery({
    queryKey: platformRedsysKey,
    queryFn: () => adminApiFetch<PlatformRedsysSettingsDto>('/admin/platform-redsys/settings'),
  });
}

export function useUpdatePlatformRedsysSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformRedsysSettingsInput) =>
      adminApiFetch<PlatformRedsysSettingsDto>('/admin/platform-redsys/settings', {
        method: 'PUT',
        json: input,
      }),
    // Ajustes y actividad (si el cobro automático va o no).
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'platform-redsys'] }),
  });
}

/** «Probar TPV» con lo escrito en el formulario (sin guardarlo). No cobra nada. */
export function useTestPlatformRedsys() {
  return useMutation({
    mutationFn: (input: TestRedsysSettingsInput) =>
      adminApiFetch<RedsysTestResultDto>('/admin/platform-redsys/test', {
        method: 'POST',
        json: input,
      }),
  });
}

/** Actividad del TPV de la plataforma (cobro automático, pendientes, rechazos, último aviso). */
export function useAdminPlatformRedsysActivity() {
  return useQuery({
    queryKey: ['admin', 'platform-redsys', 'activity'] as const,
    queryFn: () => adminApiFetch<PlatformRedsysActivityDto>('/admin/platform-redsys/activity'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

export interface PlatformRedsysOrdersFilters {
  status?: RedsysOrderViewStatus | undefined;
  kind?: 'redirect' | 'auto' | undefined;
  payMethod?: 'card' | 'bizum' | undefined;
  search?: string | undefined;
}

/** Pedidos del TPV de la plataforma con filtros («Cargar más»). */
export function useAdminPlatformRedsysOrders(filters: PlatformRedsysOrdersFilters) {
  return useInfiniteQuery({
    queryKey: ['admin', 'platform-redsys', 'orders', filters] as const,
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => {
      const qs = new URLSearchParams();
      if (filters.status) qs.set('status', filters.status);
      if (filters.kind) qs.set('kind', filters.kind);
      if (filters.payMethod) qs.set('payMethod', filters.payMethod);
      if (filters.search) qs.set('search', filters.search);
      if (pageParam) qs.set('cursor', pageParam);
      return adminApiFetch<PlatformRedsysOrdersPageDto>(
        `/admin/platform-redsys/orders${qs.toString() ? `?${qs}` : ''}`,
      );
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
}

const cardNoticesKey = ['admin', 'platform-redsys', 'card-notices'] as const;

/** Avisos al tenant del cobro automático con tarjeta (interruptor y los últimos enviados). */
export function usePlatformRedsysCardNotices() {
  return useQuery({
    queryKey: cardNoticesKey,
    queryFn: () =>
      adminApiFetch<PlatformRedsysCardNoticesDto>('/admin/platform-redsys/card-notices'),
  });
}

export function useUpdatePlatformRedsysCardNotices() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) =>
      adminApiFetch<PlatformRedsysCardNoticesDto>('/admin/platform-redsys/card-notices', {
        method: 'PUT',
        json: { enabled },
      }),
    onSuccess: (data) => qc.setQueryData(cardNoticesKey, data),
  });
}

export function useRunPlatformRedsysCardNotices() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<PlatformRedsysCardNoticesRunDto>('/admin/platform-redsys/card-notices/run', {
        method: 'POST',
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: cardNoticesKey }),
  });
}

/**
 * Cobro automático sin respuesta del banco: «Se cobró» (registra el pago) o
 * «No se cobró» (queda listo para el reintento).
 */
export function useResolveRedsysCharge() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { order: string; charged: boolean }) =>
      adminApiFetch<{ order: string; status: string; paymentId: string | null }>(
        `/admin/platform-redsys/orders/${encodeURIComponent(args.order)}/resolve`,
        { method: 'POST', json: { charged: args.charged } },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'platform-redsys'] });
    },
  });
}

/** Registra la devolución (o el contracargo) de un pago con tarjeta del TPV. */
export function useRecordRedsysRefund(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { paymentId: string; reason: string; amount?: number }) =>
      adminApiFetch<TenantSubscriptionPaymentDto>(
        `/admin/platform-redsys/tenants/${tenantId}/payments/${args.paymentId}/refund`,
        {
          method: 'POST',
          json: {
            reason: args.reason,
            ...(args.amount !== undefined ? { amount: args.amount } : {}),
          },
        },
      ),
    onSuccess: () => {
      invalidateTenant(qc, tenantId);
      void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
    },
  });
}

// ── Blog de TrasterOS ────────────────────────────────────────────────────────

const PLATFORM_BLOG_KEY = ['admin', 'platform', 'blog'] as const;

export function useAdminPlatformBlogPosts() {
  return useQuery({
    queryKey: PLATFORM_BLOG_KEY,
    queryFn: () => adminApiFetch<PlatformBlogPostListItemDto[]>('/admin/platform/blog'),
    refetchOnWindowFocus: false,
  });
}

export function useSavePlatformBlogPost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      input,
    }: {
      id?: string;
      input: CreatePlatformBlogPostInput | UpdatePlatformBlogPostInput;
    }) =>
      adminApiFetch<PlatformBlogPostDto>(
        id ? `/admin/platform/blog/${id}` : '/admin/platform/blog',
        { method: id ? 'PATCH' : 'POST', json: input },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: PLATFORM_BLOG_KEY }),
  });
}

/** Enlace temporal (30 min) para ver una entrada como el lector, aunque sea un borrador. */
export function usePlatformBlogPreviewLink() {
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<PlatformBlogPreviewDto>(`/admin/platform/blog/${id}/preview`, {
        method: 'POST',
      }),
  });
}

export function useDeletePlatformBlogPost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/admin/platform/blog/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: PLATFORM_BLOG_KEY }),
  });
}

/** Sube la portada de una entrada directo al bucket público y la fija. */
export function useUploadPlatformBlogCover() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, file, fileName }: { id: string; file: File; fileName?: string }) => {
      const up = await adminApiFetch<BlogCoverUploadResponseDto>(
        `/admin/platform/blog/${id}/cover-upload-url`,
        {
          method: 'POST',
          json: {
            mimeType: file.type,
            sizeBytes: file.size,
            fileName: fileName || file.name.replace(/\.[^.]+$/, ''),
          },
        },
      );
      const put = await fetch(up.uploadUrl, {
        method: 'PUT',
        headers: up.requiredHeaders,
        body: file,
      });
      if (!put.ok) throw new Error('No se pudo subir la imagen');
      return adminApiFetch<PlatformBlogPostDto>(`/admin/platform/blog/${id}/cover`, {
        method: 'PUT',
        json: { coverImageKey: up.key },
      });
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: PLATFORM_BLOG_KEY }),
  });
}

export function useRemovePlatformBlogCover() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<PlatformBlogPostDto>(`/admin/platform/blog/${id}/cover`, {
        method: 'PUT',
        json: { coverImageKey: null },
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: PLATFORM_BLOG_KEY }),
  });
}

/** Sube una imagen del texto de una entrada (reducida en el navegador) y da su dirección. */
export function useUploadPlatformBlogImage() {
  return useMutation({
    mutationFn: async (input: File): Promise<string> => {
      const file = await compressImage(input);
      const up = await adminApiFetch<BlogCoverUploadResponseDto>(
        '/admin/platform/blog/images/upload-url',
        {
          method: 'POST',
          json: { mimeType: file.type, sizeBytes: file.size, fileName: input.name },
        },
      );
      const put = await fetch(up.uploadUrl, {
        method: 'PUT',
        headers: up.requiredHeaders,
        body: file,
      });
      if (!put.ok) throw new Error('No se pudo subir la imagen');
      const res = await adminApiFetch<BlogImageDto>('/admin/platform/blog/images/confirm', {
        method: 'POST',
        json: { key: up.key },
      });
      return res.url;
    },
  });
}

const PLATFORM_BLOG_SETTINGS_KEY = [...PLATFORM_BLOG_KEY, 'settings'] as const;

/** Tarjeta del final de las entradas y barra fija del móvil del blog de trasteros.pro. */
export function usePlatformBlogSettings() {
  return useQuery({
    queryKey: PLATFORM_BLOG_SETTINGS_KEY,
    queryFn: () => adminApiFetch<PlatformBlogSettings>('/admin/platform/blog/settings'),
  });
}

export function useSavePlatformBlogSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: PlatformBlogSettings) =>
      adminApiFetch<PlatformBlogSettings>('/admin/platform/blog/settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(PLATFORM_BLOG_SETTINGS_KEY, data),
  });
}

/** Clics, formularios y altas de cada entrada en los últimos 30 o 90 días. */
export function usePlatformBlogStats(days: 30 | 90) {
  return useQuery({
    queryKey: [...PLATFORM_BLOG_KEY, 'stats', days] as const,
    queryFn: () => adminApiFetch<PlatformBlogStatsDto>(`/admin/platform/blog/stats?days=${days}`),
  });
}

/** Lo que dice Google de cada entrada (datos de Search Console ya descargados). */
export function usePlatformBlogSearchStats(days: 30 | 90) {
  return useQuery({
    queryKey: [...PLATFORM_BLOG_KEY, 'search-stats', days] as const,
    queryFn: () =>
      adminApiFetch<PlatformBlogSearchStatsDto>(`/admin/platform/blog/search-stats?days=${days}`),
  });
}

/** Direcciones de entradas y casos, para avisar de enlaces rotos al escribir. */
export function usePlatformBlogLinkTargets() {
  return useQuery({
    queryKey: [...PLATFORM_BLOG_KEY, 'link-targets'] as const,
    queryFn: () => adminApiFetch<PlatformBlogLinkTargetsDto>('/admin/platform/blog/link-targets'),
  });
}

export function usePlatformBlogVersions(postId: string) {
  return useQuery({
    queryKey: [...PLATFORM_BLOG_KEY, 'versions', postId] as const,
    queryFn: () =>
      adminApiFetch<PlatformBlogVersionSummaryDto[]>(`/admin/platform/blog/${postId}/versions`),
    // Cada guardado añade una: al abrir se pide de nuevo.
    staleTime: 0,
  });
}

export function usePlatformBlogVersion(postId: string, versionId: string | null) {
  return useQuery({
    queryKey: [...PLATFORM_BLOG_KEY, 'versions', postId, versionId] as const,
    queryFn: () =>
      adminApiFetch<PlatformBlogVersionDto>(`/admin/platform/blog/${postId}/versions/${versionId}`),
    enabled: Boolean(versionId),
  });
}

export function useRestorePlatformBlogVersion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { postId: string; versionId: string; expectedUpdatedAt: string }) =>
      adminApiFetch<PlatformBlogPostDto>(
        `/admin/platform/blog/${v.postId}/versions/${v.versionId}/restore`,
        { method: 'POST', json: { expectedUpdatedAt: v.expectedUpdatedAt } },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: PLATFORM_BLOG_KEY }),
  });
}

/** Indexación en Google de un tenant (decisión y modo guardado). */
export function useAdminTenantWebIndexing(id: string | undefined) {
  return useQuery({
    queryKey: ['admin', 'tenants', id, 'web-indexing'] as const,
    queryFn: () => adminApiFetch<AdminTenantWebIndexingDto>(`/admin/web-indexing/tenants/${id}`),
    enabled: Boolean(id),
  });
}

/** Cambia el modo de indexación (solo super admin). */
export function useSetWebIndexing(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (mode: WebIndexingMode) =>
      adminApiFetch<AdminTenantWebIndexingDto>(`/admin/web-indexing/tenants/${id}`, {
        method: 'PUT',
        json: { mode },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'tenants', id, 'web-indexing'] });
      qc.invalidateQueries({ queryKey: ['admin', 'web-indexing', 'preview'] });
    },
  });
}

/** Página de ciudad propia con un solo local (SEO web D1). Solo super admin. */
export function useSetCityPageSingleFacility(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) =>
      adminApiFetch<AdminTenantWebIndexingDto>(`/admin/web-indexing/tenants/${id}/city-page`, {
        method: 'PUT',
        json: { enabled },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin', 'tenants', id, 'web-indexing'] });
      qc.invalidateQueries({ queryKey: ['admin', 'web-indexing', 'preview'] });
    },
  });
}

/** Lista previa de la indexación de todos los tenants (solo lectura). */
export function useAdminWebIndexingPreview(enabled = true) {
  return useQuery({
    queryKey: ['admin', 'web-indexing', 'preview'] as const,
    queryFn: () => adminApiFetch<AdminWebIndexingPreviewDto>('/admin/web-indexing/preview'),
    enabled,
    staleTime: 30_000,
  });
}
