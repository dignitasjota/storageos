import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { apiFetch } from '../auth/api';
import { liveRefetchInterval } from '../realtime/store';

import type {
  CustomerDuplicateDto,
  SetCustomerBillToInput,
  BulkSignatureResultDto,
  ContractAccountDto,
  ContractMoveOutDto,
  GeneralTermsToAcceptDto,
  LegalDocVersionDto,
  PreOpeningCancelPreviewDto,
  ContractWithdrawalDto,
  CustomerExtrasDto,
  CustomerAccountDto,
  CustomerOverviewDto,
  ActivateImportedContractsInput,
  ActivateImportedContractsResultDto,
  UpdateDepositRegistryInput,
  AddContractNoteInput,
  CancelContractInput,
  RequestContractEndInput,
  CancelReservationInput,
  ChangeContractPriceInput,
  ContractDto,
  ContractEventDto,
  ContractSignatureDto,
  ContractAnnexDto,
  ContractAnnexSentDto,
  ContractSigningRecordDto,
  CreateContractAnnexInput,
  ConvertReservationInput,
  CreateContractInput,
  RequestSignatureResultDto,
  RenewContractInput,
  ChangeUnitInput,
  SettleDepositInput,
  CollectDepositInput,
  SignContractInput,
  SignedDownloadDto,
  InspectionPhotoDto,
  InspectionPhotoUploadDto,
  CreateCustomerInput,
  CreateCustomerInteractionInput,
  CreateReservationInput,
  CustomerDocumentDto,
  CustomerDocumentUploadDto,
  CustomerDto,
  CustomerEmailStatusDto,
  CustomerInteractionDto,
  MessageAttachmentInput,
  MessageAttachmentUploadDto,
  CustomerMessageDto,
  CustomerUnreadSummaryDto,
  PortalMagicLinkDto,
  RegisterCustomerDocumentInput,
  RequestCustomerDocumentUploadInput,
  ReservationDto,
  SetKycVerifiedInput,
  UpdateContractInput,
  UpdateCustomerInput,
  ClearEmailBlockResultDto,
} from '@storageos/shared';

import { uploadToStorage } from '@/lib/upload';

export const customersKey = (search?: string) =>
  search ? (['customers', { search }] as const) : (['customers'] as const);
export const customerKey = (id: string) => ['customers', id] as const;
export const customerDocsKey = (id: string) => ['customers', id, 'documents'] as const;
export const contractsKey = (filters?: Record<string, string | undefined>) =>
  ['contracts', filters ?? {}] as const;
export const contractKey = (id: string) => ['contracts', id] as const;
export const contractEventsKey = (id: string) => ['contracts', id, 'events'] as const;
export const reservationsKey = (filters?: Record<string, string | undefined>) =>
  ['reservations', filters ?? {}] as const;
export const reservationKey = (id: string) => ['reservations', id] as const;

// ============================================================================
// Customers
// ============================================================================

export function useCustomers(search?: string) {
  return useQuery({
    queryKey: customersKey(search),
    queryFn: () =>
      apiFetch<CustomerDto[]>(`/customers${search ? `?search=${encodeURIComponent(search)}` : ''}`),
    staleTime: 30_000,
  });
}

export function useCustomer(id: string | undefined) {
  return useQuery({
    queryKey: id ? customerKey(id) : ['customer', 'none'],
    queryFn: () => apiFetch<CustomerDto>(`/customers/${id}`),
    enabled: !!id,
  });
}

export function useCreateCustomer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateCustomerInput) =>
      apiFetch<CustomerDto>('/customers', { method: 'POST', json: input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customers'] });
    },
  });
}

export function useUpdateCustomer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: UpdateCustomerInput }) =>
      apiFetch<CustomerDto>(`/customers/${args.id}`, { method: 'PATCH', json: args.input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customers'] });
    },
  });
}

/** «Facturar a otros datos»; `billTo: null` vuelve a los de contacto. */
export function useSetCustomerBillTo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: SetCustomerBillToInput }) =>
      apiFetch<CustomerDto>(`/customers/${args.id}/bill-to`, { method: 'PUT', json: args.input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customers'] });
    },
  });
}

