import { isStaging } from '../../common/staging/staging';

/**
 * Puerta sin cerradura detrás: sin proveedor propio, el global en producción es
 * el simulador, que contesta que ha abierto.
 */
export function isUnconnectedDevice(
  device: { provider: string | null },
  lockProvider: string,
  nodeEnv: string,
): boolean {
  return !isStaging() && !device.provider && lockProvider === 'stub' && nodeEnv === 'production';
}
