import { connect } from 'mqtt';

import { RecoveryBlockedError } from '../../../../common/recovery/recovery-gate';
import { MqttLockProvider } from '../mqtt-lock.provider';

// El cliente MQTT real nunca debe tocarse en estas pruebas: `connect` es un mock.
jest.mock('mqtt', () => ({ connect: jest.fn() }));

const connectMock = connect as unknown as jest.Mock;

function config(lockProvider: string) {
  const values: Record<string, string> = {
    LOCK_PROVIDER: lockProvider,
    MQTT_BROKER_URL: 'mqtt://broker.test:1883',
    MQTT_USERNAME: '',
    MQTT_PASSWORD: '',
    MQTT_TOPIC_PREFIX: 'sg',
  };
  return { get: (key: string) => values[key] } as never;
}

function fakeClient() {
  return {
    connected: true,
    publish: jest.fn((_t: string, _p: string, _o: unknown, cb: (err: Error | null) => void) =>
      cb(null),
    ),
    on: jest.fn(),
    end: jest.fn((_f: boolean, _o: unknown, cb: () => void) => cb()),
  };
}

const OPEN_ARGS = { tenantId: 't1', deviceId: 'dev-1' };

describe('MqttLockProvider con modo recuperación', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    connectMock.mockReset();
    connectMock.mockImplementation(() => fakeClient());
    process.env.RECOVERY_WORKER_MODE = 'true';
    process.env.RECOVERY_QUEUE_ALLOWLIST = 'none';
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it('onModuleInit no conecta al broker', async () => {
    const provider = new MqttLockProvider(config('mqtt'));
    await provider.onModuleInit();
    expect(connectMock).not.toHaveBeenCalled();
  });

  it('start() directo lanza RecoveryBlockedError y no conecta', async () => {
    const provider = new MqttLockProvider(config('mqtt'));
    await expect(provider.start()).rejects.toBeInstanceOf(RecoveryBlockedError);
    expect(connectMock).not.toHaveBeenCalled();
  });

  it('open, ping y close lanzan bloqueo y no publican nada', async () => {
    const provider = new MqttLockProvider(config('mqtt'));
    await provider.onModuleInit();
    await expect(provider.open(OPEN_ARGS)).rejects.toBeInstanceOf(RecoveryBlockedError);
    await expect(provider.ping(OPEN_ARGS)).rejects.toBeInstanceOf(RecoveryBlockedError);
    await expect(provider.close(OPEN_ARGS)).rejects.toBeInstanceOf(RecoveryBlockedError);
    expect(connectMock).not.toHaveBeenCalled();
  });

  it('un plan inválido también bloquea (fail-closed)', async () => {
    process.env.RECOVERY_QUEUE_ALLOWLIST = 'no-existe';
    const provider = new MqttLockProvider(config('mqtt'));
    await provider.onModuleInit();
    expect(connectMock).not.toHaveBeenCalled();
    await expect(provider.open(OPEN_ARGS)).rejects.toBeInstanceOf(RecoveryBlockedError);
  });

  it('con LOCK_PROVIDER distinto de mqtt no conecta (sin cambios)', async () => {
    delete process.env.RECOVERY_WORKER_MODE;
    const provider = new MqttLockProvider(config('stub'));
    await provider.onModuleInit();
    expect(connectMock).not.toHaveBeenCalled();
  });
});

describe('MqttLockProvider en modo normal', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    connectMock.mockReset();
    connectMock.mockImplementation(() => fakeClient());
    delete process.env.RECOVERY_WORKER_MODE;
    delete process.env.RECOVERY_QUEUE_ALLOWLIST;
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it('onModuleInit conecta al broker y open publica', async () => {
    const provider = new MqttLockProvider(config('mqtt'));
    await provider.onModuleInit();
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(connectMock.mock.calls[0]![0]).toBe('mqtt://broker.test:1883');
    const res = await provider.open(OPEN_ARGS);
    expect(res.dispatched).toBe(true);
  });
});
