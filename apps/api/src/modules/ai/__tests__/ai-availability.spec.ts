import { aiTestFailureMessage, AiProviderError } from '../ai-provider';
import { DelegatingAiProvider } from '../delegating-ai-provider';
import { PlatformAiSettingsService } from '../platform-ai-settings.service';

import type { ConfigService } from '@nestjs/config';

function settingsFor(env: Record<string, string | undefined>) {
  const config = { get: (key: string) => env[key] } as unknown as ConfigService;
  return new PlatformAiSettingsService({} as never, {} as never, config as never);
}

const REQUEST = { system: 's', messages: [], tools: [] };

describe('Sin clave de IA no se responde', () => {
  it('en producción nunca se llega al simulador, ni pidiéndolo', async () => {
    for (const AI_PROVIDER of [undefined, 'stub', 'anthropic']) {
      const settings = settingsFor({ NODE_ENV: 'production', AI_PROVIDER });
      const provider = new DelegatingAiProvider(settings, false);
      expect(settings.simulated).toBe(false);
      expect(settings.platformReady).toBe(false);
      expect(settings.resolved().source).toBe('none');
      expect(provider.available).toBe(false);
      for (const p of [provider, provider.forModel('claude-haiku-5-5')]) {
        await expect(p.createMessage(REQUEST)).rejects.toMatchObject({
          response: { code: 'ai_not_configured' },
        });
      }
    }
  });

  it('en desarrollo, solo con AI_PROVIDER=stub', async () => {
    const without = settingsFor({ NODE_ENV: 'development' });
    expect(new DelegatingAiProvider(without, false).available).toBe(false);

    const stub = settingsFor({ NODE_ENV: 'development', AI_PROVIDER: 'stub' });
    expect(stub.resolved().source).toBe('demo');
    expect(new DelegatingAiProvider(stub, false).available).toBe(true);
  });

  it('con clave en las variables, responde la IA real', () => {
    const settings = settingsFor({
      NODE_ENV: 'production',
      AI_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-ant-clave-de-pruebas-123456',
      AI_MODEL: '',
    });
    const provider = new DelegatingAiProvider(settings, false);
    expect(settings.resolved().source).toBe('env');
    expect(provider.available).toBe(true);
    expect(provider.modelName).toBe(settings.get().defaultModel);
    expect(settings.get().envModel).toBeNull();
  });
});

describe('Mensaje de una prueba que falla', () => {
  it('distingue la clave, el modelo y la saturación', () => {
    const fail = (status: number) => new AiProviderError('failed', { status });
    expect(aiTestFailureMessage(fail(401), 'm')).toBe('La clave no es válida.');
    expect(aiTestFailureMessage(fail(404), 'claude-x')).toContain('«claude-x» no existe');
    expect(aiTestFailureMessage(new AiProviderError('busy', { status: 529 }), 'm')).toContain(
      'saturado',
    );
    expect(aiTestFailureMessage(new AiProviderError('failed'), 'm')).toBe(
      'No se pudo conectar con el proveedor de IA.',
    );
  });
});
