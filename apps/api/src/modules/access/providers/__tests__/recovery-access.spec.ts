import { RecoveryBlockedError } from '../../../../common/recovery/recovery-gate';
import { CameraControlService } from '../../../cameras/camera-control.service';
import { AccessIntegrationsService } from '../../access-integrations.service';
import { GatewayAgentService } from '../../gateway/gateway-agent.service';
import { GatewayLockProvider } from '../gateway-lock.provider';
import { HttpLockProvider } from '../http-lock.provider';
import { LockProviderRegistry } from '../lock-provider.registry';
import { StubLockProvider } from '../stub-lock.provider';

const SAVED = { ...process.env };
const RECOVERY = { RECOVERY_WORKER_MODE: 'true' };
const NORMAL = { RECOVERY_WORKER_MODE: 'false' };
const ARGS = { tenantId: 't', deviceId: 'd', controlUrl: 'https://x.test/open' };

function instanceOf<T extends object>(
  klass: { prototype: T },
  props: Record<string, unknown> = {},
): T {
  return Object.assign(Object.create(klass.prototype), props) as T;
}

afterEach(() => {
  process.env = { ...SAVED };
});

describe('LockProviderRegistry en modo recuperación', () => {
  function registry(): {
    reg: LockProviderRegistry;
    http: { open: jest.Mock; close: jest.Mock; ping: jest.Mock };
  } {
    const http = { open: jest.fn(), close: jest.fn(), ping: jest.fn(), name: 'http' };
    const config = { get: () => 'stub' };
    const reg = new LockProviderRegistry(
      config as never,
      {} as StubLockProvider,
      {} as never,
      http as never,
      {} as GatewayLockProvider,
    );
    return { reg, http };
  }

  it('no llama al proveedor real: abrir, cerrar y comprobar responden «no enviado»', async () => {
    process.env = { ...SAVED, ...RECOVERY };
    const { reg, http } = registry();
    const lock = reg.resolve('http');
    expect(await lock.open(ARGS)).toMatchObject({ dispatched: false });
    expect(await lock.close(ARGS)).toMatchObject({ dispatched: false });
    expect(await lock.ping(ARGS)).toEqual({ supported: false, online: false });
    expect(http.open).not.toHaveBeenCalled();
    expect(http.close).not.toHaveBeenCalled();
    expect(http.ping).not.toHaveBeenCalled();
  });

  it('en modo normal usa el proveedor del dispositivo', async () => {
    process.env = { ...SAVED, ...NORMAL };
    const { reg, http } = registry();
    http.open.mockResolvedValue({ dispatched: true });
    expect(await reg.resolve('http').open(ARGS)).toEqual({ dispatched: true });
    expect(http.open).toHaveBeenCalledTimes(1);
  });
});

describe('proveedores de cerradura: guarda propia', () => {
  it('HTTP: open y ping lanzan RecoveryBlockedError sin salir a la red', async () => {
    process.env = { ...SAVED, ...RECOVERY };
    const provider = instanceOf(HttpLockProvider);
    await expect(provider.open(ARGS)).rejects.toBeInstanceOf(RecoveryBlockedError);
    await expect(provider.ping(ARGS)).rejects.toBeInstanceOf(RecoveryBlockedError);
  });

  it('stub: open lanza en recuperación y en normal devuelve dispatched', async () => {
    process.env = { ...SAVED, ...RECOVERY };
    const stub = instanceOf(StubLockProvider, { logger: { warn: jest.fn() } });
    await expect(stub.open(ARGS)).rejects.toBeInstanceOf(RecoveryBlockedError);
    process.env = { ...SAVED, ...NORMAL };
    await expect(stub.open(ARGS)).resolves.toMatchObject({ dispatched: true });
  });

  it('gateway: open no crea ningún pedido en recuperación', async () => {
    process.env = { ...SAVED, ...RECOVERY };
    const create = jest.fn();
    const provider = instanceOf(GatewayLockProvider, { admin: { accessOrder: { create } } });
    await expect(provider.open(ARGS)).rejects.toBeInstanceOf(RecoveryBlockedError);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('invoice_paid en modo recuperación', () => {
  it('no reactiva accesos ni emite credenciales', async () => {
    process.env = { ...SAVED, ...RECOVERY };
    const restore = jest.fn();
    const own = jest.fn();
    const issue = jest.fn();
    const svc = instanceOf(AccessIntegrationsService, {
      logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
      restoreIfDebtCleared: restore,
      hasOwnCredential: own,
      issueCredential: issue,
      serialized: jest.fn(),
    });
    await svc.onInvoicePaid({ tenantId: 't', customerId: 'c', entityId: 'i' } as never);
    expect(restore).not.toHaveBeenCalled();
    expect(own).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
  });

  it('en modo normal sigue reactivando el acceso', async () => {
    process.env = { ...SAVED, ...NORMAL };
    const restore = jest.fn().mockResolvedValue(undefined);
    const svc = instanceOf(AccessIntegrationsService, {
      logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
      restoreIfDebtCleared: restore,
      serialized: jest.fn().mockResolvedValue(undefined),
    });
    await svc.onInvoicePaid({ tenantId: 't', customerId: 'c', entityId: 'i' } as never);
    expect(restore).toHaveBeenCalledTimes(1);
  });
});

describe('gateway de accesos y cámaras en modo recuperación', () => {
  it('el gateway no recibe pedidos y no se marca nada como entregado', async () => {
    process.env = { ...SAVED, ...RECOVERY };
    const agent = instanceOf(GatewayAgentService);
    const result = await agent.poll(
      {} as never,
      { waitMs: 0, configVersion: 'v9' },
      () => undefined,
    );
    expect(result).toEqual({ orders: [], configVersion: 'v9' });
  });

  it('snapshot y armado de cámara no envían nada', async () => {
    process.env = { ...SAVED, ...RECOVERY };
    const resolve = jest.fn();
    const svc = instanceOf(CameraControlService, { resolve });
    await expect(svc.snapshot('t', 'd')).resolves.toMatchObject({ dispatched: false });
    await expect(svc.arm('t', 'd')).resolves.toMatchObject({ dispatched: false });
    await expect(svc.disarm('t', 'd')).resolves.toMatchObject({ dispatched: false });
    expect(resolve).not.toHaveBeenCalled();
  });
});
