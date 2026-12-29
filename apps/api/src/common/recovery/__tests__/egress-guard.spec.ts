import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

import { S3Client, ListBucketsCommand } from '@aws-sdk/client-s3';
import { createTransport } from 'nodemailer';
import StripeSDK from 'stripe';

import {
  installEgressGuard,
  internalHosts,
  RecoveryModeBlockedError,
  uninstallEgressGuard,
} from '../egress-guard';
import { parseRecoveryMode } from '../recovery-mode';

/** Destinos que no existen (RFC 2606 / 5737): si el freno fallara, no saldría nada. */
const HOST = 'fuera.invalid';
const IP = '203.0.113.10';

const messageOf = (err: unknown): string => {
  const e = err as Error & { cause?: Error; detail?: Error };
  return [e.message, e.cause?.message, e.detail?.message].filter(Boolean).join(' | ');
};

const socketError = (socket: { on: (e: 'error', cb: (err: Error) => void) => unknown }) =>
  new Promise<string>((resolve) => socket.on('error', (err) => resolve(err.message)));

describe('cortafuegos del modo recuperación', () => {
  beforeAll(() => installEgressGuard(internalHosts({})));
  afterAll(() => uninstallEgressGuard());

  it('bloquea TCP y TLS', async () => {
    await expect(socketError(net.connect(80, IP))).resolves.toContain('Modo recuperación');
    await expect(socketError(net.createConnection({ host: HOST, port: 25 }))).resolves.toContain(
      'Modo recuperación',
    );
    await expect(socketError(tls.connect({ host: HOST, port: 443 }))).resolves.toContain(
      'Modo recuperación',
    );
  });

  it('bloquea fetch, http y https', async () => {
    await expect(fetch(`https://${HOST}/`).catch((e) => messageOf(e))).resolves.toContain(
      'Modo recuperación',
    );
    await expect(fetch(`http://${IP}/`).catch((e) => messageOf(e))).resolves.toContain(
      'Modo recuperación',
    );
    await expect(socketError(http.get(`http://${HOST}/`))).resolves.toContain('Modo recuperación');
    await expect(socketError(https.get(`https://${HOST}/`))).resolves.toContain(
      'Modo recuperación',
    );
  });

  it('bloquea los SDK: SMTP, Stripe y S3 externos', async () => {
    const smtp = createTransport({ host: IP, port: 587 });
    await expect(
      smtp.sendMail({ from: 'a@example.com', to: 'b@example.com', text: 'x' }),
    ).rejects.toThrow('Modo recuperación');

    const stripe = new StripeSDK('sk_test_x', { host: HOST, maxNetworkRetries: 0 });
    await expect(stripe.balance.retrieve().catch((e) => messageOf(e))).resolves.toContain(
      'Modo recuperación',
    );

    const s3 = new S3Client({
      endpoint: `https://${HOST}`,
      region: 'us-east-1',
      credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
      maxAttempts: 1,
    });
    await expect(s3.send(new ListBucketsCommand({}))).rejects.toThrow('Modo recuperación');
  });

  it('deja pasar los servicios propios y el propio equipo', async () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      await expect(res.text()).resolves.toBe('ok');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('los servicios propios salen del entorno', () => {
    const hosts = internalHosts({
      DATABASE_URL: 'postgresql://u:p@postgres:5432/x',
      DATABASE_ADMIN_URL: 'postgresql://u:p@postgres:5432/x',
      REDIS_HOST: 'redis',
      MINIO_ENDPOINT: 'minio',
      MINIO_PUBLIC_URL: 'https://files.example.com',
      API_BASE_URL: 'https://api.example.com',
    });
    expect([...hosts]).toEqual(expect.arrayContaining(['postgres', 'redis', 'minio']));
    expect(hosts.has('files.example.com')).toBe(false);
    expect(hosts.has('api.example.com')).toBe(false);
  });

  it('el error dice qué destino se ha bloqueado', () => {
    expect(new RecoveryModeBlockedError(HOST).message).toContain(HOST);
  });
});

describe('RECOVERY_MODE', () => {
  it('apagado por defecto', () => {
    for (const value of [undefined, '', 'false', '0', 'off', 'no']) {
      expect(parseRecoveryMode(value)).toBe(false);
    }
  });

  it('se enciende con true', () => {
    for (const value of ['true', 'TRUE', ' true ', '1', 'on', 'yes']) {
      expect(parseRecoveryMode(value)).toBe(true);
    }
  });

  it('un valor mal escrito impide arrancar en vez de dejar el freno quitado', () => {
    expect(() => parseRecoveryMode('ture')).toThrow();
  });
});
