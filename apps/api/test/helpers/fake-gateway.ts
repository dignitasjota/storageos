import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';

import request from 'supertest';

import { gatewaySigningString } from '../../src/modules/access/gateway/gateway-signature';

import type { INestApplication } from '@nestjs/common';
import type { GatewayOrderDto, GatewayOrdersDto } from '@storageos/shared';

/** El programa del gateway, en pequeño: firma como el de verdad y no hace nada más. */
export class FakeGateway {
  id = '';
  readonly publicKey: string;
  private readonly privateKey: KeyObject;
  /** Diferencia de su reloj con el nuestro, en segundos. */
  clockSkew = 0;

  constructor(private readonly app: INestApplication) {
    const pair = generateKeyPairSync('ed25519');
    this.privateKey = pair.privateKey;
    this.publicKey = Buffer.from(
      pair.publicKey.export({ format: 'jwk' }).x as string,
      'base64url',
    ).toString('base64');
  }

  private call(method: 'GET' | 'POST', route: string, payload?: unknown): request.Test {
    const path = `/v1/gateway/${route}`;
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000) + this.clockSkew);
    const signature = sign(
      null,
      Buffer.from(gatewaySigningString({ method, path, timestamp, body: Buffer.from(body) })),
      this.privateKey,
    ).toString('base64');
    const http = request(this.app.getHttpServer());
    const req = (method === 'GET' ? http.get(path) : http.post(path))
      .set('X-Gateway-Time', timestamp)
      .set('X-Gateway-Signature', signature);
    if (this.id) void req.set('X-Gateway-Id', this.id);
    return payload === undefined ? req : req.set('Content-Type', 'application/json').send(body);
  }

  get(route: string): request.Test {
    return this.call('GET', route);
  }

  post(route: string, payload: unknown): request.Test {
    return this.call('POST', route, payload);
  }

  async enrol(code: string): Promise<request.Response> {
    const res = await this.post('enrol', { code, publicKey: this.publicKey, version: '0.1.0' });
    if (res.status === 200) this.id = res.body.gatewayId as string;
    return res;
  }

  async orders(wait = 0): Promise<GatewayOrderDto[]> {
    const res = await this.get(`orders?wait=${wait}`).expect(200);
    return (res.body as GatewayOrdersDto).orders;
  }

  async report(
    orders: { id: string }[],
    status: 'delivered' | 'applied' | 'failed' | 'unconfirmed',
    error?: string,
  ): Promise<number> {
    const res = await this.post('results', {
      results: orders.map((o) => ({ id: o.id, status, ...(error ? { error } : {}) })),
    }).expect(200);
    return res.body.accepted as number;
  }
}