/** Posibles duplicados, con una pausa para no consultar en cada tecla. */
export function useCustomerDuplicates(q: {
  email?: string | null | undefined;
  phone?: string | null | undefined;
  documentNumber?: string | null | undefined;
  excludeId?: string | undefined;
}) {
  const params = new URLSearchParams();
  if (q.email?.includes('@')) params.set('email', q.email);
  if ((q.phone?.replace(/\D/g, '').length ?? 0) >= 9) params.set('phone', q.phone!);
  if ((q.documentNumber?.trim().length ?? 0) >= 5) params.set('documentNumber', q.documentNumber!);
  const typed = params.toString();
  const [debounced, setDebounced] = useState(typed);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(typed), 400);
    return () => clearTimeout(t);
  }, [typed]);
  const exclude = q.excludeId ? `&excludeId=${q.excludeId}` : '';
  return useQuery({
    queryKey: ['customers', 'duplicates', debounced, q.excludeId],
    queryFn: () => apiFetch<CustomerDuplicateDto[]>(`/customers/duplicates?${debounced}${exclude}`),
    enabled: debounced.length > 0,
  });
}

export function useDeleteCustomer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; confirmDebt?: boolean }) =>
      apiFetch<void>(`/customers/${args.id}${args.confirmDebt ? '?confirmDebt=1' : ''}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customers'] });
    },
  });
}

export function useSetKycVerified() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: SetKycVerifiedInput }) =>
      apiFetch<CustomerDto>(`/customers/${args.id}/kyc`, { method: 'POST', json: args.input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customers'] });
    },
  });
}

/** Comunicaciones comerciales del cliente (false = se da de baja). */
export function useSetCustomerMarketing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; subscribed: boolean }) =>
      apiFetch<CustomerDto>(`/customers/${args.id}/marketing`, {
        method: 'POST',
        json: { subscribed: args.subscribed },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customers'] });
    },
  });
}

/** Bloqueos de correo del email del inquilino (rebote permanente, spam). */
export function useCustomerEmailStatus(id: string) {
  return useQuery({
    queryKey: ['customers', id, 'email-status'] as const,
    queryFn: () => apiFetch<CustomerEmailStatusDto>(`/customers/${id}/email-status`),
  });
}

export function useClearCustomerEmailBlock() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<ClearEmailBlockResultDto>(`/customers/${id}/email-status/clear`, {
        method: 'POST',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customers'] });
    },
  });
}

// Documents

export function useCustomerDocuments(id: string | undefined) {
  return useQuery({
    queryKey: id ? customerDocsKey(id) : ['customer-docs', 'none'],
    queryFn: () => apiFetch<CustomerDocumentDto[]>(`/customers/${id}/documents`),
    enabled: !!id,
  });
}

export function useRequestCustomerDocumentUpload() {
  return useMutation({
    mutationFn: (args: { id: string; input: RequestCustomerDocumentUploadInput }) =>
      apiFetch<CustomerDocumentUploadDto>(`/customers/${args.id}/documents/upload-url`, {
        method: 'POST',
        json: args.input,
      }),
  });
}

export function useRegisterCustomerDocument() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: RegisterCustomerDocumentInput }) =>
      apiFetch<CustomerDocumentDto>(`/customers/${args.id}/documents`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: (_data, args) => {
      void qc.invalidateQueries({ queryKey: customerDocsKey(args.id) });
    },
  });
}

/** El almacén es privado: el documento se abre con una dirección firmada. */
export function useCustomerDocumentDownload() {
  return useMutation({
    mutationFn: (args: { customerId: string; id: string }) =>
      apiFetch<{ url: string }>(`/customers/${args.customerId}/documents/${args.id}/download`),
  });
}

export function useDeleteCustomerDocument() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/documents/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customers'] });
    },
  });
}

// ============================================================================
// Contracts
// ============================================================================

interface ContractFilters {
  status?: string;
  customerId?: string;
  facilityId?: string;
  unitId?: string;
}

export function useContracts(filters: ContractFilters = {}, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: contractsKey(filters as Record<string, string | undefined>),
    queryFn: () => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
      const qs = params.toString();
      return apiFetch<ContractDto[]>(`/contracts${qs ? `?${qs}` : ''}`);
    },
    staleTime: 15_000,
    enabled: options.enabled ?? true,
  });
}

export function useContract(id: string | undefined) {
  return useQuery({
    queryKey: id ? contractKey(id) : ['contract', 'none'],
    queryFn: () => apiFetch<ContractDto>(`/contracts/${id}`),
    enabled: !!id,
  });
}

export function useContractEvents(id: string | undefined) {
  return useQuery({
    queryKey: id ? contractEventsKey(id) : ['contract-events', 'none'],
    queryFn: () => apiFetch<ContractEventDto[]>(`/contracts/${id}/events`),
    enabled: !!id,
  });
}

export function useCreateContract() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateContractInput) =>
      apiFetch<ContractDto>('/contracts', { method: 'POST', json: input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['contracts'] });
    },
  });
}

export function useUpdateContract() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: UpdateContractInput }) =>
      apiFetch<ContractDto>(`/contracts/${args.id}`, { method: 'PATCH', json: args.input }),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: ['contracts'] });
      void qc.invalidateQueries({ queryKey: contractEventsKey(data.id) });
    },
  });
}

export const contractSignaturesKey = (id: string) => ['contracts', id, 'signatures'] as const;

export function useContractSignatures(id: string | undefined) {
  return useQuery({
    queryKey: id ? contractSignaturesKey(id) : ['contract', 'none', 'signatures'],
    queryFn: () => apiFetch<ContractSignatureDto[]>(`/contracts/${id}/signatures`),
    enabled: !!id,
  });
}

/** Lo que firmó (o firmará) el inquilino: texto, huella, firmas y enlace. */
export function useContractSigning(id: string | undefined) {
  return useQuery({
    queryKey: id ? (['contracts', id, 'signing'] as const) : ['contract', 'none', 'signing'],
    queryFn: () => apiFetch<ContractSigningRecordDto>(`/contracts/${id}/signing`),
    enabled: !!id,
  });
}

/** Amplía el plazo para firmar y pagar (el trastero sigue reservado). */
export function useExtendPaymentDeadline(contractId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      days?: number;
      until?: string;
      reason?: string;
      notifyCustomer: boolean;
    }) =>
      apiFetch<{ paymentDeadline: string; notified: boolean }>(
        `/contracts/${contractId}/payment-deadline`,
        { method: 'POST', json: input },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['contracts', contractId] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
  });
}

/** Anexos de un contrato firmado. */
export function useContractAnnexes(contractId: string | undefined) {
  return useQuery({
    queryKey: ['contracts', contractId ?? 'none', 'annexes'] as const,
    queryFn: () => apiFetch<ContractAnnexDto[]>(`/contracts/${contractId}/annexes`),
    enabled: !!contractId,
  });
}

/** Crea un anexo y envía al inquilino el enlace para firmarlo. */
export function useCreateContractAnnex(contractId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateContractAnnexInput) =>
      apiFetch<ContractAnnexSentDto>(`/contracts/${contractId}/annexes`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['contracts', contractId] });
    },
  });
}

/** Reenviar (enlace nuevo) o cancelar un anexo pendiente. */
export function useContractAnnexAction(contractId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { annexId: string; action: 'resend' | 'cancel' }) =>
      apiFetch<ContractAnnexSentDto | ContractAnnexDto>(
        `/contracts/${contractId}/annexes/${args.annexId}/${args.action}`,
        { method: 'POST' },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['contracts', contractId] });
    },
  });
}

/** Condiciones generales vigentes, para la casilla de la firma en el local. */
export function useContractGeneralTerms(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['contracts', id, 'general-terms'] as const,
    queryFn: () => apiFetch<GeneralTermsToAcceptDto>(`/contracts/${id}/general-terms`),
    enabled: enabled && !!id,
  });
}

/** Texto de una versión aceptada de las condiciones generales. */
export function useLegalDocVersion(id: string | null) {
  return useQuery({
    queryKey: ['legal-doc-version', id] as const,
    queryFn: () => apiFetch<LegalDocVersionDto>(`/settings/tenant/web-legal/versions/${id}`),
    enabled: !!id,
    staleTime: Infinity,
  });
}

/** Versiones de las condiciones generales que han aceptado los inquilinos. */
export function useLegalDocVersions() {
  return useQuery({
    queryKey: ['legal-doc-versions'] as const,
    queryFn: () => apiFetch<LegalDocVersionDto[]>('/settings/tenant/web-legal/versions'),
  });
}

export function useRequestSignature() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<RequestSignatureResultDto>(`/contracts/${id}/request-signature`, { method: 'POST' }),
    onSuccess: (_data, id) => {
      void qc.invalidateQueries({ queryKey: ['contracts', id, 'signing'] });
    },
  });
}

function makeContractAction<T>(action: string) {
  return function useContractAction() {
    const qc = useQueryClient();
    return useMutation({
      mutationFn: (args: { id: string; body?: T }) =>
        apiFetch<ContractDto>(`/contracts/${args.id}/${action}`, {
          method: 'POST',
          json: args.body,
        }),
      onSuccess: (data) => {
        void qc.invalidateQueries({ queryKey: ['contracts'] });
        void qc.invalidateQueries({ queryKey: contractKey(data.id) });
        void qc.invalidateQueries({ queryKey: contractEventsKey(data.id) });
        void qc.invalidateQueries({ queryKey: ['units'] });
        void qc.invalidateQueries({ queryKey: ['dashboard', 'occupancy'] });
      },
    });
  };
}

export const useSignContract = makeContractAction<SignContractInput | undefined>('sign');
export const useRequestEndContract = makeContractAction<RequestContractEndInput>('request-end');
export const useEndContract = makeContractAction<undefined>('end');
export const useCancelContract = makeContractAction<CancelContractInput>('cancel');
export const useChangeContractPrice = makeContractAction<ChangeContractPriceInput>('change-price');
export const useRenewContract = makeContractAction<RenewContractInput>('renew');
export const useChangeUnit = makeContractAction<ChangeUnitInput>('change-unit');
export const useSettleDeposit = makeContractAction<SettleDepositInput>('settle-deposit');

export function useContractAccount(id: string | undefined) {
  return useQuery({
    queryKey: id ? [...contractKey(id), 'account'] : ['contract-account', 'none'],
    queryFn: () => apiFetch<ContractAccountDto>(`/contracts/${id}/account`),
    enabled: !!id,
  });
}

export function useContractMoveOut(id: string | undefined) {
  return useQuery({
    queryKey: id ? [...contractKey(id), 'move-out'] : ['contract-move-out', 'none'],
    queryFn: () => apiFetch<ContractMoveOutDto>(`/contracts/${id}/move-out`),
    enabled: !!id,
  });
}

/** Anula un cambio de cuota o un traslado programado. */
export function useCancelScheduled() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; what: 'price' | 'move' }) =>
      apiFetch<ContractDto>(`/contracts/${args.id}/scheduled-${args.what}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['contracts'] });
    },
  });
}

