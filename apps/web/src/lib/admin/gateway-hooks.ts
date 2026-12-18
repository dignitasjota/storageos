import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  AdminGatewayDto,
  CreateControllerDoorInput,
  CreateControllerInput,
  CreateGatewayInput,
  GatewayEnrolCodeDto,
  GatewayReleaseChannel,
  GatewayReleaseDto,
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
    mutationFn: ({ id, channel }: { id: string; channel: GatewayReleaseChannel | null }) =>
      adminApiFetch<GatewayReleaseDto>(`/admin/gateway-releases/${id}/publish`, {
        method: 'POST',
        json: { channel },
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: releasesKey }),
  });
}
