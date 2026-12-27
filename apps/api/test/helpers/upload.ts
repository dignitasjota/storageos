/**
 * Sube un fichero al almacén como lo hace el navegador (`apps/web/src/lib/upload.ts`):
 * formulario firmado si la respuesta trae `formFields` y, si no, `PUT`.
 */
export interface PresignedUploadBody {
  uploadUrl: string;
  requiredHeaders?: Record<string, string>;
  formFields?: Record<string, string> | null;
}

export function uploadFile(
  presign: PresignedUploadBody,
  body: string | Uint8Array,
): Promise<Response> {
  if (!presign.formFields) {
    return fetch(presign.uploadUrl, {
      method: 'PUT',
      headers: presign.requiredHeaders,
      body,
    });
  }
  const form = new FormData();
  for (const [name, value] of Object.entries(presign.formFields)) form.append(name, value);
  form.append('file', new Blob([body]));
  return fetch(presign.uploadUrl, { method: 'POST', body: form });
}
