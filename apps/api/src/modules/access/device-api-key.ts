/** Vista previa de la clave de un dispositivo: se guarda en claro y sirve para buscarlo. */
export function apiKeyPreview(apiKey: string): string {
  return apiKey.slice(0, 8);
}
