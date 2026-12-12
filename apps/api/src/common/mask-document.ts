/** Documento de identidad enmascarado para el rol soporte: solo el final. */
export function maskDocumentNumber(documentNumber: string): string {
  return `***${documentNumber.slice(-4)}`;
}
