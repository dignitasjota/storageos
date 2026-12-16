/**
 * Smoke test 16: medición de la web de un negocio con el permiso del visitante.
 *
 * Con un GA4 falso y las llamadas a Google interceptadas (no se contamina
 * ninguna propiedad): sin permiso no sale nada; con él, primero el
 * consentimiento (Consent Mode v2) y después los eventos, con sus artículos y
 * sin datos personales; retirarlo lo para. Un negocio sin GA4 funciona igual.
 */
import { expect, test, type Page } from '@playwright/test';

import { API_URL, apiLogin, seedTestTenant } from './helpers';

const GA4 = 'G-TESTLOCAL1';

async function api<T>(path: string, token: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

async function webTenant(prefix: string, measurementId: string | null) {
  const tenant = await seedTestTenant(prefix);
  const { accessToken: token } = await apiLogin(tenant.slug, tenant.email, tenant.password);
  const facility = await api<{ id: string; publicSlug: string }>('/facilities', token, 'POST', {
    name: 'Local Mislata',
    city: 'Mislata',
    country: 'ES',
    timezone: 'Europe/Madrid',
  });
  const type = await api<{ id: string }>('/unit-types', token, 'POST', {
    name: 'Mediano',
    defaultPriceMonthly: 50,
    color: '#3366ff',
  });
  for (const code of ['A1', 'A2']) {
    await api('/units', token, 'POST', {
      facilityId: facility.id,
      unitTypeId: type.id,
      code,
      widthM: 2,
      depthM: 3,
      heightM: 2.5,
      basePriceMonthly: 50,
    });
  }
  await api('/settings/tenant/billing', token, 'PATCH', { offlineCashEnabled: true });
  if (measurementId) {
    await api('/settings/tenant/branding', token, 'PATCH', { googleAnalyticsId: measurementId });
  }
  return { ...tenant, facilitySlug: facility.publicSlug, unitTypeId: type.id };
}

/** Intercepta a Google: devuelve las direcciones a las que se ha llamado. */
async function interceptGoogle(page: Page): Promise<string[]> {
  const calls: string[] = [];
  await page.route(/googletagmanager\.com|google-analytics\.com|doubleclick\.net/, (route) => {
    calls.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'text/javascript', body: '' });
  });
  return calls;
}

type Command = [string, ...unknown[]];
type Params = Record<string, unknown> & { items?: Record<string, unknown>[] };

const commands = (page: Page) =>
  page.evaluate(() =>
    ((window as unknown as { dataLayer?: ArrayLike<unknown>[] }).dataLayer ?? []).map((a) =>
      JSON.parse(JSON.stringify(Array.from(a))),
    ),
  ) as Promise<Command[]>;

const eventsOf = async (page: Page, name: string) =>
  (await commands(page))
    .filter((c) => c[0] === 'event' && c[1] === name)
    .map((c) => c[2] as Params);

