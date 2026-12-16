'use client';

import { Camera, Download, FileText, Loader2, Trash2, Upload } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import type {
  CustomerDocumentDto,
  CustomerDocumentUploadDto,
  CustomerDocumentTypeValue,
  PortalSessionDto,
} from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ApiError } from '@/lib/auth/api';
import { compressImage } from '@/lib/images/compress';
import { openLater } from '@/lib/open-url';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

interface PendingRequest {
  id: string;
  type: CustomerDocumentTypeValue;
  note: string | null;
}

const ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];

function typeLabels(
  t: ReturnType<typeof useTranslations<'portal.consume.documents'>>,
): Record<CustomerDocumentTypeValue, string> {
  return {
    id_front: t('typeIdFront'),
    id_back: t('typeIdBack'),
    proof_of_address: t('typeProofOfAddress'),
    other: t('typeOther'),
  };
}

/** El inquilino sube y consulta sus documentos (KYC) desde el portal. */
export function DocumentsCard({ session }: { session: PortalSessionDto }) {
  const t = useTranslations('portal.consume.documents');
  const labels = typeLabels(t);
  const headers = { Authorization: `Bearer ${session.accessToken}` };
  const [docs, setDocs] = useState<CustomerDocumentDto[]>([]);
  const [pending, setPending] = useState<PendingRequest[]>([]);
  const [type, setType] = useState<CustomerDocumentTypeValue>('id_front');
  const [busy, setBusy] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  // Si aún no ha elegido tipo, el que se le ha pedido.
  const typeChosen = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);

  async function load() {
    portalApiFetch<PendingRequest[]>('/portal/me/document-requests', {
      headers,
      requiresAuth: false,
    })
      .then((list) => {
        setPending(list);
        if (!typeChosen.current && list[0]) setType(list[0].type);
      })
      .catch(() => undefined);
    try {
      const list = await portalApiFetch<CustomerDocumentDto[]>('/portal/me/documents', {
        headers,
        requiresAuth: false,
      });
      setDocs(list);
    } catch {
      /* opcional */
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.accessToken]);

  async function download(id: string) {
    try {
      await openLater(async () => {
        const res = await portalApiFetch<{ url: string }>(`/portal/me/documents/${id}/download`, {
          headers,
          requiresAuth: false,
        });
        return res.url;
      });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('downloadError'));
    }
  }

  async function remove(id: string) {
    try {
      await portalApiFetch(`/portal/me/documents/${id}`, {
        method: 'DELETE',
        headers,
        requiresAuth: false,
      });
      setDocs((d) => d.filter((x) => x.id !== id));
      toast.success(t('deleted'));
      // Si era uno que se le había pedido, vuelve a estar pendiente.
      await load();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('deleteError'));
    }
  }

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    let file = e.target.files?.[0];
    if (!file) return;
    // Se vacía siempre: tras un error se puede volver a elegir el mismo fichero.
    e.target.value = '';
    if (!ALLOWED_MIME.includes(file.type)) {
      toast.error(t('invalidFormat'));
      return;
    }
    setBusy(true);
    // Las fotos del móvil pesan mucho: se reducen antes de subirlas.
    if (file.type.startsWith('image/')) file = await compressImage(file).catch(() => file!);
    if (file.size > 10 * 1024 * 1024) {
      setBusy(false);
      toast.error(t('tooLarge'));
      return;
    }
    try {
      // 1) URL firmada para subir a MinIO.
      const up = await portalApiFetch<CustomerDocumentUploadDto>(
        '/portal/me/documents/upload-url',
        {
          method: 'POST',
          json: { type, mimeType: file.type, sizeBytes: file.size, fileName: file.name },
          headers,
          requiresAuth: false,
        },
      );
      // 2) Subida directa al almacenamiento.
      const put = await fetch(up.uploadUrl, {
        method: 'PUT',
        body: file,
        headers: up.requiredHeaders,
      });
      if (!put.ok) throw new Error('upload_failed');
      // 3) Registrar el documento.
      await portalApiFetch<CustomerDocumentDto>('/portal/me/documents', {
        method: 'POST',
        json: {
          type,
          fileUrl: up.publicUrl,
          fileName: file.name,
          mimeType: file.type,
          fileSize: file.size,
        },
        headers,
        requiresAuth: false,
      });
      toast.success(t('uploaded'));
      typeChosen.current = false;
      await load();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('uploadError'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FileText className="h-4 w-4" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('subtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {pending.length > 0 && (
          <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
            <p className="font-medium">{t('pendingTitle')}:</p>
            <ul className="mt-1 list-inside list-disc">
              {pending.map((r) => (
                <li key={r.id}>
                  {labels[r.type]}
                  {r.note ? ` — ${r.note}` : ''}
                </li>
              ))}
            </ul>
            <p className="mt-1">{t('pendingHint')}</p>
          </div>
        )}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Select
            value={type}
            onValueChange={(v) => {
              typeChosen.current = true;
              setType(v as CustomerDocumentTypeValue);
            }}
          >
            <SelectTrigger className="sm:w-56" aria-label={t('typeLabel')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(labels) as CustomerDocumentTypeValue[]).map((k) => (
                <SelectItem key={k} value={k}>
                  {labels[k]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <input
            ref={fileRef}
            type="file"
            accept=".png,.jpg,.jpeg,.webp,.pdf"
            className="hidden"
            onChange={onFile}
          />
          <input
            ref={cameraRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={onFile}
          />
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            className="sm:hidden"
            onClick={() => cameraRef.current?.click()}
          >
            <Camera className="mr-1 h-4 w-4" />
            {t('takePhoto')}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
          >
            {busy ? (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
            ) : (
              <Upload className="mr-1 h-4 w-4" />
            )}
            {t('upload')}
          </Button>
        </div>

        {docs.length > 0 ? (
          <ul className="space-y-2 border-t pt-3">
            {docs.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-2 text-sm">
                <span className="flex min-w-0 items-center gap-2">
                  <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="truncate">{d.fileName}</span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="text-xs text-muted-foreground">
                    {labels[d.type as CustomerDocumentTypeValue] ?? d.type}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2"
                    onClick={() => void download(d.id)}
                  >
                    <Download className="h-4 w-4" />
                    <span className="sr-only">{t('downloadSr', { fileName: d.fileName })}</span>
                  </Button>
                  {!d.uploadedByUserId && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-destructive"
                      onClick={() => {
                        if (confirmId !== d.id) {
                          setConfirmId(d.id);
                          return;
                        }
                        setConfirmId(null);
                        void remove(d.id);
                      }}
                      onBlur={() => setConfirmId(null)}
                    >
                      <Trash2 className="h-4 w-4" />
                      {confirmId === d.id && <span className="ml-1">{t('confirmDelete')}</span>}
                      <span className="sr-only">{t('deleteSr', { fileName: d.fileName })}</span>
                    </Button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{t('empty')}</p>
        )}
      </CardContent>
    </Card>
  );
}
