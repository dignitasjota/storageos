import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

import { apiFetch } from '../auth/api';
import { useHeaderFacilityId } from '../facilities/store';

import type {
  CommissioningDto,
  CommissioningStepKey,
  AccessCodeDoorDto,
  AccessGatewayDto,
  NightPassListDto,
  AccessCredentialDto,
  AccessCredentialStatusValue,
  AccessCredentialWithSecretDto,
  AccessDeviceDto,
  AccessDeviceTypeValue,
  AccessDeviceWithKeyDto,
  AccessLogCameraDto,
  AccessLogDto,
  PendingAccessRevocationDto,
  CreateTemporaryAccessInput,
  CustomerAccessSummaryDto,
  TestDeviceConnectionInput,
  AccessMethodValue,
  AccessResultValue,
  CreateCredentialInput,
  CreateFacialCredentialInput,
  CreateDeviceInput,
  RotateCredentialInput,
  SuspendCredentialInput,
  UpdateCredentialInput,
  UpdateDeviceInput,
} from '@storageos/shared';

// ----------------- Keys -----------------
export const credentialsKey = (params?: Record<string, string | undefined>) =>
  ['access', 'credentials', params ?? {}] as const;
export const credentialKey = (id: string) => ['access', 'credentials', id] as const;
export const devicesKey = (params?: Record<string, string | undefined>) =>
  ['access', 'devices', params ?? {}] as const;
export const deviceKey = (id: string) => ['access', 'devices', id] as const;
export const accessLogsKey = (params?: Record<string, string | undefined>) =>
  ['access', 'logs', params ?? {}] as const;

function invalidateCredentials(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: ['access', 'credentials'] });
  void qc.invalidateQueries({ queryKey: ['access-credentials'] });
}

function toQuery(params?: Record<string, string | undefined>): string {
  if (!params) return '';
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v) qs.set(k, v);
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

// ============================================================================
// Credentials
// ============================================================================

export function useCredentials(params?: {
  status?: AccessCredentialStatusValue;
  customerId?: string;
  method?: AccessMethodValue;
}) {
  const flat: Record<string, string | undefined> = {
    status: params?.status,
    customerId: params?.customerId,
    method: params?.method,
  };
  return useQuery({
    queryKey: credentialsKey(flat),
    queryFn: () => apiFetch<AccessCredentialDto[]>(`/access/credentials${toQuery(flat)}`),
  });
}

export function useCredential(id: string | undefined) {
  return useQuery({
    queryKey: id ? credentialKey(id) : ['access', 'credentials', 'none'],
    queryFn: () => apiFetch<AccessCredentialDto>(`/access/credentials/${id}`),
    enabled: !!id,
  });
}

export function useCreateCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateCredentialInput) =>
      apiFetch<AccessCredentialWithSecretDto>('/access/credentials', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => invalidateCredentials(qc),
  });
}

export function useCreateFacialCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateFacialCredentialInput) =>
      apiFetch<AccessCredentialDto>('/access/credentials/face', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => invalidateCredentials(qc),
  });
}

export function useUpdateCredential(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateCredentialInput) =>
      apiFetch<AccessCredentialDto>(`/access/credentials/${id}`, {
        method: 'PATCH',
        json: input,
      }),
    onSuccess: () => invalidateCredentials(qc),
  });
}

export function useRotateCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: RotateCredentialInput }) =>
      apiFetch<AccessCredentialWithSecretDto>(`/access/credentials/${args.id}/rotate`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: () => invalidateCredentials(qc),
  });
}

export function useSuspendCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: SuspendCredentialInput }) =>
      apiFetch<AccessCredentialDto>(`/access/credentials/${args.id}/suspend`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: () => invalidateCredentials(qc),
  });
}

export function useResumeCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<AccessCredentialDto>(`/access/credentials/${id}/resume`, {
        method: 'POST',
      }),
    onSuccess: () => invalidateCredentials(qc),
  });
}