export function useBulkRequestSignature() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (contractIds: string[]) =>
      apiFetch<BulkSignatureResultDto>('/contracts/bulk/request-signature', {
        method: 'POST',
        json: { contractIds },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['contracts'] });
    },
  });
}
export const useCollectDeposit = makeContractAction<CollectDepositInput>('deposit/collect');

/** Fianza online o en efectivo (solo antes de firmar). */
export function useSetDepositPaymentMethod() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; method: 'online' | 'cash' }) =>
      apiFetch<ContractDto>(`/contracts/${args.id}/deposit-payment-method`, {
        method: 'PUT',
        json: { method: args.method },
      }),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: ['contracts'] });
      void qc.invalidateQueries({ queryKey: contractKey(data.id) });
    },
  });
}

export function useAddContractNote() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: AddContractNoteInput }) =>
      apiFetch<ContractEventDto>(`/contracts/${args.id}/notes`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: (_e, args) => {
      void qc.invalidateQueries({ queryKey: contractEventsKey(args.id) });
    },
  });
}

export function useGenerateContractPdf() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ pdfUrl: string }>(`/contracts/${id}/generate-pdf`, { method: 'POST' }),
    onSuccess: (_d, id) => {
      void qc.invalidateQueries({ queryKey: contractKey(id) });
    },
  });
}

