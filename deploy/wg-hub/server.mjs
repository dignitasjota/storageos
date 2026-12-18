// Concentrador WireGuard del mantenimiento de los gateways (contenedor `wg-hub`).
//
// - Levanta `wg0` (10.99.0.1/16) en el puerto UDP 51820 con la clave de WG_HUB_PRIVATE_KEY.
// - El API le dice qué sesiones hay (PUT/DELETE /sessions/:id) y él, además, se las pide
//   cada minuto (GET /v1/internal/gateway-maintenance/peers): si un aviso se pierde, se
//   arregla solo, y una sesión vencida desaparece aunque nadie la cierre.
// - Cortafuegos: lo que entra por el túnel no llega al contenedor ni sale a ninguna red; solo
//   pasa el técnico de cada sesión al puerto 22 del gateway de esa sesión.
//
// Sin dependencias: Node, `ip`, `wg` e `iptables-restore`. Necesita el módulo WireGuard
// cargado en el servidor (`modprobe wireguard`).

import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildRestore,
  CHAIN,
  desiredPeers,
  diffPeers,
  HUB_CIDR,
  INTERFACE,
  isWireguardKey,
  parseAllowedIps,
  validateSession,
} from './rules.mjs';

const PRIVATE_KEY = (process.env.WG_HUB_PRIVATE_KEY ?? '').trim();
const TOKEN = (process.env.INTERNAL_API_TOKEN ?? '').trim();
const API_URL = (process.env.API_INTERNAL_URL ?? 'http://api:3001').replace(/\/$/, '');
const HTTP_PORT = Number(process.env.PORT ?? 8080);
const LISTEN_PORT = Number(process.env.WG_LISTEN_PORT ?? 51820);
const RECONCILE_MS = 60_000;

function log(msg) {
  console.log(`${new Date().toISOString()} ${msg}`);
}

if (!isWireguardKey(PRIVATE_KEY)) {
  console.error(
    'Falta WG_HUB_PRIVATE_KEY (clave privada WireGuard, base64 de 32 bytes: `wg genkey`).',
  );
  process.exit(1);
}
if (TOKEN.length < 32) {
  console.error('Falta INTERNAL_API_TOKEN (el mismo que el API, 32 caracteres o más).');
  process.exit(1);
}

