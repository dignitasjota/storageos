/**
 * Recorrido real del área de clientes en un navegador: el equipo genera el
 * enlace de acceso, el inquilino entra, mira Inicio, Contratos, Facturas y
 * Accesos, recarga (la sesión sigue guardada) y cierra sesión. Sin errores de
 * página en ningún momento.
 */
import { expect, test } from '@playwright/test';

import {
  API_URL,
  WEB_URL,
  apiCreateCustomer,
  apiCreateDraftInvoice,
  apiLogin,
  seedTestTenant,
} from './helpers';

async function api<T>(path: string, accessToken: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${path} devolvió ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

test('el inquilino recorre su área de clientes y cierra sesión', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // --- Negocio, inquilino con contrato firmado y una factura emitida ---
  const tenant = await seedTestTenant('pjourney');
  const { accessToken } = await apiLogin(tenant.slug, tenant.email, tenant.password);
  const customer = await apiCreateCustomer(accessToken, { firstName: 'Rosa' });
  const facility = await api<{ id: string }>('/facilities', accessToken, {
    name: 'Local Recorrido',
    city: 'Madrid',
    postalCode: '28001',
  });
  const unitType = await api<{ id: string }>('/unit-types', accessToken, {
    name: 'Mediano',
    defaultPriceMonthly: 55,
  });
  const unitCode = `PJ-${Date.now().toString(36).slice(-4).toUpperCase()}`;
  const unit = await api<{ id: string }>('/units', accessToken, {
    facilityId: facility.id,
    unitTypeId: unitType.id,
    code: unitCode,
    widthM: 2,
    depthM: 2,
    heightM: 2.5,
    basePriceMonthly: 55,
  });
  const contract = await api<{ id: string }>('/contracts', accessToken, {
    customerId: customer.id,
    unitId: unit.id,
    startDate: '2026-01-01',
    priceMonthly: 55,
    depositAmount: 0,
  });
  await api(`/contracts/${contract.id}/sign`, accessToken, {});
  const invoice = await apiCreateDraftInvoice(accessToken, customer.id, {
    unitPrice: 55,
    description: 'Cuota recorrido E2E',
    issue: true,
  });
  expect(invoice.invoiceNumber).toBeTruthy();

  // --- El equipo genera el enlace de acceso ---
  const { url } = await api<{ url: string }>(
    `/customers/${customer.id}/portal-link`,
    accessToken,
    {},
  );
  const token = new URL(url).searchParams.get('token');
  expect(token).toBeTruthy();

  // --- Entra al área de clientes ---
  await page.goto(`${WEB_URL}/portal/consume?token=${encodeURIComponent(token!)}`);
  await expect(page.getByRole('heading', { name: /Hola, Rosa/ })).toBeVisible({
    timeout: 15_000,
  });
  // El enlace es de un solo uso: la dirección ya no lo lleva.
  await expect(page).toHaveURL(/\/portal\/consume(\?(?!token=).*)?$/);

  const acceptCookies = page.getByRole('button', { name: 'Aceptar' });
  if (await acceptCookies.isVisible().catch(() => false)) await acceptCookies.click();

  // Inicio: la factura pendiente se ve en el resumen.
  await expect(page.getByText('pendiente de pago')).toBeVisible({ timeout: 15_000 });

  // Contratos: el trastero contratado.
  await page.getByRole('button', { name: 'Contratos' }).first().click();
  await expect(page.getByText('Mis contratos')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(unitCode).first()).toBeVisible({ timeout: 15_000 });

  // Facturas: la factura emitida.
  await page.getByRole('button', { name: 'Facturas' }).first().click();
  await expect(page.getByText(invoice.invoiceNumber!)).toBeVisible({ timeout: 15_000 });

  // Accesos: su código de acceso (se emite al firmar el contrato).
  await page.getByRole('button', { name: 'Accesos' }).first().click();
  await expect(page.getByText('Tu acceso', { exact: true })).toBeVisible({ timeout: 15_000 });

  // --- Recarga: la sesión sigue guardada en el navegador ---
  await page.reload();
  await expect(page.getByRole('heading', { name: /Hola, Rosa/ })).toBeVisible({
    timeout: 15_000,
  });

  // --- Cierra sesión: vuelve al acceso y la sesión ya no vale ---
  await page.getByRole('button', { name: 'Cerrar sesión' }).first().click();
  await expect(page).toHaveURL(/\/portal\/login/, { timeout: 15_000 });
  const stored = await page.evaluate(() => localStorage.getItem('storageos.portal.session'));
  expect(stored).toBeNull();
  await page.goto(`${WEB_URL}/portal/consume`);
  await expect(page.getByRole('heading', { name: /Hola, Rosa/ })).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});
