import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  AdminGatewayDto,
  AdminGatewaySupportOrderDto,
  CreateControllerDoorInput,
  CreateControllerInput,
  CreateGatewayInput,
  GatewayEnrolCodeDto,
  GatewayMaintenanceOpenResultDto,
  GatewayMaintenanceOverviewDto,
  MaintenanceSshKeyDto,
  GatewayReleaseChannel,
  GatewayReleaseDto,
  SupportOrderInput,
  UpdateControllerDoorInput,
  UpdateControllerInput,
  UpdateGatewayInput,
} from '@storageos/shared';

const key = (tenantId: string) => ['admin', 'tenants', tenantId, 'gateways'] as const;

/** Gateways de un tenant. Se refresca solo: aquí se ve si el equipo acaba de conectarse. */
export function useAdminGateways(tenantId: string) {
  return useQuery({
    queryKey: key(tenantId),
    queryFn: () => adminApiFetch<AdminGatewayDto[]>(`/admin/tenants/${tenantId}/gateways`),
    refetchInterval: 10_000,
  });
}

/** Todo lo que se cambia en un gateway. Cada ruta devuelve el gateway como queda. */
export function useGatewayActions(tenantId: string) {
  const qc = useQueryClient();
  const base = `/admin/tenants/${tenantId}/gateways`;
  const run = useMutation({
    mutationFn: ({ path, method, json }: { path: string; method: string; json?: unknown }) =>
      adminApiFetch<unknown>(`${base}${path}`, {
        method: method as 'POST',
        ...(json !== undefined ? { json } : {}),
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: key(tenantId) }),
  });
  const call = (method: string, path: string, json?: unknown) =>
    run.mutateAsync({ path, method, json });
  const controller = (g: string, c: string) => `/${g}/controllers/${c}`;
  return {
    isPending: run.isPending,
    create: (input: CreateGatewayInput) => call('POST', '', input) as Promise<GatewayEnrolCodeDto>,
    update: (id: string, input: UpdateGatewayInput) => call('PATCH', `/${id}`, input),
    renewCode: (id: string) => call('POST', `/${id}/enrol-code`) as Promise<GatewayEnrolCodeDto>,
    disconnect: (id: string) => call('POST', `/${id}/disconnect`),
    lost: (id: string) =>
      call('POST', `/${id}/lost`) as Promise<{
        changed: number;
        emailed: number;
        manual: string[];
        failed: number;
      }>,
    addController: (id: string, input: CreateControllerInput) =>
      call('POST', `/${id}/controllers`, input),
    updateController: (id: string, controllerId: string, input: UpdateControllerInput) =>
      call('PATCH', controller(id, controllerId), input),
    removeController: (id: string, controllerId: string, force: boolean) =>
      call('DELETE', `${controller(id, controllerId)}${force ? '?force=1' : ''}`),
    addDoor: (id: string, controllerId: string, input: CreateControllerDoorInput) =>
      call('POST', `${controller(id, controllerId)}/doors`, input),
    updateDoor: (
      id: string,
      controllerId: string,
      deviceId: string,
      input: UpdateControllerDoorInput,
    ) => call('PATCH', `${controller(id, controllerId)}/doors/${deviceId}`, input),
    removeDoor: (id: string, controllerId: string, deviceId: string) =>
      call('DELETE', `${controller(id, controllerId)}/doors/${deviceId}`),
  };
}
export type GatewayActions = ReturnType<typeof useGatewayActions>;

const releasesKey = ['admin', 'gateway-releases'] as const;

/** Versiones del programa del gateway que ha subido la CI de su repositorio. */
export function useGatewayReleases() {
  return useQuery({
    queryKey: releasesKey,
    queryFn: () => adminApiFetch<GatewayReleaseDto[]>('/admin/gateway-releases'),
  });
}

/** Publicar para pruebas o para todos, o retirar (`null`). */
export function usePublishGatewayRelease() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      channel,
      rolloutPercent,
    }: {
      id: string;
      channel: GatewayReleaseChannel | null;
      rolloutPercent?: number;
    }) =>
      adminApiFetch<GatewayReleaseDto>(`/admin/gateway-releases/${id}/publish`, {
        method: 'POST',
        json: { channel, ...(rolloutPercent ? { rolloutPercent } : {}) },
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: releasesKey }),
  });
}

