import { aiSpendLevels } from '../../admin/ai-spend-watch.service';
import { fallbackModels, fetchAnthropicModels } from '../anthropic-models';
import { PlatformAiSettingsService } from '../platform-ai-settings.service';

import type { ConfigService } from '@nestjs/config';

const reply = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;

describe('Lista de modelos de Anthropic', () => {
  afterEach(() => jest.restoreAllMocks());

  it('sigue las páginas y marca qué precios conocemos', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(
        reply({
          data: [{ id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' }],
          has_more: true,
          last_id: 'claude-sonnet-5-5',
        }),
      )
      .mockResolvedValueOnce(reply({ data: [{ id: 'claude-nuevo-9' }], has_more: false }));
    const list = await fetchAnthropicModels('sk-ant-x', fetchImpl as unknown as typeof fetch);

    expect(list.live).toBe(true);
    expect(list.models).toEqual([
      {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        inputPerMTokUsd: 2,
        outputPerMTokUsd: 10,
      },
      {
        id: 'claude-nuevo-9',
        name: 'claude-nuevo-9',
        inputPerMTokUsd: null,
        outputPerMTokUsd: null,
      },
    ]);
    expect(fetchImpl.mock.calls[1]![0]).toContain('after_id=claude-sonnet-5-5');
    expect(fetchImpl.mock.calls[0]![1].headers).toMatchObject({
      'x-api-key': 'sk-ant-x',
      'anthropic-version': '2023-06-01',
    });
  });

  it('si Anthropic falla o no devuelve nada, queda la lista fija', async () => {
    for (const res of [reply({}, 401), reply({ data: [] })]) {
      await expect(
        fetchAnthropicModels('k', (async () => res) as unknown as typeof fetch),
      ).rejects.toThrow();
    }
    const env: Record<string, string> = {
      NODE_ENV: 'production',
      AI_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-ant-clave-de-pruebas-123456',
    };
    const config = { get: (k: string) => env[k] } as unknown as ConfigService;
    const settings = new PlatformAiSettingsService({} as never, {} as never, config as never);
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('sin red'));
    expect(await settings.models()).toEqual(fallbackModels());
  });
});

describe('Escalones del aviso de gasto con tope', () => {
  const base = { costUsd: 12, projectedUsd: 12, dayOfMonth: 10 };

  it('el tope alcanzado va primero, con o sin umbral de aviso', () => {
    expect(aiSpendLevels({ ...base, alertUsd: 10, capUsd: 12 })).toEqual([
      'capped',
      'reached',
      'near',
      'projected',
    ]);
    expect(aiSpendLevels({ ...base, alertUsd: 0, capUsd: 12 })).toEqual(['capped']);
  });

  it('sin tope, o puesto a 0 a propósito, no se avisa de él', () => {
    expect(aiSpendLevels({ ...base, alertUsd: 0 })).toEqual([]);
    expect(aiSpendLevels({ ...base, alertUsd: 0, capUsd: 0 })).toEqual([]);
    expect(aiSpendLevels({ ...base, alertUsd: 0, capUsd: 50 })).toEqual([]);
  });
});