/**
 * El PDF firmado vive en un bucket privado sin URL pública — pide una URL
 * firmada de corta duración justo antes de abrirla (nunca se guarda un link
 * permanente en el cliente).
 */
export function useContractSignedPdfUrl() {
  return useMutation({
    mutationFn: (id: string) => apiFetch<SignedDownloadDto>(`/contracts/${id}/signed-pdf`),
  });
}

// ============================================================================
// Reservations
// ============================================================================

interface ReservationFilters {
  unitId?: string;
  customerId?: string;
  status?: string;
  facilityId?: string;
}

export function useReservations(filters: ReservationFilters = {}) {
  return useQuery({
    queryKey: reservationsKey(filters as Record<string, string | undefined>),
    queryFn: () => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
      const qs = params.toString();
      return apiFetch<ReservationDto[]>(`/reservations${qs ? `?${qs}` : ''}`);
    },
    staleTime: 15_000,
  });
}

export function useReservation(id: string | undefined) {
  return useQuery({
    queryKey: ['reservations', 'detail', id],
    queryFn: () => apiFetch<ReservationDto>(`/reservations/${id}`),
    enabled: !!id,
  });
}

export function useCreateReservation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateReservationInput) =>
      apiFetch<ReservationDto>('/reservations', { method: 'POST', json: input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['reservations'] });
      void qc.invalidateQueries({ queryKey: ['units'] });
    },
  });
}

