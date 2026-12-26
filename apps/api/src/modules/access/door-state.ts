import { GATEWAY_OFFLINE_SECONDS } from '@storageos/shared';

import type { DoorStateValue } from '@storageos/shared';

/** El gateway repite el estado cada minuto: pasado este tiempo ya no se muestra. */
const STATE_MAX_AGE_MS = 3 * 60_000;

/** Cómo está la puerta, o null si no se sabe: mejor nada que un «cerrada» antiguo. */
export function currentDoorState(
  device: {
    doorContact: boolean;
    doorState: string | null;
    doorStateAt: Date | null;
    controller: { isOnline: boolean; gateway: { lastSeenAt: Date | null } } | null;
  },
  now = Date.now(),
): DoorStateValue | null {
  const { controller, doorStateAt } = device;
  const seen = controller?.gateway.lastSeenAt;
  if (!device.doorContact || !controller?.isOnline || !doorStateAt || !seen) return null;
  if (now - seen.getTime() >= GATEWAY_OFFLINE_SECONDS * 1000) return null;
  if (now - doorStateAt.getTime() >= STATE_MAX_AGE_MS) return null;
  return device.doorState as DoorStateValue | null;
}
