import { todayInTimezone } from '../../common/format';

/**
 * Nombre con que se descarga un informe: `<base>-<día>.<ext>`, con el día en
 * que se pidió en la zona del negocio (no en UTC: pedido a las 00:30 de Madrid
 * llevaba la fecha del día anterior).
 */
export function reportFileName(
  base: string,
  createdAt: Date,
  timezone: string,
  format: string,
): string {
  const day = todayInTimezone(timezone, createdAt).toISOString().slice(0, 10);
  return `${base}-${day}.${format === 'xlsx' ? 'xlsx' : 'pdf'}`;
}