export function useConfirmReservation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<ReservationDto>(`/reservations/${id}/confirm`, { method: 'POST' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['reservations'] });
      void qc.invalidateQueries({ queryKey: ['units'] });
    },
  });
}

export function useCancelReservation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: CancelReservationInput }) =>
      apiFetch<ReservationDto>(`/reservations/${args.id}/cancel`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['reservations'] });
      void qc.invalidateQueries({ queryKey: ['units'] });
    },
  });
}

export function useConvertReservation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: ConvertReservationInput }) =>
      apiFetch<ContractDto>(`/reservations/${args.id}/convert-to-contract`, {
        method: 'POST',
        json: args.input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['reservations'] });
      void qc.invalidateQueries({ queryKey: ['contracts'] });
    },
  });
}

// =================== Fotos de inspección (check-in / check-out) =============

type InspectionKind = 'checkin' | 'checkout';

export const inspectionPhotosKey = (contractId: string, kind: InspectionKind) =>
  ['contracts', contractId, 'inspection-photos', kind] as const;

export function useInspectionPhotos(contractId: string | undefined, kind: InspectionKind) {
  return useQuery({
    queryKey: contractId ? inspectionPhotosKey(contractId, kind) : ['inspection-photos', 'none'],
    queryFn: () =>
      apiFetch<InspectionPhotoDto[]>(`/contracts/${contractId}/inspection-photos?kind=${kind}`),
    enabled: !!contractId,
  });
}

/** Sube una foto de inspección a MinIO vía URL firmada y la registra. */
export async function uploadInspectionPhoto(
  contractId: string,
  kind: InspectionKind,
  file: File,
  note?: string,
): Promise<InspectionPhotoDto> {
  const presign = await apiFetch<InspectionPhotoUploadDto>(
    `/contracts/${contractId}/inspection-photos/upload-url`,
    { method: 'POST', json: { kind, mimeType: file.type, fileName: file.name } },
  );
  const put = await uploadToStorage(presign, file);
  if (!put.ok) throw new Error('No se pudo subir la foto');
  return apiFetch<InspectionPhotoDto>(`/contracts/${contractId}/inspection-photos`, {
    method: 'POST',
    json: { kind, key: presign.key, ...(note ? { note } : {}) },
  });
}

export function useDeleteInspectionPhoto(contractId: string, kind: InspectionKind) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (photoId: string) =>
      apiFetch<void>(`/contracts/${contractId}/inspection-photos/${photoId}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: inspectionPhotosKey(contractId, kind) });
    },
  });
}

// ============================================================================
// Interacciones manuales (llamadas, visitas, notas)
// ============================================================================

export function useCustomerInteractions(id: string | undefined) {
  return useQuery({
    queryKey: ['customers', id, 'interactions'],
    queryFn: () => apiFetch<CustomerInteractionDto[]>(`/customers/${id}/interactions`),
    enabled: !!id,
  });
}

export function useCreateInteraction(customerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateCustomerInteractionInput) =>
      apiFetch<CustomerInteractionDto>(`/customers/${customerId}/interactions`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['customers', customerId, 'interactions'] }),
  });
}

export function useDeleteInteraction(customerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<void>(`/customers/${customerId}/interactions/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['customers', customerId, 'interactions'] }),
  });
}

