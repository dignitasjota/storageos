import { cronsDraining, trackRunningCron, waitForRunningCrons } from '../cron-run-context';

describe('cierre con tareas programadas en curso', () => {
  it('espera a que terminen y no deja empezar otras', async () => {
    let finish!: () => void;
    let done = false;
    void trackRunningCron(new Promise<void>((r) => (finish = r)).then(() => void (done = true)));
    const waiting = waitForRunningCrons(5_000);
    expect(cronsDraining()).toBe(true);
    finish();
    await expect(waiting).resolves.toBe(true);
    expect(done).toBe(true);
    expect(cronsDraining()).toBe(false);
  });

  it('no espera más del tope, y sin tareas no espera', async () => {
    let finish!: () => void;
    const run = trackRunningCron(new Promise<void>((r) => (finish = r)));
    await expect(waitForRunningCrons(20)).resolves.toBe(false);
    finish();
    await run;
    await expect(waitForRunningCrons(20)).resolves.toBe(true);
  });
});
