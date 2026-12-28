import webpush from 'web-push';

import { PushService } from '../push.service';

import type { ConfigService } from '@nestjs/config';

type Sub = {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userId: string;
  user: {
    role: string;
    facilities: { facilityId: string }[];
    notificationPrefs?: unknown;
  };
};

/** Prisma simulado: `withTenant` ejecuta la función con un `tx` de mentira. */
function makeService(subs: Sub[], status = 'active') {
  const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
  const findMany = jest.fn().mockResolvedValue(subs);
  const tx = { pushSubscription: { findMany, deleteMany } };
  const prisma = { withTenant: (fn: (t: typeof tx) => unknown) => fn(tx) };
  const keys = webpush.generateVAPIDKeys();
  const config = {
    get: (k: string) =>
      ({
        VAPID_PUBLIC_KEY: keys.publicKey,
        VAPID_PRIVATE_KEY: keys.privateKey,
        VAPID_SUBJECT: 'mailto:test@example.com',
      })[k],
  } as unknown as ConfigService;
  const tenant = { findUnique: jest.fn().mockResolvedValue({ status, deletedAt: null }) };
  // Sin silencio ni agrupado: todo sale al momento.
  const holds = { holdIfNeeded: jest.fn().mockResolvedValue(false) };
  const service = new PushService(
    prisma as never,
    config as never,
    { tenant } as never,
    holds as never,
  );
  return { service, findMany, deleteMany };
}

const sub = (id: string, facilities: string[], notificationPrefs: unknown = {}): Sub => ({
  id,
  userId: id,
  endpoint: `https://push.example.com/${id}`,
  p256dh: 'p',
  auth: 'a',
  user: {
    role: 'manager',
    facilities: facilities.map((facilityId) => ({ facilityId })),
    notificationPrefs,
  },
});

describe('PushService.sendToStaff', () => {
  let send: jest.SpyInstance;

  beforeEach(() => {
    send = jest.spyOn(webpush, 'sendNotification').mockResolvedValue({} as never);
  });
  afterEach(() => send.mockRestore());

  it('solo avisa de los tipos que pueden llegar al móvil', async () => {
    const { service, findMany } = makeService([sub('a', [])]);
    await service.sendToStaff('t1', { type: 'platform.message', title: 'Mensaje' });
    expect(findMany).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    await service.sendToStaff('t1', {
      type: 'lead.created',
      title: 'Contacto nuevo',
      link: '/leads',
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1] as string)).toEqual({
      title: 'Contacto nuevo',
      url: '/leads',
    });
  });

  it('con local, solo a quien ve ese local (o no tiene locales asignados)', async () => {
    const { service } = makeService([sub('todos', []), sub('norte', ['F1']), sub('sur', ['F2'])]);
    await service.sendToStaff('t1', {
      type: 'incident.created',
      title: 'Incidencia',
      facilityId: 'F1',
    });
    const endpoints = send.mock.calls.map((c) => (c[0] as { endpoint: string }).endpoint);
    expect(endpoints).toEqual(['https://push.example.com/todos', 'https://push.example.com/norte']);
  });

  it('respeta lo que cada uno ha elegido; lo nuevo va apagado', async () => {
    const { service } = makeService([
      sub('defecto', []),
      sub('sinContactos', [], { push: { leads: false } }),
      sub('conPagos', [], { push: { payments: true } }),
    ]);
    const to = () => send.mock.calls.map((c) => (c[0] as { endpoint: string }).endpoint);

    await service.sendToStaff('t1', { type: 'lead.created', title: 'Contacto' });
    expect(to()).toEqual(['https://push.example.com/defecto', 'https://push.example.com/conPagos']);

    send.mockClear();
    await service.sendToStaff('t1', { type: 'invoice.paid', title: 'Pagada' });
    expect(to()).toEqual(['https://push.example.com/conPagos']);
  });

  it('un cobro de Redsys sin colocar llega al propietario sin haber elegido nada', async () => {
    const owner = sub('dueno', []);
    owner.user.role = 'owner';
    const muted = sub('duenoSinFacturacion', [], { push: { billing: false } });
    muted.user.role = 'owner';
    const { service } = makeService([owner, muted, sub('gestor', [])]);
    await service.sendToStaff('t1', { type: 'redsys.notice_mismatch', title: 'No coincide' });
    await service.sendToStaff('t1', { type: 'payment.overpaid', title: 'Duplicado' });
    const endpoints = send.mock.calls.map((c) => (c[0] as { endpoint: string }).endpoint);
    expect(endpoints).toEqual(['https://push.example.com/dueno']);
  });

  it('al propietario le llega aunque le queden locales asignados de antes', async () => {
    const owner = sub('dueno', ['F2']);
    owner.user.role = 'owner';
    const { service } = makeService([owner]);
    await service.sendToStaff('t1', {
      type: 'incident.created',
      title: 'Incidencia',
      facilityId: 'F1',
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('un negocio suspendido solo recibe las respuestas de soporte', async () => {
    const { service } = makeService([sub('a', [])], 'suspended');
    await service.sendToStaff('t1', { type: 'lead.created', title: 'Contacto' });
    expect(send).not.toHaveBeenCalled();
    await service.sendToStaff('t1', { type: 'support.reply', title: 'Respuesta' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('con tiempo máximo y caducidad; uno que no responde no retiene a los demás', async () => {
    const { service } = makeService([sub('lento', []), sub('b', [])]);
    let release: () => void = () => undefined;
    send.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({} as never))),
    );
    const done = service.sendToStaff('t1', { type: 'lead.created', title: 'Contacto' });
    await new Promise((r) => setImmediate(r));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][2]).toEqual({ timeout: 10_000, TTL: 86_400 });
    release();
    await done;
  });

  it('no envía a una dirección que no es de un servicio de push, y la borra', async () => {
    const intruder = { ...sub('x', []), endpoint: 'https://interno.local/x' };
    const { service, deleteMany } = makeService([intruder]);
    await service.sendToStaff('t1', { type: 'lead.created', title: 'Contacto' });
    expect(send).not.toHaveBeenCalled();
    expect(deleteMany).toHaveBeenCalledWith({ where: { id: 'x' } });
  });

  it('borra las suscripciones que el navegador ya no acepta', async () => {
    const { service, deleteMany } = makeService([sub('vieja', [])]);
    send.mockRejectedValueOnce(Object.assign(new Error('Gone'), { statusCode: 410 }));
    await service.sendToStaff('t1', { type: 'customer.message', title: 'Mensaje' });
    expect(deleteMany).toHaveBeenCalledWith({ where: { id: 'vieja' } });
  });
});
