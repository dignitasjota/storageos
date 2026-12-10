import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  AdminBroadcastResultDto,
  AdminPlatformBannerDto,
  AdminSavedViewDto,
  AnnouncementAudienceDto,
  AnnouncementPreviewDto,
  AnnouncementRecipientFilter,
  AnnouncementRecipientsPageDto,
  AnnouncementSegment,
  AnnouncementTestSendInput,
  AnnouncementTestSendResultDto,
  LifecycleEmailPreviewDto,
  LifecycleEmailVersionDto,
  LifecycleMapDto,
  LifecycleEmailTemplateDto,
  PreviewLifecycleEmailInput,
  TenantLifecycleRunResultDto,
  TenantLifecycleSettingsDto,
  UpdateTenantLifecycleSettingsInput,
  NpsSurveyDetailDto,
  NpsSurveyDto,
  PlatformAnnouncementDto,
  PlatformAnnouncementPageDto,
  PlatformEmailBodyDto,
  PlatformEmailProblemDto,
  PlatformEmailStatsDto,
  SavePlatformAnnouncementInput,
  UpdateLifecycleEmailInput,
  SubscriptionPlanDto,
  UpsertPlatformBannerInput,
  CreateNpsSurveyInput,
  UpdateNpsSurveySettingsInput,
} from '@storageos/shared';

// ── Anuncios ────────────────────────────────────────────────────────────────

const announcementsKey = ['admin', 'announcements'] as const;

export function useAnnouncementsHistory(
  filters: { search?: string; status?: string; origin?: 'campaign' | 'direct' } = {},
) {
  return useInfiniteQuery({
    queryKey: [...announcementsKey, 'history', filters],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams();
      if (pageParam) qs.set('cursor', pageParam);
      if (filters.search?.trim()) qs.set('search', filters.search.trim());
      if (filters.status) qs.set('status', filters.status);
      if (filters.origin) qs.set('origin', filters.origin);
      const q = qs.toString();
      return adminApiFetch<PlatformAnnouncementPageDto>(
        `/admin/announcements/history${q ? `?${q}` : ''}`,
      );
    },
    getNextPageParam: (last) => last.nextCursor,
    // Mientras alguno se envía (o le quedan correos en la cola), se refresca.
    refetchInterval: (q) =>
      q.state.data?.pages.some((p) =>
        p.items.some((a) => a.status === 'sending' || (a.status === 'sent' && a.pending > 0)),
      )
        ? 15_000
        : false,
  });
}

export function useAnnouncementPreview(
  segment: AnnouncementSegment,
  commercial: boolean,
  enabled = true,
  payingOnly = false,
) {
  return useQuery({
    queryKey: [...announcementsKey, 'preview', segment, commercial, payingOnly],
    queryFn: () =>
      adminApiFetch<AnnouncementPreviewDto>('/admin/announcements/preview', {
        method: 'POST',
        json: { segment, commercial, ...(payingOnly ? { payingOnly } : {}) },
      }),
    enabled,
    placeholderData: (prev) => prev,
  });
}

/** «Ver a quién»: la lista completa del público (se pide al abrir el diálogo). */
export function useAnnouncementAudience(
  segment: AnnouncementSegment,
  commercial: boolean,
  enabled: boolean,
  payingOnly = false,
) {
  return useQuery({
    queryKey: [...announcementsKey, 'audience', segment, commercial, payingOnly],
    queryFn: () =>
      adminApiFetch<AnnouncementAudienceDto>('/admin/announcements/audience', {
        method: 'POST',
        json: { segment, commercial, ...(payingOnly ? { payingOnly } : {}) },
      }),
    enabled,
  });
}

/** «Enviarme una prueba». */
export function useAnnouncementTestSend() {
  return useMutation({
    mutationFn: (input: AnnouncementTestSendInput) =>
      adminApiFetch<AnnouncementTestSendResultDto>('/admin/announcements/test-send', {
        method: 'POST',
        json: input,
      }),
  });
}