/** Resumen de mensajes sin leer del inquilino — alimenta los badges (sondea cada 60 s). */
export function useCustomerUnreadSummary(enabled = true) {
  return useQuery({
    queryKey: ['customers', 'unread-summary'] as const,
    queryFn: () => apiFetch<CustomerUnreadSummaryDto>('/customer-messages/unread-summary'),
    enabled,
    refetchInterval: 60_000,
  });
}

/** El staff genera un magic link de acceso al portal para repartir a mano. */
export function useCreatePortalLink(customerId: string) {
  return useMutation({
    mutationFn: () =>
      apiFetch<PortalMagicLinkDto>(`/customers/${customerId}/portal-link`, { method: 'POST' }),
  });
}

/** Envía al inquilino por email su acceso al portal (bienvenida o reenvío). */
export function useSendPortalAccessEmail() {
  return useMutation({
    mutationFn: (customerId: string) =>
      apiFetch<{ sentTo: string }>(`/customers/${customerId}/portal-link/send-email`, {
        method: 'POST',
      }),
  });
}

export function useBulkPortalAccess() {
  return useMutation({
    mutationFn: (customerIds: string[]) =>
      apiFetch<{ sent: number; failed: number }>('/customers/bulk/portal-access', {
        method: 'POST',
        json: { customerIds },
      }),
  });
}

/** El staff genera un enlace para que el inquilino (re)establezca su contraseña. */
export function useCreatePasswordResetLink(customerId: string) {
  return useMutation({
    mutationFn: () =>
      apiFetch<PortalMagicLinkDto>(`/customers/${customerId}/portal-link/password-reset-link`, {
        method: 'POST',
      }),
  });
}

/** El staff desactiva el acceso por contraseña del inquilino (borra el hash). */
export function useDisablePortalPassword(customerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<void>(`/customers/${customerId}/portal-link/password`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: customerKey(customerId) }),
  });
}

/** Cierra todas las sesiones vivas del portal del inquilino (todos sus dispositivos). */
export function useRevokePortalSessions(customerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (removePassword: boolean) =>
      apiFetch<void>(`/customers/${customerId}/portal-link/revoke-sessions`, {
        method: 'POST',
        json: { removePassword },
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: customerKey(customerId) }),
  });
}

// --- Chat con el inquilino ---------------------------------------------------

export function useCustomerMessages(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['customers', id, 'messages'],
    queryFn: () => apiFetch<CustomerMessageDto[]>(`/customers/${id}/messages`),
    enabled: !!id && enabled,
    refetchInterval: liveRefetchInterval(),
  });
}

/** Mensajes anteriores a uno dado (el hilo trae solo los últimos). */
export function fetchOlderCustomerMessages(customerId: string, before: string) {
  return apiFetch<CustomerMessageDto[]>(`/customers/${customerId}/messages?before=${before}`);
}

/** URL firmada para subir un adjunto a la conversación con un inquilino. */
export function presignCustomerMessageAttachment(customerId: string, mimeType: string) {
  return apiFetch<MessageAttachmentUploadDto>(`/customers/${customerId}/messages/upload-url`, {
    method: 'POST',
    json: { mimeType },
  });
}

export function useSendCustomerMessage(customerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      body: string;
      attachments?: MessageAttachmentInput[];
      isInternal?: boolean;
    }) =>
      apiFetch<CustomerMessageDto>(`/customers/${customerId}/messages`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customers', customerId, 'messages'] });
      void qc.invalidateQueries({ queryKey: ['messages', 'inbox'] });
      void qc.invalidateQueries({ queryKey: ['messages', 'context', customerId] });
    },
  });
}

/** Activa en bloque contratos migrados (importados como borradores). */
export function useActivateImportedContracts() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ActivateImportedContractsInput) =>
      apiFetch<ActivateImportedContractsResultDto>('/contracts/activate-imported', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['contracts'] });
      void qc.invalidateQueries({ queryKey: ['units'] });
      void qc.invalidateQueries({ queryKey: ['dashboard', 'occupancy'] });
    },
  });
}

