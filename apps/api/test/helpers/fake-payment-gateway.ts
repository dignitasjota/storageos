import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo } from 'node:net';

import { Logger } from '@nestjs/common';

/** Petición tal como llegó al servidor simulado. */
export interface GatewayRequest {
  method: string;
  /** Dominio de la pasarela al que iba dirigida. */
  host: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

/**
 * Qué contesta la pasarela:
 *  - `status` con `json` o `text`: una respuesta normal;
 *  - `cut`: recibe la petición y corta la conexión sin contestar;
 *  - `cutBody`: empieza a contestar y corta a medias;
 *  - `hang`: no contesta nunca (tiempo agotado en el cliente).
 */
export type GatewayReply =
  | { status: number; json?: unknown; text?: string }
  | 'cut'
  | 'cutBody'
  | 'hang';

/** Tiempo de espera que ven los clientes tras `shortTimeouts()`. */
const SHORT_TIMEOUT_MS = 200;
const HOST_PREFIX = '/__host/';

/**
 * Pasarela simulada: un servidor HTTP local de verdad, para que los clientes
 * recorran su código real (cabeceras, cuerpo, tiempos de espera, lectura de la
 * respuesta). Durante la prueba, `fetch` lleva aquí las peticiones a los
 * dominios indicados y RECHAZA cualquier otra: nada sale a internet.
 *
 * Los clientes se simulan solos con `NODE_ENV=test`; `start()` lo cambia
 * mientras dura la suite. El código de producto no sabe nada de este servidor.
 */
export class FakeGateway {
  readonly requests: GatewayRequest[] = [];
  /** Tiempos de espera que han pedido los clientes (ms), con `shortTimeouts()`. */
  readonly askedTimeouts: number[] = [];

  private handler: (req: GatewayRequest) => GatewayReply = () => ({ status: 500, text: '' });
  private server?: Server;
  private readonly realFetch = global.fetch;
  private readonly savedEnv: Record<string, string | undefined> = {};

  constructor(private readonly hosts: string[]) {}

  get port(): number {
    return (this.server?.address() as AddressInfo).port;
  }

  async start(): Promise<void> {
    for (const name of [
      'NODE_ENV',
      'GOCARDLESS_MODE',
      'REDSYS_MODE',
      'STRIPE_CONNECT_MODE',
      'WHATSAPP_BUSINESS_MODE',
    ]) {
      this.savedEnv[name] = process.env[name];
      delete process.env[name];
    }
    process.env.NODE_ENV = 'development';
    // Los clientes avisan en el registro de cada fallo: aquí son los esperados.
    Logger.overrideLogger(false);
    this.server = createServer((req, res) => void this.serve(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    global.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!this.hosts.includes(url.host)) {
        return Promise.reject(new Error(`petición a un dominio no previsto: ${url.host}`));
      }
      return this.realFetch(
        `http://127.0.0.1:${this.port}${HOST_PREFIX}${url.host}${url.pathname}${url.search}`,
        init,
      );
    };
  }

  async stop(): Promise<void> {
    global.fetch = this.realFetch;
    for (const [name, value] of Object.entries(this.savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  /** Antes de cada prueba: sin peticiones y con la respuesta indicada. */
  reply(handler: GatewayReply | ((req: GatewayRequest) => GatewayReply)): void {
    this.requests.length = 0;
    this.askedTimeouts.length = 0;
    this.handler = typeof handler === 'function' ? handler : () => handler;
  }

  /** Una respuesta por petición, en orden; la última se repite. */
  replyInOrder(...replies: GatewayReply[]): void {
    let i = 0;
    this.reply(() => replies[Math.min(i++, replies.length - 1)]!);
  }

  /**
   * Acorta la espera de los clientes para no tardar 20 s por prueba, anotando
   * cuánto habían pedido. Se deshace con `jest.restoreAllMocks()`.
   */
  shortTimeouts(): void {
    const real = AbortSignal.timeout.bind(AbortSignal);
    jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      this.askedTimeouts.push(ms);
      return real(Math.min(ms, SHORT_TIMEOUT_MS));
    });
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = req.url ?? '/';
    const routed = raw.startsWith(HOST_PREFIX) ? raw.slice(HOST_PREFIX.length) : null;
    const slash = routed?.indexOf('/') ?? -1;
    const request: GatewayRequest = {
      method: req.method ?? '',
      host: routed ? routed.slice(0, slash) : (req.headers.host ?? ''),
      path: routed ? routed.slice(slash) : raw,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    this.requests.push(request);
    const reply = this.handler(request);
    if (reply === 'hang') return;
    if (reply === 'cut') {
      req.socket.destroy();
      return;
    }
    if (reply === 'cutBody') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' });
      res.write('{"id":', () => req.socket.destroy());
      return;
    }
    res.writeHead(reply.status, {
      'content-type': reply.json !== undefined ? 'application/json' : 'text/html',
    });
    res.end(reply.json !== undefined ? JSON.stringify(reply.json) : (reply.text ?? ''));
  }
}

/** Página de error de un intermediario (proxy, CDN): no es la pasarela quien contesta. */
export const HTML_ERROR = '<html><body><h1>502 Bad Gateway</h1></body></html>';