test.describe.serial('Smoke 16: analítica de la web del negocio', () => {
  let tenant: Awaited<ReturnType<typeof webTenant>>;

  test.beforeAll(async () => {
    tenant = await webTenant('ga4web', GA4);
  });

  test('sin elegir y con «Solo necesarias» no se llama a Google', async ({ page }) => {
    const google = await interceptGoogle(page);
    await page.goto(`/s/${tenant.slug}`);
    await expect(page.getByRole('button', { name: 'Solo necesarias' })).toBeVisible();
    // Nada marcado de inicio.
    await page.getByRole('button', { name: 'Configurar', exact: true }).click();
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    await expect(page.getByRole('checkbox', { name: /Analítica/ })).not.toBeChecked();
    await expect(page.getByRole('checkbox', { name: /Publicidad/ })).not.toBeChecked();
    await page.getByRole('button', { name: 'Solo necesarias' }).click();
    await page.goto(`/s/${tenant.slug}/${tenant.facilitySlug}`);
    await page.waitForTimeout(800);
    await expect(page.getByRole('button', { name: 'Aceptar todas' })).toHaveCount(0);
    expect(google).toEqual([]);
    expect(await eventsOf(page, 'view_item_list')).toEqual([]);
  });

  test('solo analítica: la publicidad sigue denegada y no se guarda el anuncio', async ({
    page,
  }) => {
    const google = await interceptGoogle(page);
    await page.goto(`/s/${tenant.slug}?gclid=TEST-clic-123&utm_source=google&utm_medium=cpc`);
    await page.getByRole('button', { name: 'Configurar', exact: true }).click();
    await page.getByRole('checkbox', { name: /Analítica/ }).check();
    await page.getByRole('button', { name: 'Guardar elección' }).click();
    await expect.poll(() => google.length).toBeGreaterThan(0);
    await expect.poll(async () => (await eventsOf(page, 'view_item_list')).length).toBe(1);
    const all = await commands(page);
    expect(all[0]).toEqual([
      'consent',
      'default',
      {
        analytics_storage: 'denied',
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
      },
    ]);
    const config = all.findIndex((c) => c[0] === 'config');
    const updates = all.filter((c) => c[0] === 'consent' && c[1] === 'update');
    expect(all.findIndex((c) => c[0] === 'consent' && c[1] === 'update')).toBeLessThan(config);
    for (const u of updates) {
      expect(u[2]).toMatchObject({ analytics_storage: 'granted', ad_user_data: 'denied' });
    }
    expect(
      await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('adclick'))),
    ).toEqual([]);
    // Un solo GA4 y solo el de este negocio.
    expect(new Set(all.filter((c) => c[0] === 'config').map((c) => c[1]))).toEqual(new Set([GA4]));
  });

  test('con todo aceptado: del listado a la firma, sin datos personales', async ({ page }) => {
    await interceptGoogle(page);
    await page.goto(`/s/${tenant.slug}?gclid=TEST-clic-123`);
    await page.getByRole('button', { name: 'Aceptar todas' }).click();
    await expect.poll(async () => (await eventsOf(page, 'view_item_list')).length).toBe(1);
    const [list] = await eventsOf(page, 'view_item_list');
    expect(list).toMatchObject({ item_list_id: 'home', facility_id: tenant.facilitySlug });
    expect(list!.items![0]).toMatchObject({
      item_name: 'Mediano',
      item_category: 'Trasteros',
      item_variant: '6 m2',
      price: 50,
    });
    expect(
      await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('adclick'))),
    ).toHaveLength(1);

    // Elegir un tamaño en el listado (sin navegar, para leer el evento).
    await page.evaluate(() =>
      document.addEventListener('click', (e) => e.preventDefault(), { capture: true }),
    );
    const sizeLink = page.locator(`a[href*="unitTypeId=${tenant.unitTypeId}"]`).first();
    const bookingUrl = (await sizeLink.getAttribute('href'))!;
    await sizeLink.click();
    expect(await eventsOf(page, 'select_item')).toHaveLength(1);

    await page.goto(bookingUrl);
    await expect.poll(async () => (await eventsOf(page, 'view_item')).length).toBe(1);
    expect(await eventsOf(page, 'reservation_started')).toHaveLength(1);
    // Ya se contó al elegirlo en la web.
    expect(await eventsOf(page, 'select_item')).toHaveLength(0);

    await page
      .getByLabel(/Nombre/)
      .first()
      .fill('Rosa');
    await page
      .getByLabel(/Apellidos/)
      .first()
      .fill('Quintana');
    await page.getByLabel(/Email/).first().fill(`rosa-${Date.now()}@e2e.local`);
    await page
      .getByLabel(/Teléfono/)
      .first()
      .fill('600111222');
    await page
      .getByLabel(/Documento|DNI/)
      .first()
      .fill('12345678Z');
    await expect.poll(async () => (await eventsOf(page, 'begin_checkout')).length).toBe(1);
    const sent = JSON.stringify(await commands(page));
    expect(sent).not.toMatch(/rosa|quintana|600111222|12345678|e2e\.local/i);
  });

  test('retirar el permiso para la medición y vuelve a preguntar', async ({ page }) => {
    await interceptGoogle(page);
    await page.goto(`/s/${tenant.slug}`);
    await page.getByRole('button', { name: 'Aceptar todas' }).click();
    await expect.poll(async () => (await eventsOf(page, 'view_item_list')).length).toBe(1);
    await page.getByRole('button', { name: 'Configurar cookies' }).first().click();
    await page.getByRole('button', { name: 'Solo necesarias' }).click();
    expect(
      await page.evaluate(
        (id) => (window as unknown as Record<string, unknown>)[`ga-disable-${id}`],
        GA4,
      ),
    ).toBe(true);
    const updates = (await commands(page)).filter((c) => c[0] === 'consent' && c[1] === 'update');
    expect(updates.at(-1)![2]).toMatchObject({ analytics_storage: 'denied', ad_storage: 'denied' });
    const before = (await commands(page)).filter((c) => c[0] === 'event').length;
    await page.evaluate(() => {
      const a = document.createElement('a');
      a.href = 'tel:600000000';
      a.addEventListener('click', (e) => e.preventDefault());
      document.body.appendChild(a);
      a.click();
    });
    expect((await commands(page)).filter((c) => c[0] === 'event')).toHaveLength(before);
  });

  test('un negocio sin GA4: ni aviso ni Google, y la web funciona', async ({ page }) => {
    const other = await webTenant('ga4none', null);
    const google = await interceptGoogle(page);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`/s/${other.slug}`);
    await expect(page.getByText('Mediano').first()).toBeVisible();
    await page.goto(`/book/${other.slug}`);
    await expect(page.getByLabel(/Nombre/).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Aceptar todas' })).toHaveCount(0);
    expect(google).toEqual([]);
    expect(errors).toEqual([]);
  });
});
