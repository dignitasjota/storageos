import dns from 'node:dns';
import net from 'node:net';
import { networkInterfaces } from 'node:os';

import {
  installEgressGuard,
  internalHosts,
  uninstallEgressGuard,
} from '../../../../common/recovery/egress-guard';
import { SmtpEmailProvider } from '../smtp.provider';

/**
 * En staging, Mailpit es otro contenedor: su nombre resuelve a una IP privada.
 * Nodemailer resolvía el nombre y abría la conexión contra la IP, y el bloqueo de
 * salida (que admite nombres) la cortaba.
 */
const IP = Object.values(networkInterfaces())
  .flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

/** Lo mínimo de SMTP para aceptar un mensaje. */
function fakeSmtp(received: string[]): net.Server {
  return net.createServer((socket) => {
    let data = false;
    socket.write('220 fake\r\n');
    socket.on('data', (chunk) => {
      const text = chunk.toString();
      if (data) {
        received.push(text);
        if (text.includes('\r\n.\r\n')) {
          data = false;
          socket.write('250 ok\r\n');
        }
        return;
      }
      if (text.startsWith('DATA')) {
        data = true;
        socket.write('354 go\r\n');
      } else if (text.startsWith('QUIT')) socket.end('221 bye\r\n');
      else socket.write('250 ok\r\n');
    });
  });
}

const connectError = (host: string, port: number) =>
  new Promise<string>((resolve) => {
    const socket = net.connect(port, host);
    socket.on('error', (e) => resolve(e.message));
    socket.on('connect', () => {
      socket.destroy();
      resolve('conectado');
    });
  });

describe('SMTP en staging con el bloqueo de salida', () => {
  const before = process.env.APP_ENV;
  const received: string[] = [];
  let server: net.Server;
  let port: number;

  beforeAll(async () => {
    expect(IP).toBeDefined();
    server = fakeSmtp(received);
    await new Promise<void>((r) => server.listen(0, IP, r));
    port = (server.address() as net.AddressInfo).port;

    const lookup = dns.lookup.bind(dns) as (...a: unknown[]) => void;
    jest.spyOn(dns, 'lookup').mockImplementation(((host: string, ...rest: unknown[]) => {
      if (host !== 'staging-mailpit') return lookup(host, ...rest);
      const cb = rest.at(-1) as (...a: unknown[]) => void;
      const all = (rest[0] as { all?: boolean } | undefined)?.all;
      process.nextTick(() => (all ? cb(null, [{ address: IP, family: 4 }]) : cb(null, IP, 4)));
    }) as never);
    jest
      .spyOn(dns.Resolver.prototype, 'resolve4')
      .mockImplementation(((host: string, cb: (e: Error | null, a?: string[]) => void) =>
        cb(null, host === 'staging-mailpit' ? [IP!] : [])) as never);
    jest
      .spyOn(dns.Resolver.prototype, 'resolve6')
      .mockImplementation(((_: string, cb: (e: null, a: string[]) => void) =>
        cb(null, [])) as never);

    process.env.APP_ENV = 'staging';
    installEgressGuard(internalHosts({ APP_ENV: 'staging', SMTP_HOST: 'staging-mailpit' }));
  });

  afterAll(async () => {
    uninstallEgressGuard();
    jest.restoreAllMocks();
    if (before === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = before;
    await new Promise<void>((r) => server.close(() => r()));
  });

  const provider = (host: string) => {
    const values: Record<string, unknown> = {
      SMTP_HOST: host,
      SMTP_PORT: port,
      SMTP_SECURE: false,
      EMAIL_FROM_ADDRESS: 'no-reply@staging.test',
      EMAIL_FROM_NAME: 'Staging',
    };
    const p = new SmtpEmailProvider({ get: (k: string) => values[k] } as never);
    p.onModuleInit();
    return p;
  };
  const mail = { to: 'inquilino@example.invalid', subject: 'Prueba', html: 'Hola', text: 'Hola' };

  it('envía a Mailpit por su nombre', async () => {
    const p = provider('staging-mailpit');
    await expect(p.send(mail)).resolves.toEqual({ providerMessageId: expect.any(String) });
    expect(received.join('')).toContain('Prueba');
    await p.close();
  });

  it('sigue bloqueando cualquier otro destino, también su misma IP', async () => {
    for (const host of [IP!, 'postgres', 'redis', 'api.trasteros.pro', 'smtp-relay.brevo.com']) {
      await expect(connectError(host, port)).resolves.toBe(
        `Staging: conexión saliente bloqueada hacia ${host}`,
      );
    }
    const p = provider('smtp-relay.brevo.com');
    await expect(p.send(mail)).rejects.toThrow('conexión saliente bloqueada');
    await p.close();
  });
});
