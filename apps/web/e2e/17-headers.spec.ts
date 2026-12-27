import { expect, test } from '@playwright/test';

test('las cabeceras del web no anuncian la tecnología y protegen el tipo', async ({ request }) => {
  for (const path of ['/', '/login', '/widget/no-existe']) {
    const headers = (await request.get(path)).headers();
    expect(headers['x-powered-by'], path).toBeUndefined();
    expect(headers['x-content-type-options'], path).toBe('nosniff');
    expect(headers['referrer-policy'], path).toBe('strict-origin-when-cross-origin');
  }
});
