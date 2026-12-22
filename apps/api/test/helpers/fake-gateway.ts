import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';

import request from 'supertest';

import { gatewaySigningString } from '../../src/modules/access/gateway/gateway-signature';

import type { INestApplication } from '@nestjs/common';
import type { AdminGatewayDto, GatewayOrderDto, GatewayOrdersDto } from '@storageos/shared';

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

  /** La lista de fichas que ha leído de una controladora. */
  inventory(controllerId: string, refs: string[], at: Date = new Date()): request.Test {
    return this.post('inventory', { controllerId, at: at.toISOString(), refs });
  }

  /** Un aviso en directo de una puerta. */
  alert(
    controllerId: string,
    door: number,
    kind: 'forced' | 'held_open' | 'tamper' | 'duress',
    at: Date = new Date(),
  ): request.Test {
    return this.post('alerts', { controllerId, door, kind, at: at.toISOString() });
  }

  /** Estado del equipo con el reloj de cada controladora. */
  status(
    controllers: {
      id: string;
      online: boolean;
      clockOffsetSeconds?: number;
      foundAddress?: string;
      certChanged?: boolean;
      certFingerprint?: string;
    }[],
  ): request.Test {
    return this.post('status', { version: '1', health: {}, controllers });
  }

  async orders(wait = 0): Promise<GatewayOrderDto[]> {
    const res = await this.get(`orders?wait=${wait}`).expect(200);
    return (res.body as GatewayOrdersDto).orders;
  }

  async report(
    orders: { id: string }[],
    status: 'delivered' | 'applied' | 'failed' | 'unconfirmed',
    error?: string,
    detail?: string,
  ): Promise<number> {
    const res = await this.post('results', {
      results: orders.map((o) => ({
        id: o.id,
        status,
        ...(error ? { error } : {}),
        ...(detail ? { detail } : {}),
      })),
    }).expect(200);
    return res.body.accepted as number;
  }

  /** Los registros del agente que ha pedido una orden `support_logs`. */
  supportLogs(orderId: string, text: string): request.Test {
    return this.post('support/logs', { orderId, text });
  }
}

type ControllerSpec = {
  name: string;
  doors: { door: number; name: string; type?: string; unitId?: string }[];
};

/**
 * Un local con gateway que funciona: recoge órdenes y las da por hechas hasta `stop()`.
 * Las controladoras de `broken` no contestan.
 */
export async function runGateway(
  app: INestApplication,
  superadmin: { Authorization: string },
  args: { tenantId: string; facilityId: string; controllers: ControllerSpec[] },
) {
  const http = () => request(app.getHttpServer());
  const base = `/admin/tenants/${args.tenantId}/gateways`;
  const created = await http()
    .post(base)
    .set(superadmin)
    .send({ facilityId: args.facilityId, name: 'Gateway' })
    .expect(201);
  const gateway = new FakeGateway(app);
  await gateway.enrol(created.body.code as string);
  let dto = created.body.gateway as AdminGatewayDto;
  for (const c of args.controllers) {
    const res = await http()
      .post(`${base}/${gateway.id}/controllers`)
      .set(superadmin)
      .send({
        name: c.name,
        address: 'https://192.168.1.50',
        username: 'admin',
        password: 'x1y2z3',
      })
      .expect(201);
    const id = (res.body as AdminGatewayDto).controllers.at(-1)!.id;
    for (const door of c.doors) {
      const added = await http()
        .post(`${base}/${gateway.id}/controllers/${id}/doors`)
        .set(superadmin)
        .send(door)
        .expect(201);
      dto = added.body as AdminGatewayDto;
    }
  }
  const controllerId = (name: string) => dto.controllers.find((c) => c.name === name)!.id;
  const doorId = (name: string) =>
    dto.controllers.flatMap((c) => c.doors).find((d) => d.name === name)!.deviceId;

  const broken = new Set<string>();
  let running = true;
  let failed: unknown;
  const status = () =>
    gateway
      .post('status', {
        version: '1',
        health: {},
        controllers: dto.controllers.map((c) => ({ id: c.id, online: !broken.has(c.id) })),
      })
      .expect(200);
  await status();
  const loop = (async () => {
    while (running) {
      const orders = await gateway.orders(0);
      const ok = orders.filter((o) => !broken.has(o.controllerId));
      const ko = orders.filter((o) => broken.has(o.controllerId));
      if (ok.length > 0) await gateway.report(ok, 'applied');
      if (ko.length > 0) await gateway.report(ko, 'unconfirmed', 'No responde');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })().catch((err: unknown) => {
    failed = err; // se dice al parar: aquí tumbaría la prueba entera
  });
  return {
    gateway,
    base: `${base}/${gateway.id}`,
    controllerId,
    doorId,
    /** Corta o devuelve la conexión de una controladora. */
    async setBroken(name: string, off: boolean) {
      if (off) broken.add(controllerId(name));
      else broken.delete(controllerId(name));
      await status();
    },
    async stop() {
      running = false;
      await loop;
      if (failed) throw failed;
    },
  };
}
