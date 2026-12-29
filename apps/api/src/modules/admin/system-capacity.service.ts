import { readFile, statfs } from 'node:fs/promises';

import { Injectable } from '@nestjs/common';

import type { SystemProblem } from './system-watch-queues';

/** Disco usado a partir del cual se avisa. */
export const DISK_WARN_PCT = 80;
/** Memoria del servidor en uso a partir de la cual se avisa. */
export const MEMORY_WARN_PCT = 90;

export interface Capacity {
  diskPct: number | null;
  memoryPct: number | null;
}

/** Igual que `df`: lo ocupado frente a lo que puede usar un proceso sin root. */
export function diskUsedPct(fs: { blocks: number; bfree: number; bavail: number }): number | null {
  const used = fs.blocks - fs.bfree;
  const total = used + fs.bavail;
  return total > 0 ? Math.round((used / total) * 100) : null;
}

/** De `/proc/meminfo`: dentro de un contenedor son las cifras del servidor entero. */
export function memoryUsedPct(meminfo: string): number | null {
  const read = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1]);
  const total = read('MemTotal');
  const available = read('MemAvailable');
  if (!total || Number.isNaN(available)) return null;
  return Math.round(((total - available) / total) * 100);
}

export function capacityProblems({ diskPct, memoryPct }: Capacity): SystemProblem[] {
  const found: SystemProblem[] = [];
  if (diskPct !== null && diskPct >= DISK_WARN_PCT) {
    found.push({
      id: 'disk',
      title: 'El disco del servidor está casi lleno',
      message: `El disco del servidor está al ${diskPct} %. Si se llena, la base de datos deja de guardar.`,
    });
  }
  if (memoryPct !== null && memoryPct >= MEMORY_WARN_PCT) {
    found.push({
      id: 'memory',
      title: 'El servidor se está quedando sin memoria',
      message: `La memoria del servidor está al ${memoryPct} %. Sin margen, el sistema cierra procesos.`,
    });
  }
  return found;
}

/**
 * Mide el disco y la memoria del servidor desde el contenedor del API: su raíz
 * vive en el mismo disco que las imágenes, los registros y los volúmenes de
 * Docker. Lo que no se puede leer (otro sistema operativo) queda sin medir.
 */
@Injectable()
export class SystemCapacityService {
  async read(): Promise<Capacity> {
    // En las pruebas no depende de cómo esté el equipo que las ejecuta.
    if (process.env.NODE_ENV === 'test') return { diskPct: null, memoryPct: null };
    const [diskPct, memoryPct] = await Promise.all([
      statfs('/')
        .then(diskUsedPct)
        .catch(() => null),
      readFile('/proc/meminfo', 'utf8')
        .then(memoryUsedPct)
        .catch(() => null),
    ]);
    return { diskPct, memoryPct };
  }
}
