/**
 * ¿La pregunta parece escrita en inglés? Para avisar al negocio de que una
 * pregunta de su centro de ayuda saldrá en inglés dentro de una web en español
 * (la versión inglesa va en su propio campo). Heurística a propósito prudente:
 * solo cuenta una pregunta que empieza por una palabra interrogativa inglesa
 * y no lleva signos ni letras del español.
 */
export function faqQuestionLooksEnglish(question: string | null | undefined): boolean {
  const q = (question ?? '').trim();
  if (!q) return false;
  if (/[¿¡áéíóúüñÁÉÍÓÚÜÑ]/.test(q)) return false;
  return /^(what|how|where|when|why|which|who|do|does|did|can|could|is|are|will|would|should|have|has)\b/i.test(
    q,
  );
}
