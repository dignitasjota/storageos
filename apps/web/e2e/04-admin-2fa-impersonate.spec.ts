/**
 * Smoke test 4: super admin login (con 2FA opcional) + impersonación.
 *
 * Requiere un super admin precreado. El seed `seed:superadmin` NO crea
 * 2FA por defecto, así que este test soporta ambos modos:
 *
 *   - `E2E_ADMIN_TOTP_SECRET` definido: hacemos el reto 2FA después del login.
 *   - Sin secret: asumimos que el super admin no tiene 2FA activo.
 *
 * Variables de entorno:
 *   - `E2E_ADMIN_EMAIL`     (default `admin@storageos.local`)
 *   - `E2E_ADMIN_PASSWORD`  (default `Admin69!`)
 *   - `E2E_ADMIN_TOTP_SECRET` (opcional, base32)
 *
 * Para preparar el super admin:
 *   pnpm --filter @storageos/database seed:superadmin -- \
 *     --email admin@storageos.local --password 'Admin69!' --name 'Admin E2E'
 */
import { expect, test } from '@playwright/test';

import { generateTotpCode, seedTestTenant } from './helpers';

const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? 'admin@storageos.local';
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'Admin69!';
const ADMIN_TOTP_SECRET = process.env.E2E_ADMIN_TOTP_SECRET;

test.describe('Super admin + impersonación', () => {
  test('login admin + lista tenants + abrir dialog impersonate', async ({ page }) => {
    // Aseguramos que existe al menos un tenant que poder impersonar.
    const tenant = await seedTestTenant('imp');

    // Login admin
    await page.goto('/admin/login');
    await page.getByLabel(/^Email$/i).fill(ADMIN_EMAIL);
    await page.getByLabel(/Contraseña/i).fill(ADMIN_PASSWORD);
    await page.getByRole('button', { name: /Iniciar sesión/i }).click();

    // Reto 2FA si está configurado
    if (ADMIN_TOTP_SECRET) {
      const code = generateTotpCode(ADMIN_TOTP_SECRET);
      await page.getByLabel(/Código de 6 dígitos/i).fill(code);
      await page.getByRole('button', { name: /Verificar/i }).click();
    }

    // Dashboard admin: /admin/metrics
    await expect(page).toHaveURL(/\/admin\/(metrics|tenants)/, { timeout: 15_000 });

    // Navegación DENTRO de la SPA (clic en el nav), no `page.goto`: una recarga
    // dura pierde el token admin en memoria y el bootstrap redirige a
    // /admin/login. El endpoint de tenants no está capado y ordena por
    // createdAt desc, así que el tenant recién creado sale el primero.
    // El nav agrupa en submenús desplegables: si el enlace «Tenants» no está
    // visible (grupo colapsado), abrimos su grupo primero.
    const tenantsLink = page.getByRole('link', { name: 'Tenants', exact: true });
    if (!(await tenantsLink.isVisible().catch(() => false))) {
      await page.getByRole('button', { name: 'Tenants', exact: true }).click();
    }
    await tenantsLink.click();
    await expect(page).toHaveURL(/\/admin\/tenants$/, { timeout: 10_000 });
    const tenantLink = page
      .getByRole('row', { name: new RegExp(tenant.slug) })
      .getByRole('link')
      .first();
    await expect(tenantLink).toBeVisible({ timeout: 10_000 });
    await tenantLink.click();

    // "Impersonar" vive ahora dentro del menú "⋮ Más" (acciones poco frecuentes).
    await expect(page).toHaveURL(/\/admin\/tenants\/[a-f0-9-]+/);
    await page.getByRole('button', { name: /Más acciones/i }).click();
    const impBtn = page.getByRole('menuitem', { name: /Impersonar/i }).first();
    await expect(impBtn).toBeVisible({ timeout: 10_000 });
    await impBtn.click();

    // Modal con campo motivo
    await expect(page.getByRole('heading', { name: /Impersonar tenant/i })).toBeVisible();
    await page.getByPlaceholder(/Investigación|Investigacion/i).fill('Smoke test impersonación');

    // «Solo lectura» viene marcado: la pestaña nueva entra en el panel del
    // tenant con el token de soporte (sin pasar por el login).
    await expect(page.getByRole('checkbox', { name: /Solo lectura/i })).toBeChecked();
    const popupPromise = page.waitForEvent('popup');
    await page.getByRole('button', { name: /Iniciar impersonación/i }).click();
    const popup = await popupPromise;
    await expect(popup).toHaveURL(/\/dashboard$/, { timeout: 15_000 });
    await expect(popup.getByText(/Sesión de soporte en/)).toBeVisible({ timeout: 15_000 });
    await expect(popup.getByText(/solo lectura/)).toBeVisible();
    // Recargar y navegar dentro de la pestaña mantiene la sesión de soporte.
    await popup.goto('/customers');
    await expect(popup).toHaveURL(/\/customers$/);
    await expect(popup.getByText(/Sesión de soporte en/)).toBeVisible({ timeout: 15_000 });

    // Una pestaña nueva no hereda la sesión de soporte: lo dice antes de entrar
    // en la cuenta que tenga el navegador.
    const other = await popup.context().newPage();
    await other.goto('/customers');
    await expect(other.getByText('Esta pestaña no es de la sesión de soporte')).toBeVisible({
      timeout: 15_000,
    });
    await other.close();

    // Salir cierra la sesión en esa pestaña y no deja entrar otra vez sin el admin.
    await popup.getByRole('button', { name: 'Salir' }).click();
    await expect(popup).toHaveURL(/\/impersonation-ended/);
    await popup.goto('/dashboard');
    await expect(popup).toHaveURL(/\/login/, { timeout: 15_000 });

    // Recargar una pestaña de soporte ya caducada se despide; no pasa a otra cuenta.
    await page
      .getByRole('button', { name: /Más acciones/i })
      .first()
      .click();
    await page
      .getByRole('menuitem', { name: /Impersonar/i })
      .first()
      .click();
    await page.getByPlaceholder(/Investigación|Investigacion/i).fill('Smoke test caducidad');
    const secondPromise = page.waitForEvent('popup');
    await page.getByRole('button', { name: /Iniciar impersonación/i }).click();
    const second = await secondPromise;
    await expect(second.getByText(/Sesión de soporte en/)).toBeVisible({ timeout: 15_000 });
    await second.evaluate(() => {
      const raw = window.sessionStorage.getItem('storageos.impersonation') ?? '{}';
      window.sessionStorage.setItem(
        'storageos.impersonation',
        JSON.stringify({ ...JSON.parse(raw), expiresAt: Date.now() - 1000 }),
      );
    });
    await second.reload();
    await expect(second).toHaveURL(/\/impersonation-ended/, { timeout: 15_000 });
  });
});
