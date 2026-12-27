import { ThrottlerStorageService } from '@nestjs/throttler';
import express from 'express';
import request from 'supertest';

import { INBOUND_EMAIL_MAX_FAILURES, inboundEmailBodyParser } from '../http/inbound-email-body';

const SECRET = 'un-secreto-de-pruebas';

function build(secret = SECRET) {
  const storage = new ThrottlerStorageService();
  const app = express();
  app.use('/webhooks/email-inbound', inboundEmailBodyParser(secret, storage));
  app.post('/webhooks/email-inbound', (req, res) => {
    res.json({ length: JSON.stringify(req.body).length });
  });
  return { app, storage };
}

describe('cuerpo del correo entrante', () => {
  const storages: ThrottlerStorageService[] = [];
  const server = (secret?: string) => {
    const built = build(secret);
    storages.push(built.storage);
    return built.app;
  };
  afterAll(() => storages.forEach((s) => s.onApplicationShutdown()));

  const post = (app: express.Express, body: string, secret?: string) => {
    const req = request(app).post('/webhooks/email-inbound').type('application/json');
    if (secret !== undefined) void req.set('x-inbound-secret', secret);
    return req.send(body);
  };

  it.each([
    ['sin secreto', undefined],
    ['con otro secreto', 'otro-secreto-distinto'],
  ])('%s responde 403 sin analizar el cuerpo', async (_name, secret) => {
    // Un JSON roto daría 400 si llegara a analizarse.
    const res = await post(server(), '{esto no es json', secret);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('invalid_inbound_secret');
    expect(res.headers.connection).toBe('close');
  });

  it('sin secreto configurado rechaza todo', async () => {
    const res = await post(server(''), '{}', '');
    expect(res.status).toBe(403);
  });

  it('con el secreto admite un cuerpo mayor que el límite general', async () => {
    const res = await post(server(), JSON.stringify({ text: 'a'.repeat(500_000) }), SECRET);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(500_000);
  });

  it('limita los intentos fallidos sin frenar al que trae el secreto', async () => {
    const app = server();
    for (let i = 0; i < INBOUND_EMAIL_MAX_FAILURES; i++) {
      expect((await post(app, '{}', 'mal')).status).toBe(403);
    }
    expect((await post(app, '{}', 'mal')).status).toBe(429);
    expect((await post(app, '{}', SECRET)).status).toBe(200);
  });
});
