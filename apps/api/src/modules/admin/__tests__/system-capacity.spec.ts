import { capacityProblems, diskUsedPct, memoryUsedPct } from '../system-capacity.service';

describe('capacidad del servidor', () => {
  it('calcula el disco como df (sin contar lo reservado a root)', () => {
    expect(diskUsedPct({ blocks: 100, bfree: 25, bavail: 20 })).toBe(79);
    expect(diskUsedPct({ blocks: 0, bfree: 0, bavail: 0 })).toBeNull();
  });

  it('lee la memoria disponible de /proc/meminfo', () => {
    const meminfo = 'MemTotal:  4000000 kB\nMemFree:  100000 kB\nMemAvailable:  1000000 kB\n';
    expect(memoryUsedPct(meminfo)).toBe(75);
    expect(memoryUsedPct('nada')).toBeNull();
  });

  it('avisa al 80 % de disco y al 90 % de memoria', () => {
    expect(capacityProblems({ diskPct: 79, memoryPct: 89 })).toEqual([]);
    expect(capacityProblems({ diskPct: null, memoryPct: null })).toEqual([]);
    expect(capacityProblems({ diskPct: 80, memoryPct: 90 }).map((p) => p.id)).toEqual([
      'disk',
      'memory',
    ]);
  });
});
