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
const GTM = 'GTM-TEST123';
const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? 'admin@storageos.local';
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'Admin69!';

// El dominio propio de prueba apunta a esta misma web, sin puerto en la dirección
// (como en producción: el dominio se busca por el host).
const WEB_PORT = new URL(process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3000').port || '80';
test.use({
  launchOptions: {
    args: [`--host-resolver-rules=MAP *.gtm-ci.example 127.0.0.1:${WEB_PORT}`],
  },
});

async function api<T>(path: string, token: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

async function superAdminToken(): Promise<string> {
  const res = await fetch(`${API_URL}/admin/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  });
  if (!res.ok) throw new Error(`/admin/auth/login → ${res.status}`);
  return ((await res.json()) as { accessToken: string }).accessToken;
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

/** Negocio con su dominio propio activo y esos ajustes de analítica. */
async function ownDomainTenant(prefix: string, settings: Record<string, unknown>) {
  const tenant = await webTenant(prefix, GA4);
  const { accessToken: token } = await apiLogin(tenant.slug, tenant.email, tenant.password);
  const admin = await superAdminToken();
  const domain = `${tenant.slug}.gtm-ci.example`;
  await api(`/admin/tenants/${tenant.tenantId}/features`, admin, 'PUT', {
    overrides: [{ feature: 'custom_domain', enabled: true }],
  });
  await api('/settings/tenant/branding', token, 'PATCH', { customDomain: domain });
  await api(`/admin/tenants/${tenant.tenantId}/custom-domain/verify`, admin, 'POST', {
    force: true,
  });
  await api('/settings/tenant/web-analytics', token, 'PATCH', settings);
  return { domain, url: `http://${domain}` };
}

const isGtm = (u: string) => u.includes(`/gtm.js?id=${GTM}`);
const isGtag = (u: string) => u.includes('/gtag/js');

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

const dataLayer = (page: Page) =>
  page.evaluate(() =>
    ((window as unknown as { dataLayer?: unknown[] }).dataLayer ?? []).map((e) =>
      JSON.parse(JSON.stringify(e)),
    ),
  ) as Promise<Record<string, unknown>[]>;

const pushesOf = async (page: Page, name: string) =>
  (await dataLayer(page)).filter((e) => e.event === name);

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

  test('Google Tag Manager con GA4 directo: cada uno en su capa, una sola carga', async ({
    page,
  }) => {
    const own = await ownDomainTenant('gtmdir', { gtmContainerId: GTM });
    const google = await interceptGoogle(page);
    await page.goto(own.url);
    await expect(page.getByRole('button', { name: 'Aceptar todas' })).toBeVisible();
    expect(google).toEqual([]);
    await page.getByRole('button', { name: 'Aceptar todas' }).click();
    await expect.poll(() => google.filter(isGtm).length).toBe(1);
    await expect.poll(() => google.filter(isGtag).length).toBe(1);
    expect(google.find(isGtag)).toContain('&l=trasterosGa4');
    await expect.poll(async () => (await pushesOf(page, 'view_item_list')).length).toBe(1);
    const layer = await dataLayer(page);
    expect(layer[0]).toMatchObject({ 0: 'consent', 1: 'default' });
    expect(layer[1]).toMatchObject({ 0: 'consent', 1: 'update' });
    const [list] = await pushesOf(page, 'view_item_list');
    expect(list).toMatchObject({ ecommerce: { item_list_id: 'home' } });
    // Sin el ID, las etiquetas de GA4 del contenedor no se activan.
    expect(list!.ga4_measurement_id).toBeUndefined();
    expect(await pushesOf(page, 'trasteros_ga4_ready')).toHaveLength(0);

    // Navegar sin recargar no lo vuelve a cargar.
    await page.evaluate(() => ((window as unknown as { alive: boolean }).alive = true));
    // (Los enlaces de la web van a https://<dominio>, que aquí no existe.)
    await page.evaluate(() =>
      (window as unknown as { next: { router: { push(href: string): void } } }).next.router.push(
        '/privacidad',
      ),
    );
    await page.waitForURL('**/privacidad');
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as unknown as { alive?: boolean }).alive)).toBe(true);
    expect(google.filter(isGtm)).toHaveLength(1);
  });

  test('GA4 por Google Tag Manager: no se carga dos veces y se quita al retirar el permiso', async ({
    page,
  }) => {
    const own = await ownDomainTenant('gtmvia', { gtmContainerId: GTM, ga4ViaGtm: true });
    const google = await interceptGoogle(page);
    await page.goto(own.url);
    await page.getByRole('button', { name: 'Aceptar todas' }).click();
    await expect.poll(async () => (await pushesOf(page, 'view_item_list')).length).toBe(1);
    expect(google.filter(isGtm)).toHaveLength(1);
    expect(google.filter(isGtag)).toHaveLength(0);
    expect(await pushesOf(page, 'trasteros_ga4_ready')).toMatchObject([
      { ga4_measurement_id: GA4 },
    ]);
    expect(await pushesOf(page, 'view_item_list')).toMatchObject([{ ga4_measurement_id: GA4 }]);

    google.length = 0;
    await page.getByRole('button', { name: 'Configurar cookies' }).first().click();
    await Promise.all([
      page.waitForEvent('load'),
      page.getByRole('button', { name: 'Solo necesarias' }).click(),
    ]);
    await page.waitForTimeout(800);
    expect(google).toEqual([]);
    await expect(page.getByRole('button', { name: 'Aceptar todas' })).toHaveCount(0);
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
