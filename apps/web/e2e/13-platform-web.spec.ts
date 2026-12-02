import { expect, test } from '@playwright/test';

/**
 * Web de TrasterOS (trasteros.pro): las páginas para Google cargan sin errores,
 * con un solo H1, su canónica y sus datos estructurados.
 */
const PAGES: { path: string; h1: RegExp }[] = [
  { path: '/', h1: /Software de gestión de trasteros/ },
  { path: '/precios', h1: /Precios del software de gestión de trasteros/ },
  { path: '/funcionalidades', h1: /Funcionalidades/ },
  { path: '/funcionalidades/facturacion-veri-factu', h1: /Veri\*Factu/ },
  { path: '/soluciones/administradores-de-trasteros', h1: /administradores de trasteros/ },
  { path: '/blog', h1: /Guías/ },
  { path: '/calculadora-rentabilidad-trasteros', h1: /Calculadora de rentabilidad/ },
];

test.describe('Web de TrasterOS', () => {
  for (const { path, h1 } of PAGES) {
    test(`${path} carga con su H1 y sus datos para Google`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      const res = await page.goto(path);
      expect(res?.status()).toBe(200);
      await expect(page.locator('h1')).toHaveCount(1);
      await expect(page.locator('h1')).toHaveText(h1);
      await expect(page.locator('link[rel="canonical"]')).toHaveCount(1);
      const ld = await page.locator('script[type="application/ld+json"]').allTextContents();
      expect(ld.length).toBeGreaterThan(0);
      for (const block of ld) expect(() => JSON.parse(block)).not.toThrow();
      expect(errors).toEqual([]);
    });
  }

  test('la calculadora recalcula al cambiar los datos', async ({ page }) => {
    await page.goto('/calculadora-rentabilidad-trasteros');
    await expect(page.getByText(/64 trasteros alquilados/)).toBeVisible();
    await page.getByLabel('Número de trasteros').fill('200');
    await expect(page.getByText(/64 trasteros alquilados/)).toBeVisible();
    await page.getByLabel('Precio medio al mes').fill('30');
    await expect(page.getByText(/127 trasteros alquilados/)).toBeVisible();
  });

  test('una funcionalidad que no existe da 404 en español con enlace a la portada', async ({
    page,
  }) => {
    const res = await page.goto('/funcionalidades/no-existe');
    expect(res?.status()).toBe(404);
    await expect(page.getByText('Esta página no existe')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Ir a la portada' })).toHaveAttribute('href', '/');
  });

  test('el menú de la cabecera está en el HTML inicial (sin abrirlo)', async ({ request }) => {
    const html = await (await request.get('/')).text();
    expect(html).toContain('/funcionalidades/facturacion-veri-factu');
    expect(html).toContain('/soluciones/administradores-de-trasteros');
  });

  test('las páginas interiores declaran imagen para redes y su propia url', async ({
    page,
    request,
  }) => {
    await page.goto('/terminos');
    await expect(page.locator('meta[property="og:url"]')).toHaveAttribute('content', /\/terminos$/);
    const og = page.locator('meta[property="og:image"]');
    await expect(og).toHaveAttribute('content', /\/opengraph-image/);
    // Y la imagen responde (antes la dirección daba 404). Se pide su ruta en
    // este servidor: la dirección absoluta lleva el dominio de la web.
    const image = await request.get(new URL((await og.getAttribute('content')) ?? '').pathname);
    expect(image.status()).toBe(200);
    expect(image.headers()['content-type']).toContain('image/');
  });

  // Banner de trasteros.pro: dos botones con el mismo peso, con o sin analítica.
  test('el aviso de cookies ofrece «Solo necesarias» y «Aceptar todas»', async ({ page }) => {
    await page.goto('/precios');
    await expect(page.getByRole('button', { name: 'Solo necesarias' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Aceptar todas' })).toBeVisible();
  });

  test('con «Solo necesarias» no se guarda de dónde viene la visita', async ({ page }) => {
    await page.goto('/precios?utm_source=test&utm_medium=cpc');
    await expect(page.getByRole('button', { name: 'Solo necesarias' })).toBeVisible();
    // Sin decisión tampoco se guarda: solo tras «Aceptar todas».
    const antes = await page.evaluate(() =>
      window.localStorage.getItem('storageos.attribution._platform'),
    );
    expect(antes).toBeNull();
    await page.getByRole('button', { name: 'Solo necesarias' }).click();
    await page.goto('/precios?utm_source=test&utm_medium=cpc');
    await page.waitForLoadState('networkidle');
    const rechazado = await page.evaluate(() =>
      window.localStorage.getItem('storageos.attribution._platform'),
    );
    expect(rechazado).toBeNull();
  });

  test('con «Aceptar todas» sí se guarda el origen', async ({ page }) => {
    await page.goto('/precios?utm_source=test&utm_medium=cpc');
    await page.getByRole('button', { name: 'Aceptar todas' }).click();
    await page.goto('/precios?utm_source=test&utm_medium=cpc');
    // La anotación ocurre tras hidratar la página: se espera, no se lee al instante.
    await expect
      .poll(() =>
        page.evaluate(() => window.localStorage.getItem('storageos.attribution._platform')),
      )
      .not.toBeNull();
  });

  // GA4 de trasteros.pro (fase 4, PR 16). El envío del formulario se responde
  // aquí mismo (no se crea ningún lead) y `gtag` es una imitación que apunta en
  // `dataLayer`: no sale nada a Google.
  async function pedirDemo(page: import('@playwright/test').Page) {
    await page.locator('#demo-portada-name').fill('Ana García');
    await page.locator('#demo-portada-email').fill('ana@example.com');
    await page
      .locator('form', { has: page.locator('#demo-portada-name') })
      .locator('input[type="checkbox"]')
      .check();
    await page.getByRole('button', { name: 'Pedir una demo' }).click();
    await expect(page.getByText('¡Petición enviada!')).toBeVisible();
  }

  async function prepararGa4(page: import('@playwright/test').Page, consent: string | null) {
    const google: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('googletagmanager.com')) google.push(r.url());
    });
    await page.route('**/googletagmanager.com/**', (r) => r.abort());
    await page.route('**/v1/platform-contact', (r) =>
      r.fulfill({ status: 201, contentType: 'application/json', body: '{"ok":true}' }),
    );
    await page.addInitScript((value) => {
      if (value) window.localStorage.setItem('storageos.cookie-consent', value);
      const w = window as unknown as { dataLayer: unknown[]; gtag: (...a: unknown[]) => void };
      w.dataLayer = w.dataLayer || [];
      w.gtag = function () {
        w.dataLayer.push(arguments);
      };
    }, consent);
    return google;
  }

  const eventos = (page: import('@playwright/test').Page) =>
    page.evaluate(() =>
      ((window as unknown as { dataLayer?: ArrayLike<unknown>[] }).dataLayer ?? [])
        .map((a) => Array.from(a))
        .filter((a) => a[0] === 'event'),
    );

  test('con «Solo necesarias» no se carga GA4 ni se manda el evento', async ({ page }) => {
    const google = await prepararGa4(page, 'necessary');
    await page.goto('/');
    await pedirDemo(page);
    await page.waitForTimeout(800);
    expect(await eventos(page)).toEqual([]);
    expect(google).toEqual([]);
  });

  test('con «Aceptar todas» el evento sale sin datos personales', async ({ page }) => {
    await prepararGa4(page, 'all');
    await page.goto('/');
    await pedirDemo(page);
    await expect.poll(async () => (await eventos(page)).length).toBe(1);
    const [[, name, params]] = (await eventos(page)) as [string, string, Record<string, string>][];
    expect(name).toBe('generate_lead');
    expect(params).toMatchObject({ form: 'demo', place: 'portada' });
    expect(JSON.stringify(params)).not.toMatch(/ana|garc|example|@/i);
  });
});
