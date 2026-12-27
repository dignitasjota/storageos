/** Respuesta de cualquiera de las rutas `…/upload-url` del API. */
export interface PresignedUpload {
  uploadUrl: string;
  requiredHeaders?: Record<string, string>;
  /** Con formulario firmado el almacén corta por tamaño; sin él, `PUT`. */
  formFields?: Record<string, string> | null;
}

/** Sube el fichero directo al almacén con la firma que ha dado el API. */
export function uploadToStorage(presign: PresignedUpload, file: Blob): Promise<Response> {
  if (!presign.formFields) {
    return fetch(presign.uploadUrl, {
      method: 'PUT',
      headers: presign.requiredHeaders ?? { 'Content-Type': file.type },
      body: file,
    });
  }
  const form = new FormData();
  for (const [name, value] of Object.entries(presign.formFields)) form.append(name, value);
  // El fichero va al final: el almacén ignora los campos que le sigan.
  form.append('file', file);
  return fetch(presign.uploadUrl, { method: 'POST', body: form });
}