export function useRevokeCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<AccessCredentialDto>(`/access/credentials/${id}/revoke`, {
        method: 'POST',
      }),
    onSuccess: () => invalidateCredentials(qc),
  });
}

// ============================================================================
// Por inquilino y accesos temporales
// ============================================================================

export function useCustomerAccess(customerId: string) {
  return useQuery({
    queryKey: ['access', 'customer', customerId] as const,
    queryFn: () => apiFetch<CustomerAccessSummaryDto>(`/access/customers/${customerId}`),
  });
}

export function useCustomerAccessAction(customerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { action: 'suspend' | 'resume'; reason?: string }) =>
      apiFetch<{ changed: number }>(`/access/customers/${customerId}/${args.action}`, {
        method: 'POST',
        ...(args.reason ? { json: { reason: args.reason } } : {}),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['access', 'customer', customerId] });
      invalidateCredentials(qc);
    },
  });
}

export function useResendAccessCode(customerId: string) {
  return useMutation({
    mutationFn: () =>
      apiFetch<{ sentTo: string }>(`/access/customers/${customerId}/resend`, { method: 'POST' }),
  });
}

export function useTemporaryAccess() {
  const facilityId = useHeaderFacilityId();
  const flat = { facilityId };
  return useQuery({
    queryKey: ['access', 'credentials', 'temporary', flat] as const,
    queryFn: () => apiFetch<AccessCredentialDto[]>(`/access/temporary${toQuery(flat)}`),
  });
}

export function useCreateTemporaryAccess() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateTemporaryAccessInput) =>
      apiFetch<AccessCredentialWithSecretDto>('/access/temporary', { method: 'POST', json: input }),
    onSuccess: () => invalidateCredentials(qc),
  });
}

/** El gateway de cada local. Se refresca solo: los códigos tardan unos segundos. */
export function useAccessGateways(facilityId: string | undefined) {
  const flat = { facilityId };
  return useQuery({
    queryKey: ['access', 'devices', 'gateways', flat] as const,
    queryFn: () => apiFetch<AccessGatewayDto[]>(`/access/gateways${toQuery(flat)}`),
    refetchInterval: 15_000,
  });
}

export function useRetryGateway() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ retried: number }>(`/access/gateways/${id}/retry`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

/** «Quitar» una ficha que TrasterOS no conoce. */
export function useRemoveUnknownRef() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { controllerId: string; ref: string }) =>
      apiFetch<{ queued: boolean }>(
        `/access/controllers/${args.controllerId}/unknown-refs/remove`,
        {
          method: 'POST',
          json: { ref: args.ref },
        },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

/** «Resincronizar todo»: se vuelven a poner todos los códigos de la controladora. */
export function useResyncController() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (controllerId: string) =>
      apiFetch<{ removed: number }>(`/access/controllers/${controllerId}/resync`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

/** «Poner en hora» la controladora. */
export function useSetControllerClock() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (controllerId: string) =>
      apiFetch<{ id: string }>(`/access/controllers/${controllerId}/set-clock`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

/** «Usar esta»: la controladora pasa a la dirección donde el gateway la ha encontrado. */
export function useUseFoundAddress() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (controllerId: string) =>
      apiFetch<{ address: string }>(`/access/controllers/${controllerId}/use-found-address`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

/** «Levantar bloqueo»: repone el código si se quitó por PIN equivocados seguidos. */
export function useUnlockCredential() {
  return useMutation({
    mutationFn: (credentialId: string) =>
      apiFetch<{ queued: number }>(`/access/credentials/${credentialId}/unlock`, {
        method: 'POST',
      }),
  });
}

/** En qué puertas está ya un acceso. Mientras alguna espera, se vuelve a mirar. */
export function useCredentialDoors(id: string) {
  return useQuery({
    queryKey: ['access', 'credentials', 'doors', id] as const,
    queryFn: () => apiFetch<AccessCodeDoorDto[]>(`/access/credentials/${id}/doors`),
    refetchInterval: (query) =>
      query.state.data?.some((d) => d.state === 'waiting' || d.state === 'removing')
        ? 5_000
        : false,
  });
}

/** Accesos que no se pudieron quitar de una puerta y bloquean el realquiler. */
export function usePendingRevocations(unitId: string | undefined, enabled = true) {
  const flat = { unitId };
  return useQuery({
    queryKey: ['access', 'pending-revocations', flat] as const,
    queryFn: () =>
      apiFetch<PendingAccessRevocationDto[]>(`/access/pending-revocations${toQuery(flat)}`),
    enabled: !!unitId && enabled,
  });
}

export function useRetryRevocation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (syncId: string) =>
      apiFetch<{ removed: boolean }>(`/access/pending-revocations/${syncId}/retry`, {
        method: 'POST',
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['access', 'pending-revocations'] }),
  });
}

export function useResolveRevocation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { syncId: string; reason: string }) =>
      apiFetch<void>(`/access/pending-revocations/${args.syncId}/resolve`, {
        method: 'POST',
        json: { reason: args.reason },
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['access', 'pending-revocations'] }),
  });
}

