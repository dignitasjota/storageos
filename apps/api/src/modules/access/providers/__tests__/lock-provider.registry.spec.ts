import { LockProviderRegistry } from '../lock-provider.registry';

import type { GatewayLockProvider } from '../gateway-lock.provider';
import type { HttpLockProvider } from '../http-lock.provider';
import type { MqttLockProvider } from '../mqtt-lock.provider';
import type { StubLockProvider } from '../stub-lock.provider';
import type { ConfigService } from '@nestjs/config';

/** Provider mínimo identificable por su `name`. */
const fake = (n: string) => ({ name: n }) as unknown;

function makeRegistry(envDefault: string): LockProviderRegistry {
  const config = { get: () => envDefault } as unknown as ConfigService<never, true>;
  return new LockProviderRegistry(
    config,
    fake('stub') as StubLockProvider,
    fake('mqtt') as MqttLockProvider,
    fake('http') as HttpLockProvider,
    fake('gateway') as GatewayLockProvider,
  );
}

describe('LockProviderRegistry', () => {
  it('resuelve por device.provider cuando está declarado', () => {
    const reg = makeRegistry('stub');
    expect(reg.resolve('http').name).toBe('http');
    expect(reg.resolve('mqtt').name).toBe('mqtt');
    expect(reg.resolve('gateway').name).toBe('gateway');
  });

  it('sin provider en el device → cae al default global (env)', () => {
    expect(makeRegistry('http').resolve(null).name).toBe('http');
    expect(makeRegistry('stub').resolve(undefined).name).toBe('stub');
  });

  it('una conexión retirada no abre ni finge que abre', async () => {
    const provider = makeRegistry('stub').resolve('dahua');
    const res = await provider.open({ tenantId: 't', deviceId: 'd' });
    expect(res.dispatched).toBe(false);
    expect(res.message).toContain('gateway');
  });

  it('default global desconocido → último recurso stub', () => {
    expect(makeRegistry('raro').resolve(null).name).toBe('stub');
  });
});