/** Subir (o bajar) el porcentaje de gateways a los que se ofrece una versión. */
export function useSetGatewayRollout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, percent }: { id: string; percent: number }) =>
      adminApiFetch<GatewayReleaseDto>(`/admin/gateway-releases/${id}/rollout`, {
        method: 'POST',
        json: { percent },
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: releasesKey }),
  });
}

/** Parar o reanudar una versión. */
export function usePauseGatewayRelease() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, pause }: { id: string; pause: boolean }) =>
      adminApiFetch<GatewayReleaseDto>(
        `/admin/gateway-releases/${id}/${pause ? 'pause' : 'resume'}`,
        { method: 'POST' },
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: releasesKey }),
  });
}

// ── Mantenimiento a distancia ─────────────────────────────────────────────

const maintenanceKey = (tenantId: string, gatewayId: string) =>
  ['admin', 'tenants', tenantId, 'gateways', gatewayId, 'maintenance'] as const;

/** Sesión abierta e historial. Mientras hay una abierta se refresca a menudo. */
export function useGatewayMaintenance(tenantId: string, gatewayId: string) {
  return useQuery({
    queryKey: maintenanceKey(tenantId, gatewayId),
    queryFn: () =>
      adminApiFetch<GatewayMaintenanceOverviewDto>(
        `/admin/tenants/${tenantId}/gateways/${gatewayId}/maintenance`,
      ),
    refetchInterval: (q) => (q.state.data?.current ? 5_000 : 60_000),
  });
}

export function useOpenGatewayMaintenance(tenantId: string, gatewayId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { reason: string; durationMinutes: number; passwordOrCode: string }) =>
      adminApiFetch<GatewayMaintenanceOpenResultDto>(
        `/admin/tenants/${tenantId}/gateways/${gatewayId}/maintenance`,
        { method: 'POST', json: input },
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: maintenanceKey(tenantId, gatewayId) }),
  });
}

export function useCloseGatewayMaintenance(tenantId: string, gatewayId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string) =>
      adminApiFetch<void>(
        `/admin/tenants/${tenantId}/gateways/${gatewayId}/maintenance/${sessionId}/close`,
        { method: 'POST' },
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: maintenanceKey(tenantId, gatewayId) }),
  });
}

const sshKeyKey = ['admin', 'gateway-maintenance', 'ssh-key'] as const;

/** La clave SSH pública del super admin que ha entrado. */
export function useMaintenanceSshKey() {
  return useQuery({
    queryKey: sshKeyKey,
    queryFn: () => adminApiFetch<MaintenanceSshKeyDto>('/admin/gateway-maintenance/ssh-key'),
  });
}

export function useSetMaintenanceSshKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { sshPublicKey: string; passwordOrCode: string }) =>
      adminApiFetch<MaintenanceSshKeyDto>('/admin/gateway-maintenance/ssh-key', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(sshKeyKey, data),
  });
}

/** Órdenes de soporte del gateway (reiniciar, registros, pruebas); se refrescan mientras haya alguna viva. */
export function useGatewaySupportOrders(tenantId: string, gatewayId: string, enabled: boolean) {
  return useQuery({
    queryKey: [...key(tenantId), gatewayId, 'support'] as const,
    enabled,
    queryFn: () =>
      adminApiFetch<AdminGatewaySupportOrderDto[]>(
        `/admin/tenants/${tenantId}/gateways/${gatewayId}/support-orders`,
      ),
    refetchInterval: (query) =>
      query.state.data?.some((o) => o.status === 'pending' || o.status === 'delivered')
        ? 2_000
        : 15_000,
  });
}

/** Pedir una orden de soporte o aceptar un certificado nuevo. */
export function useGatewaySupportActions(tenantId: string, gatewayId: string) {
  const qc = useQueryClient();
  const base = `/admin/tenants/${tenantId}/gateways/${gatewayId}`;
  const refresh = () => qc.invalidateQueries({ queryKey: key(tenantId) });
  const request = useMutation({
    mutationFn: (input: SupportOrderInput) =>
      adminApiFetch<AdminGatewaySupportOrderDto>(`${base}/support`, {
        method: 'POST',
        json: input,
      }),
    onSettled: refresh,
  });
  const acceptCert = useMutation({
    mutationFn: ({ controllerId, fingerprint }: { controllerId: string; fingerprint: string }) =>
      adminApiFetch<AdminGatewaySupportOrderDto>(
        `${base}/controllers/${controllerId}/accept-cert`,
        { method: 'POST', json: { fingerprint } },
      ),
    onSettled: refresh,
  });
  return { request, acceptCert };
}