export function useTestDeviceConnection() {
  return useMutation({
    mutationFn: (input: TestDeviceConnectionInput) =>
      apiFetch<{ supported: boolean; online: boolean; message?: string }>(
        '/access/devices/test-connection',
        { method: 'POST', json: input },
      ),
  });
}

/** La foto de cámara más cercana a un acceso. */
export function useAccessLogCamera(logId: string | null) {
  return useQuery({
    queryKey: ['access', 'logs', logId, 'camera'] as const,
    queryFn: () => apiFetch<AccessLogCameraDto | null>(`/access/logs/${logId}/camera`),
    enabled: !!logId,
  });
}

/** Todo el registro con estos filtros, hasta `max` filas (para el CSV). */
export async function fetchAllAccessLogs(
  params: Record<string, string | undefined>,
  max = 5000,
): Promise<AccessLogDto[]> {
  const rows: AccessLogDto[] = [];
  let before: string | undefined;
  while (rows.length < max) {
    const page = await apiFetch<AccessLogDto[]>(`/access/logs${toQuery({ ...params, before })}`);
    rows.push(...page);
    if (page.length < 200) break;
    before = page[page.length - 1]!.occurredAt;
  }
  return rows;
}

// ============================================================================
// Devices
// ============================================================================

export function useDevices(params?: { facilityId?: string; type?: AccessDeviceTypeValue }) {
  const flat: Record<string, string | undefined> = {
    facilityId: params?.facilityId,
    type: params?.type,
  };
  return useQuery({
    queryKey: devicesKey(flat),
    queryFn: () => apiFetch<AccessDeviceDto[]>(`/access/devices${toQuery(flat)}`),
  });
}

export function useDevice(id: string | undefined) {
  return useQuery({
    queryKey: id ? deviceKey(id) : ['access', 'devices', 'none'],
    queryFn: () => apiFetch<AccessDeviceDto>(`/access/devices/${id}`),
    enabled: !!id,
  });
}

export function useCreateDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateDeviceInput) =>
      apiFetch<AccessDeviceWithKeyDto>('/access/devices', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

export function useUpdateDevice(id: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateDeviceInput) =>
      apiFetch<AccessDeviceDto>(`/access/devices/${id}`, {
        method: 'PATCH',
        json: input,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

export function useRegenerateApiKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<AccessDeviceWithKeyDto>(`/access/devices/${id}/regenerate-api-key`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

export function useDeleteDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/access/devices/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

export function usePingDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ supported: boolean; online: boolean }>(`/access/devices/${id}/ping`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

/** Apertura remota disparada por el staff (server → controlador). */
export function useOpenDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ dispatched: boolean; message?: string }>(`/access/devices/${id}/open`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

/** Cierre remoto / lockdown disparado por el staff. */
export function useCloseDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ dispatched: boolean; message?: string }>(`/access/devices/${id}/close`, {
        method: 'POST',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['access', 'devices'] }),
  });
}

