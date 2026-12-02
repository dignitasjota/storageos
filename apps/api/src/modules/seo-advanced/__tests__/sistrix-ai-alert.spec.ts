import { SeoAiVisibilityService } from '../sistrix/seo-ai-visibility.service';

/**
 * Alerta «Has dejado de salir en los buscadores de IA»: la muestra de una tanda
 * se fecha por su inicio (así se fechan sus filas), y una tanda que no pidió
 * los prompts propios no cuenta como pérdida total.
 */
describe('Visibilidad en IA: la alerta no salta en falso', () => {
  const prompts = (date: string) =>
    ['a', 'b', 'c'].map((k) => ({
      subjectType: 'domain',
      subject: 'x.es',
      sampleDate: new Date(`${date}T00:00:00Z`),
      prompt: `prompt ${k}`,
      promptKey: k,
      model: 'chatgpt',
      answer: null,
    }));
  function make(run: Record<string, unknown>, rows: unknown[]) {
    const admin = {
      seoCompetitor: { findMany: async () => [] },
      seoAiPrompt: { findMany: async () => rows },
      seoSyncRun: { findFirst: async () => run },
    };
    const projects = {
      resolveProject: async () => ({
        id: 'p',
        tenantId: null,
        usePlatformSistrix: false,
        brandTerms: [],
        domains: [{ domain: 'x.es', role: 'primary' }],
      }),
    };
    return new SeoAiVisibilityService(admin as never, projects as never);
  }
  const ownItems = { items: [{ q: { op: 'ai_prompts', domain: 'x.es', country: 'es' } }] };

  it('una tanda que acaba al día siguiente (empezó el 1) no da «salías en 3 y ahora en 0»', async () => {
    const svc = make(
      {
        status: 'done',
        itemsFailed: 0,
        startedAt: new Date('2026-12-01T22:30:00Z'),
        finishedAt: new Date('2026-12-01T23:07:00Z'),
        progress: ownItems,
      },
      [...prompts('2026-12-01'), ...prompts('2026-11-01')],
    );
    expect(await svc.lostAlert('p', 1)).toBeNull();
  });

  it('una tanda que no pidió los prompts propios no cuenta como pérdida total', async () => {
    const svc = make(
      {
        status: 'done',
        itemsFailed: 0,
        startedAt: new Date('2026-12-02T08:00:00Z'),
        finishedAt: new Date('2026-12-02T08:10:00Z'),
        progress: { items: [{ q: { op: 'ai_prompts', domain: 'rival.es', country: 'es' } }] },
      },
      [...prompts('2026-12-01'), ...prompts('2026-11-01')],
    );
    expect(await svc.lostAlert('p', 1)).toBeNull();
  });

  it('la pérdida total de verdad sí se avisa', async () => {
    const svc = make(
      {
        status: 'done',
        itemsFailed: 0,
        startedAt: new Date('2026-12-02T08:00:00Z'),
        finishedAt: new Date('2026-12-02T08:10:00Z'),
        progress: ownItems,
      },
      prompts('2026-11-01'),
    );
    const alert = await svc.lostAlert('p', 1);
    expect(alert).not.toBeNull();
  });
});