/** Destinatarios de un anuncio enviado (por páginas, con filtro y búsqueda). */
export function useAnnouncementRecipients(
  id: string | null,
  filters: { filter: AnnouncementRecipientFilter; search: string },
) {
  return useInfiniteQuery({
    queryKey: [...announcementsKey, 'recipients', id, filters],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams();
      if (pageParam) qs.set('cursor', pageParam);
      if (filters.filter !== 'all') qs.set('filter', filters.filter);
      if (filters.search.trim()) qs.set('search', filters.search.trim());
      const q = qs.toString();
      return adminApiFetch<AnnouncementRecipientsPageDto>(
        `/admin/announcements/${id}/recipients${q ? `?${q}` : ''}`,
      );
    },
    getNextPageParam: (last) => last.nextCursor,
    enabled: !!id,
    // Mientras quedan en cola, se refresca.
    refetchInterval: (q) => ((q.state.data?.pages[0]?.counts.pending ?? 0) > 0 ? 15_000 : false),
  });
}

export function useSaveAnnouncement() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: SavePlatformAnnouncementInput }) =>
      adminApiFetch<PlatformAnnouncementDto>(
        id ? `/admin/announcements/${id}` : '/admin/announcements/drafts',
        { method: id ? 'PUT' : 'POST', json: input },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: announcementsKey }),
  });
}

export function useAnnouncementAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      action,
      scheduledFor = null,
    }: {
      id: string;
      action:
        | 'send'
        | 'cancel'
        | 'unschedule'
        | 'duplicate'
        | 'resend-missing'
        | 'resume'
        | 'delete';
      scheduledFor?: string | null;
    }) =>
      action === 'delete'
        ? adminApiFetch<null>(`/admin/announcements/${id}`, { method: 'DELETE' })
        : adminApiFetch<PlatformAnnouncementDto | AdminBroadcastResultDto | null>(
            `/admin/announcements/${id}/${action}`,
            { method: 'POST', json: action === 'send' ? { scheduledFor } : {} },
          ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: announcementsKey }),
  });
}

// Segmentos guardados (vistas guardadas de la página «announcements»).
export function useSavedSegments() {
  return useQuery({
    queryKey: ['admin', 'saved-views', 'announcements'],
    queryFn: () => adminApiFetch<AdminSavedViewDto[]>('/admin/saved-views?page=announcements'),
  });
}

export function useSaveSegment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, segment }: { name: string; segment: AnnouncementSegment }) =>
      adminApiFetch<AdminSavedViewDto>('/admin/saved-views', {
        method: 'POST',
        json: { page: 'announcements', name, filters: segment },
      }),
    onSuccess: () =>
      void qc.invalidateQueries({ queryKey: ['admin', 'saved-views', 'announcements'] }),
  });
}

