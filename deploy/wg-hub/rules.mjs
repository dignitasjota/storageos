// Funciones puras del concentrador: validar lo que llega del API, decidir qué peers
// sobran o faltan y escribir las reglas del cortafuegos. Sin efectos: se prueban solas.

export const HUB_CIDR = '10.99.0.1/16';
export const INTERFACE = 'wg0';
export const CHAIN = 'TRST-MAINT';
/** Puerto del SSH del túnel en el gateway (no el 22: ese puede ser el del sistema). */
export const SSH_PORT = 2222;

const KEY_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Una dirección del túnel: 10.99.x.y, nunca la del hub ni la red o el broadcast. */
export function isTunnelAddress(ip) {
  const m = /^10\.99\.(\d{1,3})\.(\d{1,3})$/.exec(ip ?? '');
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a > 255 || b > 255) return false;
  const n = (a << 8) | b;
  return n >= 2 && n <= 0xfffe;
}

export function isWireguardKey(k) {
  return typeof k === 'string' && KEY_RE.test(k);
}

/** Lo que manda el API para una sesión, comprobado. Lanza si algo no cuadra. */
export function validateSession(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('sesión vacía');
  const s = raw;
  if (!UUID_RE.test(s.sessionId ?? '')) throw new Error('sessionId no válido');
  if (!isTunnelAddress(s.gatewayAddress)) throw new Error('gatewayAddress no válida');
  if (!isTunnelAddress(s.technicianAddress)) throw new Error('technicianAddress no válida');
  if (s.gatewayAddress === s.technicianAddress) throw new Error('direcciones repetidas');
  if (!isWireguardKey(s.technicianPublicKey)) throw new Error('technicianPublicKey no válida');
  if (s.gatewayPublicKey !== null && !isWireguardKey(s.gatewayPublicKey)) {
    throw new Error('gatewayPublicKey no válida');
  }
  if (s.gatewayPublicKey !== null && s.gatewayPublicKey === s.technicianPublicKey) {
    throw new Error('claves repetidas');
  }
  // Hasta cuándo vale (el API la manda desde esta versión). Sin ella, hasta que la quiten.
  let expiresAt = null;
  if (s.expiresAt !== undefined && s.expiresAt !== null) {
    expiresAt = typeof s.expiresAt === 'string' ? Date.parse(s.expiresAt) : NaN;
    if (!Number.isFinite(expiresAt)) throw new Error('expiresAt no válida');
  }
  return {
    sessionId: s.sessionId.toLowerCase(),
    gatewayAddress: s.gatewayAddress,
    technicianAddress: s.technicianAddress,
    technicianPublicKey: s.technicianPublicKey,
    gatewayPublicKey: s.gatewayPublicKey ?? null,
    expiresAt,
  };
}

/** Las que aún valen: una vencida se quita aunque el API no conteste. */
export function activeSessions(sessions, now) {
  return sessions.filter((s) => s.expiresAt === null || s.expiresAt > now);
}

/**
 * Lo que queda tras un repaso. El repaso pidió la lista al API en `startGen`; mientras
 * esperaba la respuesta pudo llegar un PUT o un DELETE, que mandan sobre la lista (es más
 * vieja que ellos).
 *
 * @param current Map id → { session, gen } (gen: cuándo se puso).
 * @param fetched sesiones del API, ya comprobadas.
 * @param removed Map id → gen de los DELETE recientes.
 */
export function mergeReconcile(current, fetched, removed, startGen) {
  const next = new Map();
  for (const s of fetched) {
    const gone = removed.get(s.sessionId);
    if (gone !== undefined && gone > startGen) continue; // quitada después de preguntar
    const cur = current.get(s.sessionId);
    next.set(s.sessionId, cur && cur.gen > startGen ? cur : { session: s, gen: startGen });
  }
  for (const [id, cur] of current) {
    // Puesta después de preguntar: el API aún no la contaba.
    if (!next.has(id) && cur.gen > startGen) next.set(id, cur);
  }
  return next;
}

/**
 * Peers que debe tener la interfaz: cada clave con su única dirección permitida. Si dos
 * sesiones reclaman la misma clave o la misma dirección, se queda la primera (lo demás
 * sería dar a un técnico el tráfico de otra sesión).
 */
export function desiredPeers(sessions) {
  const peers = new Map();
  const usedIps = new Set();
  const add = (key, ip) => {
    if (peers.has(key) || usedIps.has(ip)) return false;
    peers.set(key, ip);
    usedIps.add(ip);
    return true;
  };
  for (const s of sessions) {
    if (!add(s.technicianPublicKey, s.technicianAddress)) continue;
    if (s.gatewayPublicKey) add(s.gatewayPublicKey, s.gatewayAddress);
  }
  return peers;
}

/** Qué cambiar en la interfaz para llegar a `desired`. */
export function diffPeers(current, desired) {
  const set = [];
  const remove = [];
  for (const [key, ip] of desired) {
    if (current.get(key) !== `${ip}/32`) set.push({ key, allowedIp: `${ip}/32` });
  }
  for (const key of current.keys()) if (!desired.has(key)) remove.push(key);
  return { set, remove };
}

/** Lee `wg show wg0 allowed-ips`: `<clave>\t<ip/32> …` por línea. */
export function parseAllowedIps(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    const [key, ips = ''] = line.trim().split('\t');
    if (key && isWireguardKey(key)) out.set(key, ips.trim().split(' ')[0] ?? '');
  }
  return out;
}

/**
 * Reglas de la cadena propia para `iptables-restore --noflush`: la cadena se rehace
 * entera de una vez. Solo pasa el técnico de una sesión al puerto del SSH del túnel del
 * gateway de esa misma sesión (y sus respuestas); lo demás que entra por el túnel se tira.
 */
export function buildRestore(sessions) {
  const lines = ['*filter', `:${CHAIN} - [0:0]`];
  lines.push(`-A ${CHAIN} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`);
  for (const s of sessions) {
    if (!s.gatewayPublicKey) continue;
    lines.push(
      `-A ${CHAIN} -i ${INTERFACE} -o ${INTERFACE} -s ${s.technicianAddress}/32 -d ${s.gatewayAddress}/32 -p tcp --dport ${SSH_PORT} -m conntrack --ctstate NEW -j ACCEPT`,
    );
  }
  lines.push(`-A ${CHAIN} -j DROP`, 'COMMIT', '');
  return lines.join('\n');
}
