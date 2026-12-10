import { lastValueFrom, of } from 'rxjs';

import { RevalidatePlatformWebInterceptor } from '../revalidate-web.interceptor';

import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

describe('RevalidatePlatformWebInterceptor', () => {
  const run = (env: Record<string, string>) =>
    lastValueFrom(
      new RevalidatePlatformWebInterceptor({
        get: (key: string) => env[key],
      } as unknown as ConfigService).intercept({} as ExecutionContext, {
        handle: () => of('guardado'),
      }),
    );
  const fetchSpy = jest.spyOn(global, 'fetch');

  beforeEach(() => fetchSpy.mockReset().mockResolvedValue(new Response('{}')));
  afterAll(() => fetchSpy.mockRestore());

  it('pide a la web que publique, con el token interno si no hay secreto propio', async () => {
    await expect(
      run({ WEB_BASE_URL: 'https://web.test/', INTERNAL_API_TOKEN: 'interno' }),
    ).resolves.toBe('guardado');
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://web.test/api/revalidate-web',
      expect.objectContaining({
        body: JSON.stringify({ scope: 'platform', secret: 'interno' }),
      }),
    );
  });

  it('sin secreto no llama a nada', async () => {
    await expect(run({ WEB_BASE_URL: 'https://web.test' })).resolves.toBe('guardado');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('si la web no contesta, el guardado no falla', async () => {
    fetchSpy.mockRejectedValue(new Error('sin red'));
    await expect(run({ WEB_BASE_URL: 'https://web.test', REVALIDATE_SECRET: 's' })).resolves.toBe(
      'guardado',
    );
  });
});
