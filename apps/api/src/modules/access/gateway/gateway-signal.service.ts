import { Injectable } from '@nestjs/common';

import { RealtimeService } from '../../realtime/realtime.service';

const channel = (tenantId: string) => `gateways:${tenantId}`;

/**
 * Despierta a los gateways de un negocio que están esperando órdenes. Es solo para que
 * vaya rápido: si el aviso se pierde, lo ven en su siguiente pregunta (25 s como mucho).
 */
@Injectable()
export class GatewaySignalService {
  constructor(private readonly realtime: RealtimeService) {}

  /** Sin esperar: con Redis caído, guardar un código no puede quedarse colgado. */
  wake(tenantId: string): void {
    void this.realtime.signal(channel(tenantId));
  }

  onWake(tenantId: string, fn: () => void): Promise<() => void> {
    return this.realtime.onSignal(channel(tenantId), fn);
  }
}
