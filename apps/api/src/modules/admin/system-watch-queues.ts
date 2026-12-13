import { adminQueueLabel } from '@storageos/shared';

import { jobFailedAt } from '../queues/failed-jobs';

import type { QueueInspectorService, WaitingSample } from './queue-inspector.service';
import type { Queue } from 'bullmq';

export interface SystemProblem {
  /** Identifica el problema entre pasadas. */
  id: string;
  title: string;
  message: string;
  /** Cada cuánto repetirlo (si no, el ritmo general). */
  repeatMinutes?: number;
  /** Los de un mismo grupo se cuentan en una sola frase (`id` sigue siendo suyo). */
  missedTask?: string;
  /** Redis está tan lleno que explica que el worker no dé señales. */
  redisFull?: boolean;
}

const MINUTE = 60_000;
/** Una cola pausada más de esto se da por olvidada. */
const PAUSED_MAX_MS = 60 * MINUTE;
/** Fallidos en una hora a partir de los cuales hay que mirar. */
const FAILED_PER_HOUR = 20;
/** «Crece» si ha subido en las últimas muestras seguidas y ya hay bastante esperando. */
const GROWING_SAMPLES = 4;
const GROWING_MIN_WAITING = 100;
const GROWING_MAX_AGE_MS = 30 * MINUTE;

/** Muestras de la más nueva a la más antigua. */
export function isQueueGrowing(samples: WaitingSample[], now: number): boolean {
  const last = samples.slice(0, GROWING_SAMPLES);
  if (last.length < GROWING_SAMPLES) return false;
  const newest = last[0]!;
  if (newest.waiting < GROWING_MIN_WAITING || now - newest.at > GROWING_MAX_AGE_MS) return false;
  return last.every((s, i) => i === 0 || last[i - 1]!.waiting > s.waiting);
}

/** Las colas de SEO hacen trabajos largos y de uno en uno. */
const SLOW_QUEUE = /^seo/;

const waitingLimit = (queue: string) => (SLOW_QUEUE.test(queue) ? 6 * 60 : 60) * MINUTE;
const activeLimit = (queue: string) => (SLOW_QUEUE.test(queue) ? 3 * 60 : 30) * MINUTE;
const minutesText = (ms: number) => {
  const minutes = Math.round(ms / MINUTE);
  return minutes < 120 ? `${minutes} minutos` : `${Math.round(minutes / 60)} horas`;
};

/**
 * Colas pausadas u olvidadas, trabajos que esperan o llevan activos demasiado,
 * colas sin nadie que las atienda y picos de fallos. Con el worker caído solo
 * se mira lo que no es consecuencia de eso.
 */
export async function queueProblems(
  inspector: QueueInspectorService,
  queue: Queue,
  options: { workerDown: boolean; now: number },
): Promise<SystemProblem[]> {
  const { now } = options;
  const name = queue.name;
  const label = `«${adminQueueLabel(name)}»`;
  const found: SystemProblem[] = [];
  const paused = await queue.isPaused();

  if (paused) {
    let info = await inspector.pauseInfo(name);
    if (!info) {
      // Pausada sin pasar por el panel: se cuenta desde que se ve.
      info = { at: new Date(now).toISOString(), by: null };
      await inspector.setPauseInfo(name, info);
    }
    const since = now - new Date(info.at).getTime();
    if (since > PAUSED_MAX_MS) {
      const waiting = await queue.getJobCountByTypes('waiting', 'paused', 'prioritized');
      found.push({
        id: `queue-paused:${name}`,
        title: `La cola ${label} sigue pausada`,
        message: `La cola ${label} lleva ${minutesText(since)} pausada${info.by ? ` (la pausó ${info.by})` : ''} y tiene ${waiting} en espera.`,
      });
    }
  }

  const [spike] = await queue.getFailed(FAILED_PER_HOUR - 1, FAILED_PER_HOUR - 1);
  if (spike && jobFailedAt(spike) > now - 60 * MINUTE) {
    found.push({
      id: `queue-failures:${name}`,
      title: `Muchos fallos en la cola ${label}`,
      message: `La cola ${label} ha tenido ${FAILED_PER_HOUR} fallos o más en la última hora.`,
    });
  }

  if (options.workerDown || paused) return found;

  // Los webhooks esperan con turno (prioridad): BullMQ los cuenta aparte.
  const prioritized = (await queue.getPrioritizedCount?.()) ?? 0;
  const waiting = (await queue.getWaitingCount()) + prioritized;
  if (waiting > 0) {
    if ((await queue.getWorkersCount().catch(() => 1)) === 0) {
      found.push({
        id: `queue-idle:${name}`,
        title: `Nadie atiende la cola ${label}`,
        message: `La cola ${label} tiene ${waiting} en espera y ningún proceso la está atendiendo.`,
      });
    }
    if (isQueueGrowing(await inspector.waitingSamples(name), now)) {
      found.push({
        id: `queue-growing:${name}`,
        title: `La cola ${label} no para de crecer`,
        message: `La cola ${label} tiene ${waiting} en espera y lleva un rato creciendo: entra más de lo que se procesa.`,
      });
    }
    const candidates = await queue.getJobs(['waiting'], 0, 0, true);
    if (prioritized > 0) {
      // Van ordenados por turno, no por antigüedad: se miran los dos extremos.
      candidates.push(...(await queue.getJobs(['prioritized'], 0, 0, true)));
      candidates.push(...(await queue.getJobs(['prioritized'], 0, 0, false)));
    }
    // Los reintentados conservan su fecha original: no cuentan.
    const [oldest] = candidates
      .filter((j) => j && j.attemptsMade === 0)
      .sort((a, b) => a.timestamp - b.timestamp);
    if (oldest) {
      const age = now - (oldest.timestamp + (oldest.opts?.delay ?? 0));
      if (age > waitingLimit(name)) {
        found.push({
          id: `queue-waiting:${name}`,
          title: `La cola ${label} va con retraso`,
          message: `La cola ${label} tiene ${waiting} en espera y el más antiguo lleva ${minutesText(age)}.`,
        });
      }
    }
  }

  const active = await queue.getActive(0, 20);
  const stuck = active.find((j) => j?.processedOn && now - j.processedOn > activeLimit(name));
  if (stuck) {
    found.push({
      id: `queue-stuck:${name}`,
      title: `Un trabajo atascado en la cola ${label}`,
      message: `En la cola ${label} hay un trabajo en marcha desde hace ${minutesText(now - stuck.processedOn!)}.`,
    });
  }
  return found;
}
