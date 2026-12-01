'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type { AeatCredentialMetadata } from '@/lib/billing/verifactu-hooks';
import type {
  CreateOwnerInput,
  IssueOwnerFeeInvoiceInput,
  OwnerDto,
  OwnerStatementDto,
  OwnerStatementFormat,
  SaveOwnerStatementInput,
  UpdateOwnerInput,
  OwnersOverviewDto,
} from '@storageos/shared';

import { apiFetch, apiFetchBlob } from '@/lib/auth/api';
import { useHasFeature } from '@/lib/auth/hooks';

export const ownersKey = ['owners'] as const;

/** Propietarios del tenant (plan Administrador). Vacío sin la funcionalidad. */
export function useOwnersOverview() {
  const enabled = useHasFeature('multi_owner');
  return useQuery({
    queryKey: [...ownersKey, 'overview'],
    queryFn: () => apiFetch<OwnersOverviewDto>('/owners/overview'),
    enabled,
  });
}

export function useOwners() {
  const enabled = useHasFeature('multi_owner');
  return useQuery({
    queryKey: ownersKey,
    queryFn: () => apiFetch<OwnerDto[]>('/owners'),
    enabled,
  });
}

export function useCreateOwner() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateOwnerInput) =>
      apiFetch<OwnerDto>('/owners', { method: 'POST', json: input }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ownersKey }),
  });
}

export function useUpdateOwner() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: UpdateOwnerInput }) =>
      apiFetch<OwnerDto>(`/owners/${args.id}`, { method: 'PATCH', json: args.input }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ownersKey }),
  });
}

const ownerCertKey = (ownerId: string) => ['owners', ownerId, 'aeat-credential'] as const;

/** Certificado propio del propietario para Veri*Factu (null = usa el tuyo). */
export function useOwnerCertificate(ownerId: string, enabled = true) {
  return useQuery({
    queryKey: ownerCertKey(ownerId),
    queryFn: async () =>
      (
        await apiFetch<{ credential: AeatCredentialMetadata | null }>(
          `/owners/${ownerId}/aeat-credential`,
        )
      ).credential,
    enabled,
  });
}

export function useUploadOwnerCertificate(ownerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      file: File;
      password: string;
      environment: 'sandbox' | 'production';
    }) => {
      const fd = new FormData();
      fd.append('file', input.file);
      fd.append('password', input.password);
      fd.append('environment', input.environment);
      return apiFetch<AeatCredentialMetadata>(`/owners/${ownerId}/aeat-credential`, {
        method: 'POST',
        formData: fd,
      });
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ownerCertKey(ownerId) }),
  });
}

export function useRemoveOwnerCertificate(ownerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>(`/owners/${ownerId}/aeat-credential`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ownerCertKey(ownerId) }),
  });
}

export function useOwnerStatementPreview(
  ownerId: string,
  from: string,
  to: string,
  enabled = true,
) {
  return useQuery({
    queryKey: ['owners', ownerId, 'statement-preview', from, to],
    queryFn: () =>
      apiFetch<OwnerStatementDto>(`/owners/${ownerId}/statements/preview?from=${from}&to=${to}`),
    enabled,
  });
}

export function useOwnerStatements(ownerId: string, enabled = true) {
  return useQuery({
    queryKey: ['owners', ownerId, 'statements'],
    queryFn: () => apiFetch<OwnerStatementDto[]>(`/owners/${ownerId}/statements`),
    enabled,
  });
}

export function useSaveOwnerStatement(ownerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveOwnerStatementInput) =>
      apiFetch<OwnerStatementDto>(`/owners/${ownerId}/statements`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['owners', ownerId, 'statements'] }),
  });
}

/**
 * Descarga la liquidación en PDF o Excel: la guardada (con `statementId`) o la
 * vista previa del periodo.
 */
export async function downloadOwnerStatement(args: {
  ownerId: string;
  format: OwnerStatementFormat;
  statementId?: string | null;
  from: string;
  to: string;
  ownerName: string;
}): Promise<void> {
  const base = `/owners/${args.ownerId}/statements`;
  const path = args.statementId
    ? `${base}/${args.statementId}/${args.format}`
    : `${base}/preview/${args.format}?from=${args.from}&to=${args.to}`;
  const blob = await apiFetchBlob(path);
  const who = args.ownerName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `liquidacion-${who || 'propietario'}-${args.from}_${args.to}.${args.format}`;
  a.click();
  URL.revokeObjectURL(url);
}

/** Factura de los honorarios del negocio al propietario, desde una liquidación guardada. */
export function useIssueOwnerFeeInvoice(ownerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ statementId, ...input }: IssueOwnerFeeInvoiceInput & { statementId: string }) =>
      apiFetch<OwnerStatementDto>(`/owners/${ownerId}/statements/${statementId}/fee-invoice`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['owners', ownerId, 'statements'] });
      void qc.invalidateQueries({ queryKey: ['invoices'] });
    },
  });
}