export function useDeleteSegment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/admin/saved-views/${id}`, { method: 'DELETE' }),
    onSuccess: () =>
      void qc.invalidateQueries({ queryKey: ['admin', 'saved-views', 'announcements'] }),
  });
}

// ── Banners ─────────────────────────────────────────────────────────────────

const bannersKey = ['admin', 'platform', 'banners'] as const;

export function useAdminBanners() {
  return useQuery({
    queryKey: bannersKey,
    queryFn: () => adminApiFetch<AdminPlatformBannerDto[]>('/admin/platform/banners'),
  });
}

export function useSaveBanner() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: UpsertPlatformBannerInput }) =>
      adminApiFetch<AdminPlatformBannerDto>(
        id ? `/admin/platform/banners/${id}` : '/admin/platform/banners',
        { method: id ? 'PUT' : 'POST', json: input },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: bannersKey }),
  });
}

/** Todos los planes (también los desactivados): un banner puede conservar uno antiguo. */
export function useBannerPlans() {
  return useQuery({
    queryKey: ['admin', 'subscription-plans', 'all'] as const,
    queryFn: () => adminApiFetch<SubscriptionPlanDto[]>('/subscription-plans/admin'),
    staleTime: 5 * 60_000,
  });
}

export function useDeleteBanner() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/admin/platform/banners/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: bannersKey }),
  });
}

// ── Correos enviados ────────────────────────────────────────────────────────

export function useEmailStats(weeks = 8) {
  return useQuery({
    queryKey: ['admin', 'email-log', 'stats', weeks],
    queryFn: () => adminApiFetch<PlatformEmailStatsDto>(`/admin/email-log/stats?weeks=${weeks}`),
  });
}

export function useEmailProblems(enabled = true) {
  return useQuery({
    queryKey: ['admin', 'email-log', 'problems'],
    queryFn: () => adminApiFetch<PlatformEmailProblemDto[]>('/admin/email-log/problems'),
    enabled,
  });
}

export function useEmailBody(id: string | null) {
  return useQuery({
    queryKey: ['admin', 'email-log', 'body', id],
    queryFn: () => adminApiFetch<PlatformEmailBodyDto>(`/admin/email-log/${id}/body`),
    enabled: !!id,
  });
}

export function useResendEmail() {
  const qc = useQueryClient();
  return useMutation({
    // A la misma dirección o a otra (`to`: la corregida de una errata).
    mutationFn: (args: string | { id: string; to?: string }) => {
      const { id, to } = typeof args === 'string' ? { id: args, to: undefined } : args;
      return adminApiFetch<{
        suppressed: string | null;
        recipient: string;
        resentId: string | null;
      }>(`/admin/email-log/${id}/resend`, {
        method: 'POST',
        json: to ? { to } : {},
      });
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'email-log'] }),
  });
}

// ── Correos automáticos ─────────────────────────────────────────────────────

export function useLifecycleTemplates() {
  return useQuery({
    queryKey: ['admin', 'email-templates'],
    queryFn: () => adminApiFetch<LifecycleEmailTemplateDto[]>('/admin/email-templates'),
  });
}

export function useSaveLifecycleTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ code, input }: { code: string; input: UpdateLifecycleEmailInput | null }) =>
      adminApiFetch<LifecycleEmailTemplateDto[]>(`/admin/email-templates/${code}`, {
        method: input ? 'PUT' : 'DELETE',
        ...(input ? { json: input } : {}),
      }),
    onSuccess: (data, v) => {
      qc.setQueryData(['admin', 'email-templates'], data);
      void qc.invalidateQueries({ queryKey: ['admin', 'email-templates', 'versions', v.code] });
    },
  });
}

/** Vista previa fiel al envío (la hace el servidor con el mismo render que el correo). */
export function useLifecyclePreview() {
  return useMutation({
    mutationFn: ({ code, input }: { code: string; input: PreviewLifecycleEmailInput }) =>
      adminApiFetch<LifecycleEmailPreviewDto>(`/admin/email-templates/${code}/preview`, {
        method: 'POST',
        json: input,
      }),
  });
}

/** Mapa de lo que la plataforma manda sola a los tenants. */
export function useLifecycleMap() {
  return useQuery({
    queryKey: ['admin', 'email-templates', 'map'] as const,
    queryFn: () => adminApiFetch<LifecycleMapDto>('/admin/email-templates/map'),
  });
}

/** «Enviarme una prueba» de un correo automático. */
export function useLifecycleTestSend() {
  return useMutation({
    mutationFn: ({ code, input }: { code: string; input: PreviewLifecycleEmailInput }) =>
      adminApiFetch<{ to: string }>(`/admin/email-templates/${code}/test-send`, {
        method: 'POST',
        json: input,
      }),
  });
}

export function useLifecycleVersions(code: string) {
  return useQuery({
    queryKey: ['admin', 'email-templates', 'versions', code] as const,
    queryFn: () =>
      adminApiFetch<LifecycleEmailVersionDto[]>(`/admin/email-templates/${code}/versions`),
  });
}

export function useRestoreLifecycleVersion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ code, versionId }: { code: string; versionId: string }) =>
      adminApiFetch<LifecycleEmailTemplateDto[]>(
        `/admin/email-templates/${code}/versions/${versionId}/restore`,
        { method: 'POST' },
      ),
    onSuccess: (data, v) => {
      qc.setQueryData(['admin', 'email-templates'], data);
      void qc.invalidateQueries({ queryKey: ['admin', 'email-templates', 'versions', v.code] });
    },
  });
}

const lifecycleSettingsKey = ['admin', 'tenant-lifecycle', 'settings'] as const;

/** Qué correos automáticos salen (el interruptor general y uno por tipo). */
export function useLifecycleSettings() {
  return useQuery({
    queryKey: lifecycleSettingsKey,
    queryFn: () => adminApiFetch<TenantLifecycleSettingsDto>('/admin/tenant-lifecycle/settings'),
  });
}

export function useSaveLifecycleSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateTenantLifecycleSettingsInput) =>
      adminApiFetch<TenantLifecycleSettingsDto>('/admin/tenant-lifecycle/settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(lifecycleSettingsKey, data),
  });
}

/** Qué saldría ahora, sin enviar nada ni cambiar ninguna cuenta. */
export function usePreviewLifecycleRun() {
  return useMutation({
    mutationFn: () =>
      adminApiFetch<TenantLifecycleRunResultDto>('/admin/tenant-lifecycle/run/preview', {
        method: 'POST',
      }),
  });
}

export function useRunLifecycle() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<TenantLifecycleRunResultDto>('/admin/tenant-lifecycle/run', {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'tenants'] }),
  });
}

// ── Encuestas NPS ───────────────────────────────────────────────────────────

const npsKey = ['admin', 'nps'] as const;

export function useNpsSurveys() {
  return useQuery({
    queryKey: npsKey,
    queryFn: () => adminApiFetch<NpsSurveyDto[]>('/admin/nps-surveys'),
  });
}

export function useNpsSurvey(id: string | null) {
  return useQuery({
    queryKey: [...npsKey, id],
    queryFn: () => adminApiFetch<NpsSurveyDetailDto>(`/admin/nps-surveys/${id}`),
    enabled: !!id,
  });
}

export function useCreateNpsSurvey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateNpsSurveyInput) =>
      adminApiFetch<NpsSurveyDto>('/admin/nps-surveys', { method: 'POST', json: input }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: npsKey }),
  });
}

/** Cuántos correos saldrían de una encuesta (sin enviar). */
export function useNpsPreview() {
  return useMutation({
    mutationFn: (segment: AnnouncementSegment) =>
      adminApiFetch<AnnouncementPreviewDto>('/admin/nps-surveys/preview', {
        method: 'POST',
        json: { segment },
      }),
  });
}

export function useNpsAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'send' | 'close' | 'delete' }) =>
      action === 'delete'
        ? adminApiFetch<null>(`/admin/nps-surveys/${id}`, { method: 'DELETE' })
        : adminApiFetch<NpsSurveyDto | null>(`/admin/nps-surveys/${id}/${action}`, {
            method: 'POST',
            json: {},
          }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: npsKey }),
  });
}

/** Recordatorio y encuesta continua de una encuesta. */
export function useNpsSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: { id: string } & UpdateNpsSurveySettingsInput) =>
      adminApiFetch<NpsSurveyDto>(`/admin/nps-surveys/${id}/settings`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: npsKey }),
  });
}

/** Crea el seguimiento del tenant desde una respuesta de nota baja. */
export function useNpsFollowup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (responseId: string) =>
      adminApiFetch<{ id: string }>(`/admin/nps-surveys/answers/${responseId}/followup`, {
        method: 'POST',
        json: {},
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: npsKey });
      void qc.invalidateQueries({ queryKey: ['admin', 'followups'] });
    },
  });
}
