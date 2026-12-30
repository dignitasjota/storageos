import {
  parseRecoveryWorkerPlan,
  recoveryAllowsBillingJob,
  RECOVERY_BILLING_ALLOWED_JOBS,
  RECOVERY_BLOCKED_DELAY_MS,
  WORKER_QUEUES,
} from '../recovery-worker';

const env = (vars: Record<string, string | undefined>): NodeJS.ProcessEnv =>
  vars as NodeJS.ProcessEnv;

describe('parseRecoveryWorkerPlan', () => {
  it('modo normal cuando la variable está ausente, vacía o es false (la lista se ignora)', () => {
    expect(parseRecoveryWorkerPlan(env({}))).toEqual({ active: false });
    expect(parseRecoveryWorkerPlan(env({ RECOVERY_WORKER_MODE: '' }))).toEqual({ active: false });
    expect(
      parseRecoveryWorkerPlan(
        env({ RECOVERY_WORKER_MODE: 'false', RECOVERY_QUEUE_ALLOWLIST: 'mal' }),
      ),
    ).toEqual({ active: false });
  });

  it('un valor de modo distinto de true/false cuenta como recuperación INVÁLIDA', () => {
    for (const mode of ['yes', 'TRUE', ' true', '1']) {
      const plan = parseRecoveryWorkerPlan(
        env({ RECOVERY_WORKER_MODE: mode, RECOVERY_QUEUE_ALLOWLIST: 'none' }),
      );
      expect(plan.active).toBe(true);
      expect(plan).toMatchObject({ valid: false });
    }
  });

  it('con modo true, la allowlist ausente, vacía o solo espacios es inválida', () => {
    for (const list of [undefined, '', '   ']) {
      const plan = parseRecoveryWorkerPlan(
        env({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: list }),
      );
      expect(plan).toMatchObject({ active: true, valid: false });
    }
  });

  it('none significa ningún trabajo autorizado (no «todo activo»)', () => {
    const plan = parseRecoveryWorkerPlan(
      env({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'none' }),
    );
    expect(plan).toEqual({ active: true, valid: true, allowedQueues: new Set() });
  });

  it('acepta una cola o una lista separada por comas, con espacios', () => {
    const one = parseRecoveryWorkerPlan(
      env({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'billing' }),
    );
    expect(one).toMatchObject({ valid: true });
    expect((one as unknown as { allowedQueues: Set<string> }).allowedQueues).toEqual(
      new Set(['billing']),
    );
    const many = parseRecoveryWorkerPlan(
      env({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: ' billing , email ' }),
    );
    expect((many as unknown as { allowedQueues: Set<string> }).allowedQueues).toEqual(
      new Set(['billing', 'email']),
    );
  });

  it('cola desconocida, elemento vacío o none mezclado con colas → fallo seguro', () => {
    for (const list of ['foo', 'billing,foo', 'billing,,email', 'none,billing', 'billing,']) {
      expect(
        parseRecoveryWorkerPlan(
          env({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: list }),
        ),
      ).toMatchObject({
        active: true,
        valid: false,
      });
    }
  });

  it('conoce exactamente las 14 colas del worker', () => {
    expect(WORKER_QUEUES).toHaveLength(14);
    expect(WORKER_QUEUES).toEqual(
      expect.arrayContaining([
        'billing',
        'payments',
        'verifactu',
        'email',
        'communications',
        'dunning',
        'telegram',
        'seo-pagespeed',
      ]),
    );
  });
});

describe('recoveryAllowsBillingJob', () => {
  const valid = parseRecoveryWorkerPlan(
    env({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'billing' }),
  );
  const noBilling = parseRecoveryWorkerPlan(
    env({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'email' }),
  );
  const invalid = parseRecoveryWorkerPlan(
    env({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'x' }),
  );

  it('en modo normal todo billing se permite', () => {
    expect(recoveryAllowsBillingJob({ active: false }, 'generate-recurring')).toBe(true);
  });

  it('solo el PDF de factura está autorizado dentro de billing', () => {
    expect(RECOVERY_BILLING_ALLOWED_JOBS).toEqual(new Set(['invoice-pdf']));
    expect(recoveryAllowsBillingJob(valid, 'invoice-pdf')).toBe(true);
    expect(recoveryAllowsBillingJob(valid, 'generate-recurring')).toBe(false);
    expect(recoveryAllowsBillingJob(valid, 'cualquier-otro')).toBe(false);
  });

  it('sin billing en la lista, ni el PDF pasa; con plan inválido, nada', () => {
    expect(recoveryAllowsBillingJob(noBilling, 'invoice-pdf')).toBe(false);
    expect(recoveryAllowsBillingJob(invalid, 'invoice-pdf')).toBe(false);
  });

  it('el aplazamiento usa un retardo largo (6 h)', () => {
    expect(RECOVERY_BLOCKED_DELAY_MS).toBe(6 * 60 * 60 * 1000);
  });
});
