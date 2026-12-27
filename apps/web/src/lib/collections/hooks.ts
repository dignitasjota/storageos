import {
  CASE_FILE_MIME_TYPES,
  type CancelCaseInput,
  type CollectionsSettingsResponse,
  type CollectionsSummaryDto,
  type CompleteDisposalInput,
  type DelinquencyCaseDetailDto,
  type DelinquencyCaseDto,
  type DelinquencyCaseStatus,
  type DelinquencyRequirementPdfDto,
  type MoveGoodsInput,
  type NoticeReceivedInput,
  type OpenCaseInput,
  type OverlockCaseInput,
  type RegisterCaseFileInput,
  type RequestCaseFileUploadInput,
  type ResolveContractInput,
  type SendNoticeInput,
  type StartDisposalInput,
  type UpdateCollectionsSettingsInput,
  type ApprovePickupInput,
  type CaseChargeInput,
  type CustodyActInput,
  type DunningSettingsDto,
  type DunningSettingsInput,
} from '@storageos/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';
import { useHeaderFacilityId } from '../facilities/store';
import { toAcceptedImage } from '../images/compress';

import { uploadToStorage, type PresignedUpload } from '@/lib/upload';

const key = ['collections'] as const;

export function useCollectionsCases(status?: DelinquencyCaseStatus) {
  const facilityId = useHeaderFacilityId();
  const qs = new URLSearchParams({
    ...(status ? { status } : {}),
    ...(facilityId ? { facilityId } : {}),
  }).toString();
  return useQuery({
    queryKey: [...key, 'list', status ?? 'all', facilityId ?? 'all'] as const,
    queryFn: () => apiFetch<DelinquencyCaseDto[]>(`/collections${qs ? `?${qs}` : ''}`),
  });
}

/** Vista rápida de expedientes abiertos (card del Resumen). */
export function useCollectionsSummary(enabled: boolean, facilityId?: string) {
  const qs = facilityId ? `?facilityId=${facilityId}` : '';
  return useQuery({
    queryKey: [...key, 'summary', facilityId ?? null] as const,
    queryFn: () => apiFetch<CollectionsSummaryDto>(`/collections/summary${qs}`),
    enabled,
  });
}

export function useCollectionsCase(id: string) {
  return useQuery({
    queryKey: [...key, 'detail', id] as const,
    queryFn: () => apiFetch<DelinquencyCaseDetailDto>(`/collections/${id}`),
    enabled: Boolean(id),
  });
}

/** Expediente de impago abierto de un contrato (para el badge de overlock). */
export function useContractDelinquencyCase(contractId: string, enabled: boolean) {
  return useQuery({
    queryKey: [...key, 'by-contract', contractId] as const,
    queryFn: () =>
      apiFetch<{ case: DelinquencyCaseDto | null }>(`/collections/by-contract/${contractId}`),
    enabled: enabled && Boolean(contractId),
  });
}

export function useCollectionsSettings(enabled = true) {
  return useQuery({
    queryKey: [...key, 'settings'] as const,
    queryFn: () => apiFetch<CollectionsSettingsResponse>('/collections/settings'),
    enabled,
  });
}

export function useUpdateCollectionsSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateCollectionsSettingsInput) =>
      apiFetch<CollectionsSettingsResponse>('/collections/settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [...key, 'settings'] }),
  });
}

export function useOpenCase() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: OpenCaseInput) =>
      apiFetch<DelinquencyCaseDto>('/collections', { method: 'POST', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });
}

/** Acciones de la máquina de estados sobre un expediente. */
type CaseActionBody =
  | { action: 'overlock'; input: OverlockCaseInput }
  | { action: 'notice'; input: SendNoticeInput }
  | { action: 'notice-received'; input: NoticeReceivedInput }
  | { action: 'resolution-pending'; input?: undefined }
  | { action: 'resolve-contract'; input: ResolveContractInput }
  | { action: 'move-goods'; input: MoveGoodsInput }
  | { action: 'disposal'; input: StartDisposalInput }
  | { action: 'complete-disposal'; input: CompleteDisposalInput }
  | { action: 'cancel'; input: CancelCaseInput }
  | { action: 'note'; input: { note: string } };