/** Vivienda: guarda el depósito de la fianza en el organismo autonómico. */
export function useUpdateDepositRegistry(contractId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (args: { input: UpdateDepositRegistryInput; file?: File | null }) => {
      let receiptKey: string | undefined;
      if (args.file) {
        const presign = await apiFetch<{
          uploadUrl: string;
          key: string;
          requiredHeaders: Record<string, string>;
          formFields: Record<string, string> | null;
        }>(`/contracts/${contractId}/deposit-registry/receipt-upload-url`, {
          method: 'POST',
          json: { mimeType: args.file.type },
        });
        const put = await uploadToStorage(presign, args.file);
        if (!put.ok) throw new Error('No se pudo subir el justificante');
        receiptKey = presign.key;
      }
      return apiFetch<ContractDto>(`/contracts/${contractId}/deposit-registry`, {
        method: 'PUT',
        json: { ...args.input, ...(receiptKey ? { receiptKey } : {}) },
      });
    },
    onSuccess: (data) => {
      qc.setQueryData(contractKey(contractId), data);
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
  });
}

export async function openDepositRegistryReceipt(contractId: string): Promise<void> {
  const { url } = await apiFetch<{ url: string }>(
    `/contracts/${contractId}/deposit-registry/receipt`,
  );
  window.open(url, '_blank', 'noopener');
}

/** % de retención de IRPF de un contrato (facturas emitidas desde ahora). */
export function useSetIrpfRetention(contractId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (pct: number) =>
      apiFetch<ContractDto>(`/contracts/${contractId}/irpf-retention`, {
        method: 'PUT',
        json: { pct },
      }),
    onSuccess: (data) => qc.setQueryData(contractKey(contractId), data),
  });
}

/** Visión de todos los inquilinos (cuota, cobro, deuda, extras, contacto). */
export function useCustomersOverview() {
  return useQuery({
    queryKey: ['customers', 'overview'] as const,
    queryFn: () => apiFetch<CustomerOverviewDto[]>('/customers/overview'),
    staleTime: 30_000,
  });
}

/** Estado de cuenta de un inquilino (cuota, cómo paga, próximo cargo, deuda). */
export function useCustomerAccount(id: string | undefined) {
  return useQuery({
    queryKey: ['customers', id, 'account'] as const,
    queryFn: () => apiFetch<CustomerAccountDto>(`/customers/${id}/account`),
    enabled: !!id,
  });
}

/** Matriz inquilino × extras (inquilinos con contrato activo). */
export function useCustomerExtras() {
  return useQuery({
    queryKey: ['customers', 'extras'] as const,
    queryFn: () => apiFetch<CustomerExtrasDto>('/customers/extras'),
    staleTime: 60_000,
  });
}

/** Lo que se devolvería al cancelar una reserva antes de la apertura. */
export function usePreOpeningCancelPreview(contractId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['contracts', contractId, 'pre-opening-cancel'],
    queryFn: () =>
      apiFetch<PreOpeningCancelPreviewDto>(`/contracts/${contractId}/pre-opening/cancel-preview`),
    enabled,
  });
}

/** Lo que se devolvería si desiste (con la fecha en que lo comunicó). */
export function useContractWithdrawalPreview(
  contractId: string,
  communicatedOn: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ['contracts', contractId, 'withdrawal', communicatedOn],
    queryFn: () =>
      apiFetch<ContractWithdrawalDto>(
        `/contracts/${contractId}/withdrawal${communicatedOn ? `?communicatedOn=${communicatedOn}` : ''}`,
      ),
    enabled,
  });
}

export function useWithdrawContract(contractId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { communicatedOn?: string; note?: string }) =>
      apiFetch<ContractDto>(`/contracts/${contractId}/withdraw`, { method: 'POST', json: body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['contracts'] });
      void qc.invalidateQueries({ queryKey: ['invoices'] });
      void qc.invalidateQueries({ queryKey: ['units'] });
      void qc.invalidateQueries({ queryKey: ['payments'] });
    },
  });
}

export function useCancelPreOpening(contractId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (reason?: string) =>
      apiFetch<ContractDto>(`/contracts/${contractId}/cancel-pre-opening`, {
        method: 'POST',
        json: reason ? { reason } : {},
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['contracts'] });
      void qc.invalidateQueries({ queryKey: ['invoices'] });
      void qc.invalidateQueries({ queryKey: ['units'] });
    },
  });
}
