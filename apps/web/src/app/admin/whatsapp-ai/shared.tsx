export function Stat({
  label,
  value,
  hint,
}: {
  label: string;
  value: string | number;
  hint?: string;
}) {
  return (
    <div className="rounded-lg border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold tabular-nums">{value}</p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** El coste de la IA son céntimos: por debajo de un euro, cuatro decimales. */
export function money(n: number): string {
  return n.toLocaleString('es-ES', {
    style: 'currency',
    currency: 'EUR',
    maximumFractionDigits: Math.abs(n) < 1 ? 4 : 2,
  });
}

export const count = (n: number) => n.toLocaleString('es-ES', { useGrouping: true });

/** «1,5» o «1.5» → 1.5; vacío = null; cualquier otra cosa, undefined. */
export function parseDecimal(raw: string): number | null | undefined {
  const text = raw.trim().replace(',', '.');
  if (!text) return null;
  return /^\d+(\.\d+)?$/.test(text) ? Number(text) : undefined;
}