export function useCaseAction(caseId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CaseActionBody) =>
      apiFetch(`/collections/${caseId}/${body.action}`, {
        method: 'POST',
        json: body.input ?? {},
      }),
    onSuccess: (_data, body) => {
      void qc.invalidateQueries({ queryKey: key });
      // Resolver el contrato lo termina y bloquea el trastero; el traslado lo libera.
      if (body.action === 'resolve-contract' || body.action === 'move-goods') {
        void qc.invalidateQueries({ queryKey: ['contracts'] });
        void qc.invalidateQueries({ queryKey: ['units'] });
      }
    },
  });
}

/** Genera el requerimiento fehaciente (PDF) y refresca las evidencias del caso. */
export function useGenerateRequirementPdf(caseId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (noticeDays?: number) =>
      apiFetch<DelinquencyRequirementPdfDto>(`/collections/${caseId}/requirement-pdf`, {
        method: 'POST',
        json: noticeDays ? { noticeDays } : {},
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [...key, 'detail', caseId] }),
  });
}

/** Sube una evidencia (presigned PUT) y la registra. */
export function useUploadCaseFile(caseId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      file: original,
      kind,
    }: {
      file: File;
      kind: RequestCaseFileUploadInput['kind'];
    }) => {
      // Las fotos del móvil (HEIC del iPhone) se pasan a JPEG antes de subirlas.
      const file = await toAcceptedImage(original, CASE_FILE_MIME_TYPES);
      const contentType = CASE_FILE_MIME_TYPES.find((mime) => mime === file.type);
      if (!contentType) {
        throw new Error('unsupported_file_type');
      }
      const presign = await apiFetch<PresignedUpload & { objectKey: string }>(
        `/collections/${caseId}/files/upload-url`,
        { method: 'POST', json: { kind, contentType } },
      );
      const put = await uploadToStorage(presign, file);
      if (!put.ok) throw new Error('upload_failed');
      const body: RegisterCaseFileInput = {
        kind,
        objectKey: presign.objectKey,
        contentType,
      };
      await apiFetch(`/collections/${caseId}/files`, { method: 'POST', json: body });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: [...key, 'detail', caseId] }),
  });
}

/** Lo que rodea al expediente: candado, sobrante, gastos y citas de retirada. */
type CaseExtraBody =
  | { action: 'remove-overlock'; input: { notes?: string } }
  | { action: 'surplus-returned'; input: { notes?: string } }
  | { action: 'charges'; input: CaseChargeInput }
  | { action: `pickups/${string}/approve`; input: ApprovePickupInput }
  | { action: `pickups/${string}/reject`; input: { reason: string } }
  | { action: `pickups/${string}/done`; input?: undefined };

export function useCaseExtra(caseId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CaseExtraBody) =>
      apiFetch<{ invoiceId?: string; invoiceNumber?: string } | undefined>(
        `/collections/${caseId}/${body.action}`,
        { method: 'POST', json: body.input ?? {} },
      ),
    onSuccess: (_data, body) => {
      void qc.invalidateQueries({ queryKey: key });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      if (body.action === 'charges') void qc.invalidateQueries({ queryKey: ['invoices'] });
    },
  });
}

/** Documentos del expediente en PDF; quedan en las evidencias. */
export function useCaseDocument(caseId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (
      body:
        | { kind: 'custody-act-pdf'; input: CustodyActInput }
        | { kind: 'dossier-pdf' | 'monitorio-pdf'; input?: undefined },
    ) =>
      apiFetch<{ url: string }>(`/collections/${caseId}/${body.kind}`, {
        method: 'POST',
        json: body.input ?? {},
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [...key, 'detail', caseId] }),
  });
}

const dunningKey = ['dunning', 'settings'] as const;

export function useDunningSettings(enabled = true) {
  return useQuery({
    queryKey: dunningKey,
    queryFn: () => apiFetch<DunningSettingsDto>('/dunning/settings'),
    enabled,
  });
}

export function useUpdateDunningSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: DunningSettingsInput) =>
      apiFetch<DunningSettingsDto>('/dunning/settings', { method: 'PUT', json: input }),
    onSuccess: (data) => {
      qc.setQueryData(dunningKey, data);
      // El recargo y el corte también se ven en sus pantallas de ajustes.
      void qc.invalidateQueries({ queryKey: ['settings'] });
      void qc.invalidateQueries({ queryKey: [...key, 'settings'] });
    },
  });
}