// ============================================================================
// Access logs
// ============================================================================

export function useAccessLogs(params?: {
  customerId?: string;
  deviceId?: string;
  result?: AccessResultValue;
  from?: string;
  to?: string;
}) {
  const facilityId = useHeaderFacilityId();
  const flat: Record<string, string | undefined> = {
    facilityId,
    customerId: params?.customerId,
    deviceId: params?.deviceId,
    result: params?.result,
    from: params?.from,
    to: params?.to,
  };
  return useQuery({
    queryKey: accessLogsKey(flat),
    queryFn: () => apiFetch<AccessLogDto[]>(`/access/logs${toQuery(flat)}`),
  });
}

/** Registro de accesos por páginas de 200 (las más recientes primero). */
export function useAccessLogPages(params?: {
  customerId?: string;
  deviceId?: string;
  result?: AccessResultValue;
  from?: string;
  to?: string;
}) {
  const facilityId = useHeaderFacilityId();
  const flat: Record<string, string | undefined> = {
    facilityId,
    customerId: params?.customerId,
    deviceId: params?.deviceId,
    result: params?.result,
    from: params?.from,
    to: params?.to,
  };
  return useInfiniteQuery({
    queryKey: [...accessLogsKey(flat), 'pages'] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      apiFetch<AccessLogDto[]>(
        `/access/logs${toQuery({ ...flat, ...(pageParam ? { before: pageParam } : {}) })}`,
      ),
    getNextPageParam: (last) =>
      last.length >= 200 ? last[last.length - 1]!.occurredAt : undefined,
  });
}

/** Pases nocturnos del tenant + ingresos (subpágina de accesos). */
export function useNightPasses() {
  const facilityId = useHeaderFacilityId();
  const flat = { facilityId };
  return useQuery({
    queryKey: ['access', 'night-passes', flat] as const,
    queryFn: () => apiFetch<NightPassListDto>(`/access/credentials/night-passes${toQuery(flat)}`),
  });
}

// ── Puesta en marcha de un centro ────────────────────────────────────────

const commissioningKey = (gatewayId: string) => ['access', 'commissioning', gatewayId] as const;

/** Estado en vivo del asistente: se repregunta cada 3 s mientras esté abierto. */
export function useCommissioning(gatewayId: string | null) {
  return useQuery({
    queryKey: commissioningKey(gatewayId ?? 'none'),
    enabled: !!gatewayId,
    queryFn: () => apiFetch<CommissioningDto>(`/access/gateways/${gatewayId}/commissioning`),
    refetchInterval: 3000,
    refetchIntervalInBackground: false,
  });
}

export function useCommissioningActions(gatewayId: string) {
  const qc = useQueryClient();
  const base = `/access/gateways/${gatewayId}/commissioning`;
  const done = (data: CommissioningDto) => {
    qc.setQueryData(commissioningKey(gatewayId), data);
    void qc.invalidateQueries({ queryKey: ['access', 'devices'] });
  };
  const call = (path: string, json: object = {}) =>
    apiFetch<CommissioningDto>(`${base}${path}`, { method: 'POST', json });
  return {
    start: useMutation({
      mutationFn: (deviceId?: string) => call('/start', deviceId ? { deviceId } : {}),
      onSuccess: done,
    }),
    run: useMutation({
      mutationFn: (step: CommissioningStepKey) => call(`/steps/${step}/run`),
      onSuccess: done,
    }),
    confirmEntry: useMutation({ mutationFn: () => call('/confirm-entry'), onSuccess: done }),
    complete: useMutation({ mutationFn: () => call('/complete'), onSuccess: done }),
  };
}