function run(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: 15_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args[0] ?? ''}: ${stderr.trim() || err.message}`));
      else resolve(stdout);
    });
    // Si el programa sale sin leer, que no tumbe el proceso: ya lo dice su error.
    child.stdin.on('error', () => {});
    if (input !== undefined) child.stdin.end(input);
  });
}

async function interfaceExists() {
  try {
    await run('ip', ['link', 'show', INTERFACE]);
    return true;
  } catch {
    return false;
  }
}

async function ensureInterface() {
  if (!(await interfaceExists())) {
    try {
      await run('ip', ['link', 'add', INTERFACE, 'type', 'wireguard']);
    } catch (err) {
      console.error(
        `No se pudo crear ${INTERFACE} (${err.message}). Carga el módulo en el servidor: ` +
          '`sudo modprobe wireguard` (ver docs/DEPLOYMENT.md §302).',
      );
      process.exit(1);
    }
  }
  // La clave va en un fichero 0600 que se borra en el acto, nunca en los argumentos. (Node
  // pasa la entrada estándar como socket y `wg` no puede abrir `/dev/stdin` sobre él.)
  const keyFile = join(tmpdir(), `wg-hub-${randomBytes(8).toString('hex')}`);
  writeFileSync(keyFile, `${PRIVATE_KEY}\n`, { mode: 0o600 });
  try {
    await run('wg', ['set', INTERFACE, 'listen-port', String(LISTEN_PORT), 'private-key', keyFile]);
  } finally {
    rmSync(keyFile, { force: true });
  }
  await run('ip', ['address', 'replace', HUB_CIDR, 'dev', INTERFACE]);
  await run('ip', ['link', 'set', INTERFACE, 'up']);
}

/** Enganches fijos: nada del túnel al contenedor, y todo lo reenviado pasa por la cadena. */
async function ensureFirewall() {
  await run('iptables-restore', ['--noflush'], buildRestore([]));
  const once = async (table, args) => {
    try {
      await run('iptables', ['-C', table, ...args]);
    } catch {
      await run('iptables', ['-I', table, '1', ...args]);
    }
  };
  await once('INPUT', ['-i', INTERFACE, '-j', 'DROP']);
  await once('FORWARD', ['-i', INTERFACE, '-j', CHAIN]);
  await once('FORWARD', ['-o', INTERFACE, '-j', CHAIN]);
}

/** Sesiones que debe tener ahora (id → sesión comprobada). */
let sessions = new Map();
let applying = Promise.resolve();

function apply() {
  applying = applying.then(applyNow, applyNow);
  return applying;
}

async function applyNow() {
  const list = [...sessions.values()];
  const current = parseAllowedIps(await run('wg', ['show', INTERFACE, 'allowed-ips']));
  const { set, remove } = diffPeers(current, desiredPeers(list));
  for (const key of remove) await run('wg', ['set', INTERFACE, 'peer', key, 'remove']);
  for (const p of set) {
    await run('wg', ['set', INTERFACE, 'peer', p.key, 'allowed-ips', p.allowedIp]);
  }
  await run('iptables-restore', ['--noflush'], buildRestore(list));
  if (set.length + remove.length > 0) {
    log(`peers: ${set.length} puestos, ${remove.length} quitados (${list.length} sesiones)`);
  }
}

async function reconcile() {
  try {
    const res = await fetch(`${API_URL}/v1/internal/gateway-maintenance/peers`, {
      headers: { 'x-internal-token': TOKEN },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`el API respondió ${res.status}`);
    const raw = await res.json();
    if (!Array.isArray(raw)) throw new Error('respuesta inesperada');
    const next = new Map();
    for (const item of raw) {
      try {
        const s = validateSession(item);
        next.set(s.sessionId, s);
      } catch (err) {
        log(`sesión descartada: ${err.message}`);
      }
    }
    sessions = next;
    await apply();
  } catch (err) {
    // Sin API se queda como está: las sesiones vencen en el gateway por su cuenta.
    log(`repaso: ${err.message}`);
  }
}

function authorized(req) {
  const sent = req.headers['x-internal-token'];
  if (typeof sent !== 'string' || sent.length !== TOKEN.length) return false;
  return timingSafeEqual(Buffer.from(sent), Buffer.from(TOKEN));
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 16_384) reject(new Error('demasiado grande'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://hub');
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
    if (!authorized(req)) return send(res, 401, { error: 'no autorizado' });
    if (req.method === 'GET' && url.pathname === '/info') {
      const publicKey = (await run('wg', ['show', INTERFACE, 'public-key'])).trim();
      return send(res, 200, { publicKey, sessions: sessions.size });
    }
    const m = /^\/sessions\/([^/]+)$/.exec(url.pathname);
    if (m && req.method === 'PUT') {
      const s = validateSession(JSON.parse(await readBody(req)));
      if (s.sessionId !== decodeURIComponent(m[1]).toLowerCase()) {
        return send(res, 400, { error: 'el id no coincide' });
      }
      sessions.set(s.sessionId, s);
      await apply();
      return send(res, 200, { ok: true });
    }
    if (m && req.method === 'DELETE') {
      sessions.delete(decodeURIComponent(m[1]).toLowerCase());
      await apply();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'no existe' });
  } catch (err) {
    log(`petición: ${err.message}`);
    return send(res, 400, { error: err.message });
  }
});

await ensureInterface();
await ensureFirewall();
await reconcile();
setInterval(reconcile, RECONCILE_MS).unref();
server.listen(HTTP_PORT, () =>
  log(`concentrador listo: UDP ${LISTEN_PORT}, control en ${HTTP_PORT}`),
);

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}
