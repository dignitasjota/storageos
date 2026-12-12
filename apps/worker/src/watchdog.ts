import { Worker } from 'node:worker_threads';

/**
 * Si el proceso se queda colgado (el bucle de eventos bloqueado), Docker no lo
 * reinicia: el healthcheck solo lo marca. Un hilo aparte espera señales del
 * hilo principal y, si dejan de llegar, mata el proceso para que Docker
 * (`restart: unless-stopped`) levante otro.
 */
const THREAD = `
const { parentPort, workerData } = require('node:worker_threads');
let last = Date.now();
parentPort.on('message', () => { last = Date.now(); });
setInterval(() => {
  if (Date.now() - last > workerData.maxStallMs) {
    process.stderr.write('watchdog: el proceso lleva demasiado sin responder; se reinicia\\n');
    process.kill(process.pid, 'SIGKILL');
  }
}, workerData.everyMs);
`;

export function startWatchdog(options: { maxStallMs?: number; everyMs?: number } = {}): Worker {
  const { maxStallMs = 5 * 60_000, everyMs = 10_000 } = options;
  const thread = new Worker(THREAD, { eval: true, workerData: { maxStallMs, everyMs } });
  thread.unref();
  setInterval(() => thread.postMessage('alive'), everyMs).unref();
  return thread;
}
