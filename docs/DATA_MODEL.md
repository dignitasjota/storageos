# DATA_MODEL

Modelo de datos completo. Las tablas se implementan con Prisma sobre PostgreSQL 16.

> **Estado de implementación (2026-05-20):** **MVP cerrado (Fases 1-14)**. Todas las tablas descritas en las secciones 1-14 están implementadas. La sección **15. Pendiente / post-MVP** lista lo que queda fuera del MVP. Fuente de verdad: [`packages/database/prisma/schema.prisma`](../packages/database/prisma/schema.prisma); este documento explica el **por qué** de cada tabla y sus invariantes.

## Convenciones generales

- Toda tabla (salvo `tenants`, `subscription_plans` y tablas de configuración global) lleva `tenant_id` con FK e índice.
- Todas las tablas llevan `id` (UUID v7 generado por `uuid_generate_v7()`, ver sección "Identidad y multi-tenancy"), `created_at`, `updated_at` (timestamptz).
- Soft delete con `deleted_at` solo en tablas donde sea necesario (customers, contracts, invoices).
- Nombres en snake_case en BBDD, camelCase en Prisma con `@map`.
- Enums en Postgres mediante tipos enumerados de Prisma.
- Row-Level Security activado en todas las tablas con `tenant_id`.

## Identidad y multi-tenancy (Fase 1A)

### UUID v7

Todos los `id` se generan con la función SQL `uuid_generate_v7()` definida en la migración `20260518230000_uuidv7_function`. Implementación en plpgsql, sin dependencias externas (usa `gen_random_bytes` de `pgcrypto`).

- 48 bits de timestamp ms + 4 bits versión (7) + 12 bits aleatorios + 2 bits variant RFC 4122 + 62 bits aleatorios.
- **Ventaja**: orden cronológico aproximado → menos fragmentación en índices B-tree.
- **Garantía de monotonía**: entre milisegundos distintos. Dentro del mismo ms, el orden no está garantizado (los bits aleatorios pueden romperlo). Tests en `packages/database/tests/uuid-v7.test.ts`.

### Roles de base de datos

| Rol             | Propósito                                                              | RLS            |
| --------------- | ---------------------------------------------------------------------- | -------------- |
| `storageos`     | Admin / owner de las tablas. Lo usa Prisma para migraciones y el seed. | Bypass (owner) |
| `storageos_app` | Rol restringido para la aplicación (apps/api). Sin DDL.                | Sometido       |

El usuario de la app **NO puede ejecutar DDL** ni bypassear RLS. Cualquier intento de leer/escribir datos fuera del tenant actual es rechazado por Postgres con error `42501`.

### Row-Level Security

Tablas con RLS activado al cierre de Fase 1F:

- `tenants` (filtro por `id`)
- `users`, `tenant_subscriptions`, `audit_logs`, `sessions`, `email_verification_tokens`, `password_reset_tokens`, `invitations`, `recovery_codes` (filtro por `tenant_id`)

Tablas SIN RLS:

- `subscription_plans` (catálogo global)
- `_prisma_migrations` (Prisma)

Política aplicada a cada tabla bajo RLS:

```sql
CREATE POLICY tenant_isolation ON <tabla>
    FOR ALL
    TO storageos_app
    USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
    WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);
```

### Establecer el tenant context desde la app

La extensión Prisma de `@storageos/database` expone `withTenantContext`:

```ts
import { withTenantContext } from '@storageos/database';

const users = await withTenantContext(prisma, tenantId, (tx) => tx.user.findMany());
```

Internamente envuelve la operación en una `$transaction` y ejecuta:

```sql
SELECT set_config('app.current_tenant', $1, true);
```

El tercer argumento `true` hace el valor local a la transacción → se descarta al commit/rollback → no hay fugas entre requests aunque se reutilicen conexiones del pool.

> **Importante:** todo flujo que conecte como `storageos_app` debe ir dentro de `withTenantContext`. Sin él, **toda query devuelve 0 filas** (deny by default).

## 1. Núcleo de tenancy

### `tenants`

Empresas clientes del SaaS.

- id, name, slug (único), status (trial/active/suspended/cancelled), trial_ends_at, trial_ended_at (salida de la prueba, la pone el disparador `tenants_trial_ended_at`), billing_email, country, locale, currency, timezone, tax_id, created_at
- **Fase 12A.1**: `require_two_factor_for_managers BOOLEAN DEFAULT false`. Cuando `true`, todos los users con role `owner`/`manager` quedan obligados a tener 2FA activo; el `/auth/login` les devuelve un `enrolmentToken` corto en lugar de access/refresh hasta que se enrolen. Solo el `owner` puede modificar este flag (`PATCH /settings/tenant/security`).
- **Política de verificación en dos pasos (2026-12-01, migración `20270421100000_two_factor_policy`)**: `two_factor_scope TEXT DEFAULT 'none'` (CHECK `none|managers|all`) y `two_factor_required_role_ids UUID[] DEFAULT '{}'` (roles a medida a los que también se exige). Quien tenía `require_two_factor_for_managers` pasa a `managers`; esa columna queda como espejo para poder volver atrás. «Propietarios y gestores» incluye un rol a medida cuyo `base_role` sea propietario o gestor (`twoFactorRequiredFor` en shared). Solo la cambia el propietario.
- **Plazo para pagar un trastero adicional del área de clientes (2026-12-01, migración `20270412100000_portal_unit_payment_hours`)**: `tenants.portal_unit_payment_hours INT DEFAULT 72` (CHECK 24-168) y `contracts.payment_hold_hours` (el plazo que dice el texto firmado de ese contrato). La reserva online de la web sigue con 72 h.
- **Auto-charge (2026-06-11)**: `auto_charge_on_issue BOOLEAN DEFAULT false`. Cuando `true`, al emitir una factura se encola un cobro automático al método de pago predeterminado del cliente (cola BullMQ `payments`, listener de `domain.invoice_issued`). Solo el `owner` puede modificarlo (`PATCH /settings/tenant/billing`).
- **Primer pago con el mes siguiente (2026-10-28)**: `first_payment_next_month_from_day INT DEFAULT 20` (NULL = desactivado). Un contrato mensual que empieza a partir de ese día (y no el día 1) paga en su primera factura los días que quedan del mes más el mes siguiente completo; `billing_starts_on` pasa al mes después. `contracts.free_months_remaining` se gasta solo con un mes natural completo (también el de esta primera factura).
- **Recargo por mora (2026-06-22)**: `late_fee_enabled BOOLEAN DEFAULT false` (opt-in) + `late_fee_type TEXT DEFAULT 'percentage'` (percentage/fixed) + `late_fee_value DECIMAL(10,2) DEFAULT 5` + `late_fee_grace_days INT DEFAULT 7`. El dunning emite una factura separada de recargo a los N días de vencimiento. `GET/PATCH /settings/tenant/billing` (`billing:configure`). El enlace está en `invoices.late_fee_for_invoice_id` (FK self, único parcial → idempotencia).
- **Reviews/NPS (2026-06-22)**: `reviews_auto_request BOOLEAN DEFAULT false` + `review_request_delay_days INT DEFAULT 14`. Opt-in del cron `reviews.auto-request` que pide la valoración N días tras firmar. `GET/PATCH /settings/tenant/reviews` (`settings:read`/`settings:manage`).
- **Configuración (2026-10-28)**: `contact_phone`/`contact_email` (contacto del negocio, respaldo de los locales) y `custom_domain_ready_at` (el DNS del dominio propio ya apunta; se avisó al super admin).
- **Referidos (2026-06-22)**: `referral_enabled BOOLEAN DEFAULT false` + `referral_reward_type promotion_discount_type DEFAULT 'fixed'` + `referral_reward_value DECIMAL(10,2) DEFAULT 0`. Opt-in del programa de referidos; la recompensa (percentage/fixed) se materializa como una promoción de un solo uso al convertir. `GET/PATCH /settings/tenant/referrals`.

### `users`

Staff interno del tenant.

- `id`, `tenant_id`, `email` (único por tenant), `password_hash` (argon2id), `full_name`, `phone`, `role` (owner/manager/staff/readonly), `email_verified_at`, `two_factor_secret` (cifrado AES-256-GCM, ver ADR-015), `two_factor_pending_secret` (cifrado; setado durante el flujo de enrolment, se mueve a `two_factor_secret` al verificar), `two_factor_enabled`, `two_factor_enrolled_at`, `two_factor_last_step` (BIGINT nullable: último paso TOTP de 30 s aceptado en un login → anti-replay, 2026-09), `last_login_at`, `is_active`, `pending_email` + `email_change_token_hash` + `email_change_expires_at` (cambio de email pendiente de confirmar, 24 h, 2026-10-28).

**Invariantes** (Fase 1E):

- Exactamente **un user con role `owner`** por tenant. Garantizado por el servicio: `PATCH /users/:id` rechaza cambiar el role del owner (`code: owner_required`) y `POST /users/:id/transfer-ownership` hace el swap en una sola transacción.
- `manager` no puede asignar `manager` a otro user; solo el `owner` puede (`code: insufficient_role`).
- Soft delete vía `is_active = false` (revoca todas las sesiones del user; no hay borrado físico desde la UI).

### `subscription_plans`

Planes que vendemos como super admin (sin tenant_id, global).

- id, name, slug, price_monthly, price_yearly, max_units, max_facilities, max_users, features (jsonb), is_active

### `tenant_subscriptions`

Suscripción activa de cada tenant.

- id, tenant_id, plan_id, status, current_period_start, current_period_end, stripe_subscription_id, cancel_at_period_end

## 1bis. Auth (Fases 1B, 1D, 1E, 1F)

Tablas que soportan login, refresh, verificación de email, password recovery, invitaciones y 2FA. Todas con RLS.

### `sessions` (Fase 1B)

Cada login emite una sesión. Cada refresh rota la actual (la marca `revokedReason: rotated`) y crea otra apuntando con `rotated_from_id`.

- `id`, `tenant_id`, `user_id`, `refresh_token_hash` (argon2id de `secret`), `user_agent`, `ip_address` (inet), `expires_at`, `last_used_at`, `revoked_at`, `revoked_reason` (`logout` | `rotated` | `refresh_reuse` | `password_changed` | `password_reset`), `rotated_from_id` (FK self).
- Detección de reuso paranoid: ver ADR-014.

### `email_verification_tokens` (Fase 1D)

Token que viaja en el enlace del email de verificación tras `/auth/register` o `/auth/resend-verification`. Plaintext `<id>.<secret>`; solo el hash argon2id del secret se persiste. Single-use.

- `id`, `tenant_id`, `user_id`, `token_hash`, `expires_at`, `used_at`.

### `password_reset_tokens` (Fase 1D)

Mismo formato que el anterior. TTL más corto (1 h por defecto). Al usarse, **se revocan todas las sesiones del user** con `revokedReason: password_reset`.

- `id`, `tenant_id`, `user_id`, `token_hash`, `expires_at`, `used_at`, `requested_ip`, `requested_user_agent`.

### `invitations` (Fase 1E)

Única vía para crear nuevos users del tenant. Token plaintext `<invitationId>.<secret>` en el enlace del email; hash argon2id en BD. Single-use atómico (`updateMany` con `WHERE accepted_at IS NULL AND revoked_at IS NULL`). TTL 7 días.

- `id`, `tenant_id`, `email`, `role` (manager/staff/readonly; no `owner`), `invited_by_user_id`, `token_hash`, `expires_at`, `accepted_at`, `revoked_at`, `revoked_reason` (`manual` | `replaced_by_resend`).
- Índice único parcial `(tenant_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL` — solo una pendiente por email/tenant. Implementado en SQL crudo en la migración 1E (Prisma no soporta `WHERE` en `@@unique`).
- Al aceptar (`POST /invitations/token/:token/accept`), se crea el `user` con `email_verified_at = now()` y se emite sesión normal.
- `resend` revoca la invitación original con `revokedReason: replaced_by_resend` y crea una nueva fila con token nuevo.

### `recovery_codes` (Fase 1F)

10 códigos de recuperación de 2FA por user. Hash argon2id, single-use atómico.

- `id`, `tenant_id`, `user_id`, `code_hash`, `used_at`.
- `issueForUser` borra los previos del user en transacción (regenerar invalida los anteriores).
- `consume` itera sobre los códigos no usados, hace `argon2.verify` y marca con `updateMany WHERE id = $1 AND used_at IS NULL` (resuelve carreras).

## 2. Instalaciones físicas y trasteros

### `facilities`

Locales físicos del tenant.

- id, tenant_id, name, address, city, postal_code, country, latitude, longitude, timezone, opening_hours (jsonb), contact_phone, contact_email, is_active
- `public_slug` (único por tenant, autogenerado del nombre): identificador en la landing SEO `/s/<tenant>/<slug>`. Editable desde la pestaña "Ajustes" del local.
- **Imágenes (2026-06-22)**: `images TEXT[] DEFAULT '{}'` — **keys** de objeto MinIO (no URLs del cliente) de las imágenes que se muestran en la landing pública. Se sirven desde el bucket **público dedicado** `storageos-public` (anonymous download); el resto de buckets (`uploads`/`invoices`/`plans`) son privados. `POST /facilities/:id/images/upload-url` (presigned PUT) + `PUT /facilities/:id/images` (valida que cada key empieza por `<tenant>/<facility>/images/`).

### `facility_floors`

Plantas dentro de un local (opcional).

- id, facility_id, name, floor_number, plan_image_url, plan_width_px, plan_height_px

### `unit_types`

Tipologías de trastero del tenant.

- id, tenant_id, name, description, default_price_monthly, color (hex, para visualización), features (jsonb: climatizado, vigilancia, etc.)

### `units`

Cada trastero individual.

- id, tenant_id, facility_id, floor_id (nullable), unit_type_id, code (único por facility), width_m, depth_m, height_m, area_m2 (calculado), volume_m3 (calculado), status (available/occupied/reserved/maintenance/blocked), base_price_monthly, plan_x, plan_y, plan_width, plan_height, plan_shape (jsonb, para polígonos), notes

> `area_m2` y `volume_m3` se implementan como columnas `GENERATED ALWAYS AS` en Postgres para garantizar coherencia (no se pueden setear desde la app).

### `unit_saved_views`

Vistas de la lista de Trasteros, compartidas por el equipo (RLS): `name` (único por tenant), `filters` (jsonb), `created_by_user_id`.

En `units`, además: `features` (text[]), `images` (text[], claves del bucket público), `out_of_service_reason` y `out_of_service_since`.

### `unit_tenancies`

Cada tramo de un contrato en un trastero (RLS): `unit_id`, `contract_id`, `started_on`, `ended_on` (null = sigue), `price_monthly`. Un traslado cierra un tramo y abre otro. La mantiene el disparador `contracts_unit_tenancy` (función `contracts_sync_unit_tenancy`) al firmar, trasladar, cambiar la cuota, terminar, cancelar o empezar una reserva anticipada; una reserva anticipada sin empezar no tiene tramo. Único: un tramo abierto por contrato. Un trastero con tramos no se borra (FK `RESTRICT`).

### `unit_status_history`

Auditoría de cambios de estado.

- id, unit_id, previous_status, new_status, changed_by_user_id, reason, occurred_at

## 3. Pricing

### `pricing_rules`

Reglas de pricing dinámico.

- id, tenant_id, name, scope (unit/unit_type/facility/tenant), target_id, type (seasonal/occupancy_based/duration_discount), conditions (jsonb), price_modifier_type (percentage/fixed), price_modifier_value, valid_from, valid_until, priority, is_active

### `promotions`

Códigos promocionales.

- id, tenant_id, code (único por tenant), name, discount_type (percentage/fixed/free_months), discount_value, applies_to (jsonb), max_uses, used_count, valid_from, valid_until, is_active
- **Gestión + aplicación (2026-06-22)**: CRUD `/promotions` (`promotions:read`/`promotions:manage`) + `POST /promotions/validate`. Se aplica en el alta de contrato vía `CreateContractSchema.promotionCode` → fija `contracts.discount_amount` recurrente + incrementa `used_count` (atómico, en la transacción). Solo percentage/fixed en alta. Las **recompensas de referidos** se generan como promociones `REF-XXXX` de un solo uso (`max_uses=1`).

### `coupons` y `coupon_redemptions` (2026-10-16)

Cupones: descuento sobre el **pago que se hace al contratar** (de 1 a 12 meses por adelantado), no sobre las renovaciones. Distintos de `promotions`, que descuentan todas las cuotas.

- `coupons` (RLS): id, tenant_id, code (único por tenant), name, discount_type (percentage/fixed/free_months; en free_months, `discount_value` = meses regalados), discount_value, min_months (meses mínimos pagados; en free_months debe superar a los regalados), min_amount (alquiler mínimo del periodo, sin IVA), unit_type_ids[] y facility_ids[] (vacío = todos), new_customers_only (sin ningún contrato firmado), once_per_customer (un uso por cliente, 2026-10-16), max_uses, used_count, valid_from, valid_until, is_active.
- `coupon_redemptions` (RLS): cada uso — coupon_id, customer_id, contract_id (único: un cupón por contrato), invoice_id, months, discount_amount, free_months.
- El cálculo es `quoteCoupon` (shared, en céntimos): % sobre todos los meses pagados, € fijo hasta el alquiler, meses gratis = los regalados × la cuota (se paga al menos un mes). La fianza y el seguro no se descuentan. El uso se reserva con `CouponsService.redeemInTx` (incremento condicionado a `used_count < max_uses`). Un cupón ya usado no se borra (409 `coupon_in_use`), se desactiva.

### `ad_metrics_daily` (2026-10-22)

- `ad_metrics_daily` (RLS): tenant_id, marketing_channel_id (CASCADE), platform (`google_ads` | `meta_ads`), campaign_id, date, cost, impressions, clicks, conversions (las de la plataforma; Google admite fracciones), updated_at. Única por canal y día. La rellena la misma sincronización que crea los gastos (`expenses.external_ref`), también los días sin gasto.

### Instagram y Facebook orgánico (2026-10-22)

- `tenant_social_accounts` (RLS, una por tenant): page_id, page_name, instagram_user_id/username (cuenta profesional vinculada), access_token_encrypted (token de la página, AES-GCM con AAD = tenant), status (`connected` | `error`), last_error, connected_at, last_synced_at. Conectar otra página borra lo descargado de la anterior; anonimizar el tenant borra todo.
- `social_daily_metrics` (RLS, única por tenant, red y día): network (`instagram` | `facebook`), followers, new_followers, reach, views, profile_views, website_clicks, engagements; null = Meta no la dio (una descarga posterior no borra un valor guardado). ~16 meses.
- `social_posts` (RLS, única por tenant, red y `external_id`): published_at, caption (500), media_type, permalink, thumbnail_url, likes, comments, shares, saves, reach, views. Publicaciones de los últimos 90 días, se actualizan en cada descarga.

### Resumen de marketing por correo (2026-10-22)

- `tenants.marketing_report_enabled` (por defecto **sí**) y `marketing_report_last_month` (`YYYY-MM` del último enviado, también de un mes sin actividad que no se envía, para no repetirlo).

### Google Analytics 4 (2026-10-22)

Datos de la propiedad de GA4 del tenant (Web Premium), descargados cada día por la cuenta de servicio de la plataforma. Agregados, sin datos personales.

- `tenant_ga4` (RLS, uno por tenant): property_id, status (`pending` | `connected` | `error`), last_error, connected_at, last_synced_at. Cambiar de propiedad borra lo descargado.
- `ga4_source_rows` (RLS): date, source, medium, campaign, device, sessions, engaged_sessions, page_views, key_events (único por tenant y esas dimensiones).
- `ga4_page_rows` (RLS): date, page_path, page_views, sessions (único por tenant, día y página).
- Al conectar se descargan 120 días; cada día, los 6 últimos (se sustituyen); se guardan unos 16 meses.

### `web_events` (2026-10-22)

Analítica propia de la web del tenant (todas las páginas: portada, locales, blog, landings, reserva). Sin IP ni datos personales.

- `web_events` (RLS): tenant_id (CASCADE), visitor_id (id aleatorio del navegador, el mismo de las landings), kind (`page_view` | `call_click` | `whatsapp_click` | `email_click` | `directions_click`), path (como lo ve el visitante: `/s/<slug>/precios` → `/precios`, `/book/<slug>` → `/reservar`), source/medium/campaign (origen recordado de la visita), device (`mobile` | `tablet` | `desktop`), created_at. Índices `(tenant_id, created_at)` y `(tenant_id, visitor_id, created_at)`.
- Una página vista cuenta una vez por visitante y página cada 30 min; un clic repetido en 10 s, una vez. Los robots no se guardan. Se borran a los `RETENTION_WEB_EVENTS_DAYS` (480).

### `promo_landings` (2026-10-16)

Landings de promoción de la web del tenant (extra Web Premium), en `/promo/<slug>`.

- `promo_landing_visits` (RLS): tenant_id, promo_landing_id (CASCADE), visitor_id (id aleatorio del navegador, sin datos personales), source, medium, campaign, created_at.
- `marketing_channels.promo_landing_id` (FK SET NULL): canal cuyo enlace corto / QR lleva a esa landing.

- `promo_landings` (RLS): id, tenant_id, name (interno), slug (único por tenant), is_active, starts_at/ends_at (opcionales; fuera de ellas no se sirve), headline, subheadline, offer_text, body, benefits[], conditions, cta_label, hero_image_key (bucket público, `<tenant>/promo/<id>/…`), coupon_id (FK coupons, SET NULL; opcional), facility_ids[] y unit_type_ids[] (vacío = todos), show_countdown, show_testimonials, show_faq, show_contact, seo_title, seo_description, indexable (por defecto false), content (jsonb, 2026-10-30: textos de cada bloque, cuáles se ven y su orden; `PromoLandingContent` en shared — sustituye a offer_text, body, benefits, conditions, cta_label y show_testimonials/faq/contact, que se conservan sin uso), short_path (bool: con dominio propio responde también en `/<slug>`), created_at, updated_at.

## 4. Inquilinos finales

### `customers`

Inquilinos del tenant.

- id, tenant_id, customer_type (individual/business), first_name, last_name, company_name, document_type, document_number, email, phone, address, city, postal_code, country, emergency_contact_name, emergency_contact_phone, notes, tags (array), portal_access_enabled, portal_password_hash, portal_session_version (va en el JWT del portal como `sv`; incrementarla revoca todas sus sesiones), kyc_verified, kyc_verified_at, deleted_at
- **Referidos (2026-06-22)**: `referral_code TEXT` (índice único parcial por tenant, autogenerado 8 chars sin ambiguos al verlo en el portal). Es el código que el inquilino comparte para referir a otros.

### `customer_documents`

Archivos del cliente.

- id, customer_id, type (id_front/id_back/proof_of_address/other), file_url (MinIO), file_name, mime_type, file_size, uploaded_by_user_id, expires_at

## 5. Contratos y reservas

- **Reservas antes de la apertura (2026-10-28)**: `facilities.pre_opening BOOLEAN DEFAULT false` (local por abrir), `opening_date DATE NULL` (fecha prevista, opcional) y `pre_opening_max_months INT DEFAULT 6` (plazo desde la reserva; sin abrir, el cliente puede cancelar con devolución total). `contracts.pre_opening BOOLEAN` (reserva anticipada), `pre_opening_date_confirmed` (la `start_date` es la de apertura; si no, es la fecha límite, provisional), `pre_opening_deadline DATE`, `pre_opening_started_at` (día de apertura: desde aquí acceso, trastero ocupado y facturación recurrente desde `billing_starts_on` = apertura + 1 mes) y `pre_opening_reminder_sent_at`. Mientras no empieza, el trastero queda `reserved` y el contrato no cuenta en el MRR, la recurrente ni el alcance de los accesos (`STARTED_CONTRACT_WHERE`). `contracts.pre_opening_deadline_notified_at` (aviso de plazo vencido, una vez) y `coupons.pre_opening_only` (cupón solo para reservas antes de la apertura).

### `contracts`

Contratos de alquiler.

- id, tenant_id, customer_id, unit_id, contract_number (único por tenant), status (draft/active/ending/ended/cancelled), start_date, end_date (nullable si indefinido), billing_cycle (monthly/weekly/daily), price (la facturada), deposit_amount, deposit_status (none/held/returned/partially_returned), deposit_returned_amount, deposit_settled_at, deposit_retention_reason, first_payment_deadline (booking self-service), signed_at, signed_pdf_url, signature_provider, auto_renew, cancellation_notice_days, notes, deleted_at
- **Anti-doble-ocupación (2026-07-09)**: índice único parcial `contracts_one_active_per_unit` sobre `(unit_id) WHERE status IN ('active','ending') AND deleted_at IS NULL` — máximo un contrato vivo por trastero (los draft no cuentan). Complementa el `pg_advisory_xact_lock(tenant, unit_id)` en `sign()`/`changeUnit()`. Prisma no soporta índices parciales → SQL crudo en la migración.

### `contract_events`

Historial del contrato.

- id, contract_id, event_type (created/signed/price_changed/unit_changed/paused/resumed/ended), payload (jsonb), created_by_user_id, occurred_at

### `reservations`

Reservas previas a la firma.

- id, tenant_id, unit_id, customer_id (nullable), lead_id (nullable), status (pending/confirmed/expired/converted/cancelled), reserved_until, deposit_paid, deposit_amount, notes

## 6. Facturación y pagos

### `invoices`

- id, tenant_id, `customer_id` (**NULLABLE desde Fase 13A.3** para soportar F2 sin destinatario identificado), contract_id (nullable, p.ej. ventas sueltas), invoice_number (único por tenant, secuencial conforme a normativa), issue_date, due_date, status (draft/issued/sent/paid/overdue/cancelled/refunded), subtotal, tax_amount, total, currency, pdf_url, notes, deleted_at
- **`facility_id`** (2026-09-27, nullable, FK `ON DELETE SET NULL`): local de una factura que no cuelga de un contrato (el pase nocturno, la señal de una reserva, una venta, una factura hecha a mano…; con contrato, el local es el de su trastero). Desde 2026-11-12 se pone al crearla: el indicado o el único local del negocio (`20270110100000_invoice_facility_backfill` lo rellenó en los negocios de un solo local). null = de toda la empresa. El cierre de caja por local la cuenta junto a las de contrato y venta.
- **Fase 11A.4 + 13A.3 — Tipo de factura y rectificativas**:
  - `invoice_type` (enum `F1 | F2 | R1 | R2 | R3 | R4 | R5`, default `F1`). F1 = completa con destinatario; F2 = simplificada (sin destinatario obligatorio, limites AEAT 400€/3000€). R1-R5 = rectificativas según causa AEAT.
  - `rectifies_invoice_id` (UUID, FK self, nullable). Apunta a la factura que está rectificando (solo en R1-R5).
  - `rectification_reason` (text, nullable). Obligatorio en R1-R5; queda en el XML AEAT.
  - `correction_method` (enum `by_differences | by_substitution`, nullable). En el XML AEAT mapea a `<TipoRectificativa>I</TipoRectificativa>` (diferencias, Fase 11A.4) o `<TipoRectificativa>S</TipoRectificativa>` (sustitución, Fase 13A.3) con bloque `<ImporteRectificacion>`.
  - `simplified_justification` (enum `reparation | transport | restaurant | parking | other`, nullable). Solo en F2 cuando el total excede 400€ (permite hasta 3000€). El XML emite `<FacturaSinIdentifDestinatarioArt61d>S</...>` cuando no hay `customer_id`.

### `invoice_items`

- id, invoice_id, description, quantity, unit_price, tax_rate, tax_amount, total, related_contract_id, related_product_id, period_start, period_end

### `payments`

- id, tenant_id, invoice_id, customer_id, amount, currency, method (card/sepa/cash/transfer/other), status (pending/processing/succeeded/failed/refunded), gateway (stripe/gocardless/redsys/manual), gateway_payment_id, gateway_response (jsonb), paid_at, refunded_at, failure_reason
- **Anti-doble-cobro**: índice único parcial `payments_one_live_gateway_charge` sobre `(invoice_id) WHERE gateway IN ('stripe','gocardless') AND status IN ('pending','processing')` — máximo un cobro de pasarela **en curso** por factura; confirmados puede haber varios (cuotas de un plan, cobros parciales). `chargeInvoice` toma `pg_advisory_xact_lock(tenant, invoice_id)` y después la fila de la factura, y vuelve a comprobar estado, pendiente y remesas antes de reservar (409 `invoice_changed`). Un cobro confirmado se registra siempre; lo que sobra se avisa (`payment.overpaid`). `amountPaid` se actualiza con `increment` atómico (no read-modify-write). Dedup de webhooks entrantes: `processed_stripe_events` (PK = event id) y, para GoCardless, `gocardless_tenant_events` (PK = tenant + event id, con RLS; `processed_gocardless_events` solo se lee para los avisos anteriores).

### `payment_methods`

Métodos guardados del cliente.

- id, customer_id, type (card/sepa), gateway, gateway_token, last4, brand, exp_month, exp_year, is_default, mandate_reference

### `dunning_actions`

Gestión de impagos.

- id, invoice_id, action_type (email_reminder/sms_reminder/late_fee/access_block/legal_notice), scheduled_for, executed_at, result, notes

## 7. Control de accesos físicos

### `access_credentials`

Credenciales de acceso.

- id, tenant_id, customer_id, contract_id, type (pin/qr/nfc/app), value_hash, valid_from, valid_until, is_active, revoked_at, revoked_reason

### `access_logs`

Registro de accesos.

- id, tenant_id, facility_id, unit_id (nullable), customer_id (nullable), credential_id (nullable), access_type (facility_entry/facility_exit/unit_open), granted (boolean), denial_reason, device_id, occurred_at

### `access_devices`

Dispositivos físicos.

- id, tenant_id, facility_id, unit_id (nullable), device_type (gate/keypad/smart_lock/qr_reader), vendor, model, external_id, status (online/offline/error), last_seen_at, config (jsonb)

## 8. CRM y comunicaciones

### `leads`

- id, tenant_id, facility_id (nullable), name, email, phone, source, interested_unit_type_id (nullable), message, status (new/contacted/visit_scheduled/quoted/converted/lost), assigned_to_user_id, converted_to_customer_id (nullable), lost_reason

### `communications`

Log unificado de mensajes.

- id, tenant_id, customer_id (nullable), lead_id (nullable), channel (email/sms/whatsapp/internal_note), direction (in/out), subject, body, status (queued/sent/delivered/opened/failed), provider_message_id, sent_at, opened_at, error
- **contract_id / invoice_id** (2026-09-26, nullable, FK `ON DELETE SET NULL`): el recurso que originó el mensaje (recordatorios de pago y dunning → factura; firma, subidas de precio, valoraciones y alta de acceso → contrato; automatizaciones según su `entityType`). El historial `/communications` enlaza a inquilino, contrato, trastero y factura, y el API filtra por `?contractId=`/`?invoiceId=`. Los envíos anteriores quedan sin vínculo (no hay backfill).
- **is_marketing** (2026-10-01): envío comercial (campaña, win-back). Lleva pie y cabecera de baja y, al enviarse, se omite (`skipped`) si el destinatario se dio de baja. Relacionado: `customers.marketing_opt_out_at` (baja; un cliente recibe campañas mientras sea null) y `leads.marketing_consent_at`/`marketing_opt_out_at` (un lead solo con consentimiento y sin baja).

### `notifications` / `notification_reads`

`notifications.facility_id` (2026-10-02, nullable): local al que se refiere el aviso; null = toda la empresa. Un usuario con locales asignados (`user_facilities`) solo ve los de sus locales y los de empresa. El leído es **por usuario** en `notification_reads` (`notification_id`, `user_id`, `tenant_id`, `read_at`; PK notificación+usuario; RLS). `notifications.read_at` está obsoleto.

### `email_suppressions` (global, sin RLS, REVOKE al rol de la app)

Lista de supresión de correo. `email` (minúsculas), `tenant_id` (null = todos los tenants), `scope` (`all` = no se envía nada; `marketing` = solo se omiten las comunicaciones comerciales), `reason` (`hard_bounce`/`invalid_email`/`blocked`/`complaint`), `provider`, `detail`, `created_at`. Único `(email, tenant_id) NULLS NOT DISTINCT`. La alimentan los avisos de entrega de Brevo/Resend; un envío a una dirección con bloqueo total queda `skipped`. Desde el 2026-12-05 una queja sobre un correo de la plataforma ya no crea filas `marketing` sin tenant (la migración las pasa a `platform_news_opt_outs` y las borra).

### `platform_news_opt_outs` (global, sin RLS, REVOKE al rol de la app; 2026-12-05)

Baja única de las «novedades y ofertas» de TrasterOS **por dirección**: anuncios comerciales, resumen mensual de novedades, playbook de retención y ofertas de extras. `email` (PK, minúsculas y sin espacios, CHECK), `opted_out_at`, `source` (`unsubscribe_link`/`digest_link`/`spam_complaint`/`profile`/`admin`/`migrated`), `user_id`, `super_admin_id` y `email_log_id` (informativos, sin FK). Borrar la fila = volver a darse de alta. La migración `20270509110000_platform_news_opt_out` copia las bajas por usuario (`users.platform_news_opt_out_at`, ya obsoleta, y `email_notice_prefs.product_updates_digest = false`, que se quita) y las quejas globales de `email_suppressions`. `platform_email_logs.complained_at`: el destinatario lo marcó como spam.

### `message_templates`

- id, tenant_id, name, channel, subject, body, variables (jsonb), category, is_active

### `automation_rules`

- id, tenant_id, name, trigger_event, conditions (jsonb), actions (jsonb), is_active, last_run_at
- El enum `automation_trigger` añadió en 2026-06-22 los valores `review_request` y `review_submitted` (ciclo de valoración NPS).

### `reviews` (2026-06-22)

Valoraciones (NPS) del inquilino post-contratación. RLS por `tenant_id`.

- id, tenant_id, customer_id, contract_id (nullable), `token` (único, enlace público), token_expires_at, status (pending/submitted/expired), `nps_score` (0-10), `rating` (1-5), comment, channel (email/whatsapp/manual), source, requested_at, submitted_at, ip, user_agent
- Solicitud manual (`POST /reviews/request`) o cron `reviews.auto-request`. Pública por token: `GET/POST /public/reviews/:token`. Stats NPS en `GET /reviews/stats`. Permiso nuevo `reviews:read`/`reviews:write`.
- **Google Business Profile (2026-06-22)**: `tenants.google_review_url`; al enviar la valoración, si `nps_score >= 9` (promotor) y el tenant tiene el link, `submitByToken` lo devuelve y la página pública invita a dejar la reseña en Google.

### `referrals` (2026-06-22)

Programa de referidos. RLS por `tenant_id`.

- id, tenant_id, referrer_customer_id, referred_customer_id (**único** — un cliente se refiere una vez), status (pending/converted/cancelled), reward_promotion_id (FK a `promotions`, nullable), converted_at, created_at
- Se registra en el alta del referido (best-effort, en la transacción). El listener `domain.contract_signed` lo marca `converted` + genera la promoción-recompensa. Vista del portal `GET /portal/me/referrals`, panel `GET /referrals` (permiso `referrals:read`).

### `campaigns` (2026-06-22)

Campañas segmentadas por email. RLS por `tenant_id`.

- id, tenant_id, name, channel (email), subject, body_text, `segment` jsonb (audiencia clientes/leads + filtros), status (draft/sending/sent/cancelled), audience_count, sent_count, scheduled_for, sent_at, created_by_user_id
- Al enviar (`POST /campaigns/:id/send`) se resuelve la audiencia (con `withTenant`) y se encola una `communications` por destinatario (`source=campaign:<id>`, subject/body renderizados por destinatario). Permisos `communications:read`/`communications:send`.

### `ai_conversations` + `ai_messages` (2026-06-22)

Asistente IA para staff. RLS por `tenant_id`; conversaciones **por usuario** (`user_id`).

- **`ai_conversations`**: tenant_id, user_id (FK users), title.
- **`ai_messages`**: conversation_id, role (user/assistant), content, `tools_used` (jsonb, herramientas consultadas para transparencia).
- El asistente usa herramientas de lectura ejecutadas con el contexto del tenant **y del usuario** (solo las que su rol permite, filtradas por su `facilityScope`, 2026-09-28). Permiso `ai:use` (owner/manager/staff).
- **`ai_pending_actions`** (2026-09-28, RLS): acciones que el asistente IA propone y el usuario confirma o descarta. conversation_id (CASCADE), message_id (SET NULL), user_id (quien la propuso y la decide), `type` (create_task/payment_reminder/customer_message), `payload` jsonb validado, `summary`, `status` (proposed/confirmed/discarded/failed), `result` jsonb (`link` o `error`), created_at, resolved_at.

### `bank_statements` + `bank_statement_transactions` (2026-06-22)

Conciliación bancaria (Norma 43). RLS por `tenant_id`.

- **`bank_statements`** (extracto importado): filename, account_label, currency, start/end_date, initial/final_balance (céntimos), transaction_count.
- **`bank_statement_transactions`** (movimiento): operation/value_date, `amount` (céntimos **con signo**: + abono, − cargo), concept_common/own, reference1/2, document_number, description, status (pending/matched/ignored), matched_invoice_id (FK SET NULL).
- Flujo: `POST /bank-statements/import` parsea el fichero N43 → extracto + movimientos. El detalle sugiere facturas (issued/overdue con importe pendiente exacto) por cada abono pendiente; `match` marca la factura pagada (`markPaidManually`, bank_transfer). v1 solo abonos; cargos informativos. Permisos `invoices:manage` (import/match) / `payments:read` (lecturas).

### `sepa_settings` + `sepa_mandates` + `sepa_remittances` + `sepa_remittance_items` (2026-06-22)

Remesas SEPA (adeudos directos, fichero pain.008). RLS por `tenant_id`.

- **`sepa_settings`** (acreedor, única por tenant): creditor_name, creditor_id (identificador del acreedor SEPA), creditor_iban_encrypted (AES-GCM), creditor_bic, enabled, `prenotice_days` (días de preaviso de los cargos, 14 por defecto = reglamento SEPA; 2026-10-01).
- **`sepa_mandates`** (por cliente): reference (única autogenerada), iban_encrypted + iban_last4, bic, signed_at, sequence_type (FRST→RCUR), status (active/cancelled). Índice parcial **único mandato activo por cliente**.
- **`sepa_remittances`** (lote): message_id, collection_date, status (generated/confirmed/cancelled), item_count, total_amount (céntimos), xml.
- **`sepa_remittance_items`** (por factura): invoice_id (único **parcial**: una sola remesa viva —`status` pending/collected— por factura; tras una devolución o una remesa cancelada puede presentarse otra vez), mandate_id (FK), amount (céntimos), sequence_type, end_to_end_id (con sufijo por remesa), `status` (pending · collected · failed · returned · cancelled, migración `20261005120000`) + `failure_reason`.
- Flujo: config acreedor + mandatos → `POST /sepa/remittances` genera el XML pain.008 → descargar → `POST /sepa/remittances/:id/confirm` marca las facturas pagadas (manual, methodType `sepa_debit`) + mandatos FRST→RCUR. Permisos `invoices:manage` (remesas) / `payments:charge` (mandatos) / `billing:configure` (settings).

### `rent_increases` + `rent_increase_items` (2026-06-22)

Subidas de precio a clientes en cartera (ECRI). RLS por `tenant_id`.

- **`rent_increases`** (la tanda): id, tenant_id, name, `scope` jsonb (antigüedad mínima + local/tipo), increase_type (percentage/fixed), increase_value, effective_date, status (scheduled/applied/cancelled), affected_count, applied_count, mrr_delta, notice_sent, created_by_user_id, applied_at
- **`rent_increase_items`** (por contrato, congela el cambio): id, tenant_id, rent_increase_id (FK), contract_id (FK), old_price, new_price, status (pending/applied/skipped), skip_reason, applied_at. Único `(rent_increase_id, contract_id)`.
- Al crear se congelan los items + se envía el preaviso por email. El cron `rent-increases.apply` (o el botón manual) aplica en `effective_date`: `contract.price_monthly = new_price` + `contract_event 'price_changed'`. La facturación recurrente lee `price_monthly`. Permiso `contracts:manage`.

### `insurance_plans` (2026-06-22)

Planes de seguro / protección de contenido (catálogo del tenant). RLS por `tenant_id`.

- id, tenant_id, name, monthly_price, coverage_amount, tax_rate (default 21), description, is_active
- Se asigna a un contrato vía `contracts.insurance_plan_id` (FK SET NULL) + `contracts.insurance_price` (**snapshot** de la prima al asignar). La facturación recurrente añade una línea de la prima a la factura mensual del alquiler. CRUD `/insurance-plans` (permisos `insurance:read`/`insurance:manage`); asignación `PUT /contracts/:id/insurance` (`contracts:write`).

### `contract_insurance_periods` (2026-12-03, migración `20270504100000_insurance_periods_notice`)

Historial del seguro de cada contrato: un periodo por plan y prima. RLS por `tenant_id`.

- id, tenant_id, contract_id (FK CASCADE), insurance_plan_id (FK SET NULL), plan_name, monthly_premium, coverage_amount, tax_rate (congelados), starts_on, ends_on (DATE, ambos incluidos; null = sigue), starts_with_contract
- Un solo periodo abierto por contrato (índice único parcial). `starts_with_contract`: empieza con el contrato y sigue su fecha de inicio si cambia.
- Se escribe al poner, cambiar o quitar el seguro y al terminar o cancelar el contrato. Lo usan la pestaña «Asegurados» de Seguros y los informes `insured_units` e `insurance_month`, que recortan cada periodo a las fechas del contrato.
- Relleno inicial: un periodo por contrato con seguro, desde su inicio.
- El vaciado de datos de prueba lo borra; anonimizar lo conserva (sin datos personales).

`contracts.notice_received_on` (DATE, misma migración): día en que el inquilino avisó de la baja; el preaviso y la regla de fin de mes cuentan desde él.

## 9. Operativa interna

### `tasks`

- id, tenant_id, facility_id (nullable), unit_id (nullable), customer_id (nullable), assigned_to_user_id, title, description, priority (low/medium/high/urgent), status (open/in_progress/done/cancelled), due_date, completed_at, created_by_user_id

### `incidents`

- id, tenant_id, facility_id, unit_id (nullable), reported_by_user_id, type (water_damage/lock_broken/cleaning/security/other), description, severity (low/medium/high/critical), status (open/in_progress/resolved/closed), photos (array de URLs MinIO), resolved_at, resolution_notes
- `visible_to_customer` (2026-11-14, migración `20270122100000_daily_ops_review`): el inquilino la ve en su área de clientes. Las que él reporta nacen visibles; las del equipo, no salvo que se marque.
- `category`, `photos` (jsonb `[{id, key, mimeType, filename, createdAt}]`), `response_due_at`/`first_response_at` (plazo de la primera respuesta según `tenants.incident_response_hours`), `cost`, `expense_id` (FK SET NULL) e `insurance_claim_status/ref/amount` (2026-11-14, migración `20270123100000_daily_ops_features`).

### `products`

Productos accesorios para venta.

- id, tenant_id, name, sku, description, price, tax_rate, stock, is_active

### `product_sales`

- id, tenant_id, customer_id (nullable), invoice_id (nullable), product_id, quantity, unit_price, total, sold_at, sold_by_user_id

## 10. Auditoría e integraciones

### `audit_logs`

- id, tenant_id, user_id (nullable), action, entity_type, entity_id, changes (jsonb con before/after), ip_address, user_agent, occurred_at.
- RLS por `tenant_id`.

### `security_events` (Fase 11A.1)

Tabla **global**, sin `tenant_id`, **sin RLS**. Acceso exclusivo via `PrismaAdminService`. Recoge intentos de auth fallidos cuando aún no hay tenant context (email inexistente, tenant inexistente, throttled, etc.) y otros eventos de seguridad transversales.

- `id`, `event_type`, `email_attempted` (nullable), `tenant_slug_attempted` (nullable), `ip_address`, `user_agent`, `metadata` (jsonb, p.ej. `{ reason, route, ... }`), `created_at`.
- `SecurityEventsService.record()` es **defensivo**: cualquier error al persistir se loguea pero no rompe el flujo de auth.
- Eventos registrados: `login_failed_email_not_found`, `login_failed_tenant_not_found`, `login_failed_wrong_password`, `login_failed_throttled`, `register_throttled`, `password_reset_throttled`, `invitation_token_invalid`, `refresh_token_reuse`.
- Cron diario `0 3 * * *` borra eventos con `created_at < now() - interval '90 days'`.

### `api_keys` (Fase 14A.3)

Credenciales programáticas por tenant. RLS por `tenant_id`.

- `id`, `tenant_id`, `name`, `key_prefix` (12 primeros chars del plaintext, para mostrar en UI), `key_hash` (argon2id del `secret`), `scopes` (text[]), `last_used_at`, `revoked_at`, `created_at`, `created_by_user_id`.
- Plaintext del token: `sk_live_<tenantId>.<secret>`. Sólo el hash del `secret` se persiste; el plaintext se devuelve **una sola vez** en `POST /settings/api-keys`.
- `scopes`: whitelist tipo `invoices:read`, `customers:write`, `*`. La validación de scope la hace el guard del endpoint correspondiente.
- `ApiKeyGuard` extrae `Authorization: Bearer sk_live_*`, hace lookup por prefix + `argon2.verify` del secret, actualiza `last_used_at` y rellena el request context con `{ tenantId, apiKeyId, scopes }`.

### `webhooks` (Fase 14A.3)

Webhooks salientes por tenant. RLS por `tenant_id`.

- `id`, `tenant_id`, `name`, `url`, `secret` (cifrado AES-256-GCM con `CryptoService` y `MASTER_ENCRYPTION_KEY`), `events` (text[]), `is_active`, `created_at`, `revoked_at`.
- `events` está restringido a la whitelist: `invoice.created`, `invoice.paid`, `invoice.overdue`, `contract.signed`, `lead.created`. Cualquier valor fuera de ella devuelve `400 webhook_event_invalid`.
- `url` validada: solo `https://...`, rechazada si resuelve a IPs privadas (defensa contra SSRF interno).
- `POST /settings/webhooks/:id/rotate-secret` genera un secret nuevo y devuelve plaintext una vez.

### `webhook_deliveries` (Fase 14A.3)

Cada intento de entrega genera una fila. RLS por `tenant_id`.

- `id`, `tenant_id`, `webhook_id`, `event_type`, `payload` (jsonb), `signature`, `attempts`, `status` (`pending | success | failed`), `status_code`, `response_body`, `error_message`, `scheduled_for`, `delivered_at`, `created_at`.
- Índices: `(tenant_id, status)` para listados y `(webhook_id, created_at desc)` para el histórico del webhook.

**HMAC**: header `X-Storageos-Signature: t=<unix_ts>,v1=<hmacSha256Hex>` sobre `${ts}.${rawBody}`. Headers extra `X-Storageos-Event`, `X-Storageos-Delivery`.

**Retry**: cola BullMQ `webhooks`, job `deliver`, `attempts: 3, backoff: exponential 60s`. Si HTTP retorna 2xx → `status='success'`. Error técnico o status ≥ 500 → throw → BullMQ reintenta. Tras 3 intentos fallidos → `status='failed'` y no se reintenta hasta reenvío manual.

## Índices clave

- Todas las FK con índice.
- Compuesto `(tenant_id, ...)` en todas las queries habituales.
- `units (facility_id, status)` para vistas de plano.
- `invoices (tenant_id, status, due_date)` para dunning.
- `access_logs (tenant_id, occurred_at DESC)` para auditoría.
- Búsqueda full-text en `customers (full_name, email, phone, document_number)`.

## Reglas de integridad y negocio

- Un `unit` solo puede tener un `contract` activo (status `active` o `ending`) en un momento dado.
- `unit.status` se actualiza por trigger o servicio cuando cambia el estado de su contrato.
- `invoice_number` es secuencial e inmutable una vez emitida (requisito fiscal en España).
- `access_credentials` se revocan al terminar el último contrato vivo del inquilino (el repaso `access.sweep` recoge los restos) y se suspenden según la política de corte del tenant si hay `dunning_action` de tipo `access_block` activa.
- Borrar un `customer` con contratos activos no está permitido; se hace soft delete.
- La timezone de las fechas mostradas es la del `facility` correspondiente; las almacenadas siempre UTC.

## 11. Verifactu (Fase 4 + Fase 10)

España exige Verifactu para sociedades desde 2026-07-01. Implementado.

### `invoices` — campos Verifactu

- `hash` (text) — SHA-256 de la propia factura.
- `previous_hash` (text, nullable) — hash de la factura inmediatamente anterior de la misma serie. `NULL` solo en la primera factura de cada serie.
- `qr_code_url` (text) — URL del QR AEAT embebido en el PDF.
- `verifactu_mode` (enum: `verifactu` | `no_verifactu`) — modalidad declarada.
- `aeat_sent_at` (timestamptz, nullable).
- `aeat_status` (enum: `pending` | `accepted` | `accepted_with_warnings` | `rejected` | `error`).
- `aeat_response` (jsonb, nullable) — payload de respuesta + diagnóstico (`raw` AEAT + `mode`).
- `aeat_csv` (text, nullable) — Código Seguro de Verificación devuelto por AEAT.

### `sessions` (refresh del panel)

- `installed_app` (boolean): sesión abierta desde la app instalada en el móvil; caduca a los `JWT_REFRESH_APP_TTL_SECONDS` (90 días) en vez de 7 y lo heredan las sesiones que salen de ella al renovar. `revoked_reason` `lost_response`: sustituida porque la respuesta de la renovación no llegó al navegador.

### `platform_redsys_settings` / `platform_redsys_orders` (globales)

- TPV Redsys de la plataforma para cobrar la suscripción: `merchant_code`, `terminal`, `secret_key_encrypted` (AAD `platform-redsys-settings`), `environment`, `enabled`, `bizum_enabled`, `card_on_file_enabled`. Cada pago es una orden (`order` = número de pedido del TPV; `tenant_id`, `amount_cents`, `pay_method`, `status` pending/paid/failed/replaced, `ds_response`, `payment_id` del pago de la suscripción). REVOKE para `storageos_app`.

### `user_passkeys` (bloqueo de la app del móvil)

- Llave de acceso (Face ID / huella) de un usuario del panel: `credential_id` (único), `public_key`, `counter`, `transports`, `label`, `last_used_at`. RLS por tenant. En `users`: `app_pin_hash` (argon2id, PIN de respaldo de 4-6 cifras), `app_pin_failed_attempts` (5 seguidos cierran todas las sesiones) y `webauthn_challenge`/`webauthn_challenge_expires_at` (reto de un solo uso, 5 min).

### `invoice_series`

- `id`, `tenant_id`, `code` (único por tenant), `name`, `prefix`, `year_scope` (boolean), `next_number`, `numbering_year` (año de la numeración: en una serie por año, el primer número de un año nuevo vuelve a 1; migración `20261111100000_invoice_numbering_year`), `facility_id` (nullable), `is_active`.
- Índice único `invoices_series_sequence_unique` sobre `(tenant_id, series_id, EXTRACT(YEAR FROM issue_date), sequence_number) WHERE sequence_number > 0`: el número se repite en años distintos, nunca dentro del año.

### `tenant_aeat_credentials` (Fase 10 + Fase 11A.2)

Histórico de PKCS#12 por tenant. **Fase 11A.2 elimina la restricción `UNIQUE` sobre `tenant_id`** para permitir conservar las credenciales revocadas como auditoría de rotaciones.

- `id`, `tenant_id` (sin UNIQUE), `cert_p12_encrypted` (bytea, AES-256-GCM via `CryptoService` con `MASTER_ENCRYPTION_KEY`), `cert_password_encrypted` (text), `cert_common_name`, `cert_nif`, `cert_issuer`, `cert_valid_from`, `cert_valid_to`, `environment` (`sandbox`|`production`), `uploaded_by_id`, `uploaded_at`, `revoked_at`, `revoked_reason`.
- **Credencial activa**: la única fila del tenant con `revoked_at IS NULL`. El upload nuevo hace `updateMany { revokedAt: null } → set revokedAt: now()` + `create new` dentro de una `$transaction` (atómico). `DELETE /billing/aeat-credentials/me` setea `revoked_at` con motivo, no borra físicamente.
- Endpoint `GET /billing/aeat-credentials/history` (owner/manager) lista todas las filas (activa + revocadas) cronológicamente.

### `verifactu_emitters` y `verifactu_submissions` (2026-11-08)

Envío de los registros en lotes con control de flujo (art. 16 de la Orden HAC/1177/2024; migración `20270104100000_verifactu_submissions`, RLS).

- **`verifactu_emitters`**: una fila por emisor (`tenant_id` + `emitter_key` = `self` o el id del propietario, único). `next_send_at` y `wait_seconds` (la espera entre envíos que pidió la AEAT en la última respuesta), `retry_at`, `consecutive_failures` y `last_error` (envíos sin respuesta: se repiten a los 1, 2, 4… minutos, como mucho cada hora) y `lease_until` (quien envía reserva el emisor unos minutos: dos envíos del mismo emisor nunca van a la vez).
- **`verifactu_submissions`**: cada envío (hasta 1.000 registros de un emisor): `owner_id`, `emitter_tax_id`, `mode`, `status` (`accepted` | `partially_accepted` | `rejected` | `error` = sin respuesta válida), `csv` (el de la AEAT, acredita la remisión), `wait_seconds`, `record_count`, `accepted_count`, `rejected_count`, `message`, `sent_at`. Se guarda 4 años (`RETENTION_VERIFACTU_SUBMISSIONS_DAYS`).
- En `invoices`, `aeat_csv` es el CSV del envío que la registró y `aeat_response.submissionId` apunta a su envío. Desde la migración `20270105100000` lo pendiente se lee de `verifactu_records` (el índice `invoices_verifactu_pending_idx` se quitó). `verifactu_submissions` gana `fecha_fin_verifactu` (la renuncia que llevaba) e `incident` (salió con `Incidencia=S`).

### `verifactu_records` (2026-11-08)

Cada registro de facturación de Veri\*Factu (migración `20270105100000_verifactu_records`, RLS): el alta de una factura y, si los hay, sus registros de subsanación y su anulación.

- `tenant_id`, `owner_id` (emisor; null = el negocio), `invoice_id` (CASCADE), `kind` (`alta` | `anulacion`), `subsanacion`, `rechazo_previo` (`X` = la AEAT nunca registró la factura, `S` = la tenía y rechazó el registro anterior), `sin_registro_previo` (anulación de una factura que la AEAT no tiene).
- Cadena por emisor: `chain_seq` (único por `tenant_id` + emisor, sigue la numeración que ya tenían las facturas), `previous_record_id` y `previous_hash`, `hash`, `record_timestamp` (FechaHoraHusoGenRegistro) y `xml` (el registro tal como se generó: se envía ese, no se rehace).
- Estado en la AEAT: `status` (`pending` | `accepted` | `accepted_with_warnings` | `rejected` | `error`), `csv`, `response`, `sent_at`, `submission_id` (su envío) e `incident` (pendiente por una incidencia, art. 16.4). `reason` y `created_by_user_id` en las subsanaciones y anulaciones hechas a mano.
- Índice parcial `verifactu_records_pending_idx` sobre `(tenant_id, owner_id, chain_seq) WHERE status IN ('pending','error')`.
- `invoices.aeat_status/aeat_csv/aeat_response/aeat_sent_at` copian los del último registro de la factura. La migración crea el alta de cada factura que ya tenía huella.
- `invoices.voided_at`, `void_reason`, `voided_by_user_id`: anulada por haberse emitido por error (`status = 'cancelled'`; fuera de los libros como cualquier cancelada).
- `tenants.verifactu_end_date`: la baja programada (31-12 del año con registros); los envíos que salen hasta entonces llevan `FechaFinVeriFactu` (art. 17.3).

### Convención de `audit_logs`

Toda emisión de factura genera un `audit_log` con el hash y el `aeat_status` final.

## 12. RGPD

### `data_subject_requests`

- `id`, `tenant_id`, `customer_id` (nullable), `email`, `request_type` (`access` | `rectification` | `erasure` | `portability` | `restriction`), `status` (`open` | `in_progress` | `fulfilled` | `denied`), `submitted_at`, `due_at` (1 mes desde submitted_at), `fulfilled_at`, `notes`, `handled_by_user_id`.

### `consents`

- `id`, `tenant_id`, `customer_id`, `purpose`, `granted` (boolean), `granted_at`, `revoked_at`, `evidence` (jsonb con IP, user-agent, texto exacto).

## 13. Super admin y soporte (Fase 8 + 9A)

### `super_admins`

Tabla global sin `tenant_id`. RLS deshabilitada (acceso solo via `PrismaAdminService`).

- `id`, `email` (UNIQUE), `password_hash` (argon2id), `name`, `role` (`superadmin` | `support`), `is_active`, `created_at`, `last_login_at`.
- **Fase 9A** añade: `two_factor_secret` (cifrado AES-256-GCM, nullable), `two_factor_pending_secret`, `two_factor_enabled` (boolean), `two_factor_enrolled_at`. **2026-09 (#526):** `two_factor_last_step` (anti-replay TOTP, igual que en `users`).

### `super_admin_sessions` (Fase 9A)

Sesiones refresh del super admin. Token opaco `<sessionId>.<secret>` con hash argon2id.

- `id`, `super_admin_id`, `refresh_token_hash`, `user_agent`, `ip_address`, `expires_at`, `rotated_at`, `revoked_at`, `revoked_reason`, `replaced_by_session_id`.

### `super_admin_recovery_codes` (Fase 9A)

10 códigos `XXXX-XXXX` hashed argon2id, single-use.

- `id`, `super_admin_id`, `code_hash`, `used_at`, `created_at`.

### `impersonation_logs`

- `id`, `super_admin_id`, `tenant_id`, `user_id` (a quien impersona), `started_at`, `expires_at` (TTL 1h), `reason`, `audit_metadata` (jsonb).

### `support_tickets`

State machine `open` → `in_progress` → `waiting_customer` ⇄ `in_progress` → `resolved` → `closed`.

- `id`, `tenant_id`, `subject`, `status`, `priority` (`low` | `medium` | `high` | `urgent`), `category`, `assigned_to_super_admin_id` (nullable), `created_by_user_id`, `created_at`, `resolved_at`, `closed_at`.

### `support_ticket_messages`

- `id`, `ticket_id`, `author_user_id` (nullable, si autor tenant), `author_super_admin_id` (nullable, si autor staff), `body`, `is_internal` (boolean, mensajes privados admin no visibles al tenant), `created_at`.

### `super_admin_audit_logs` (Fase 12A.3)

Tabla **global**, sin `tenant_id`, **sin RLS**. Acceso solo via `PrismaAdminService`. Registra cada acción crítica del super admin para trazabilidad y cumplimiento.

- `id`, `super_admin_id`, `action`, `target_tenant_id` (nullable), `target_user_id` (nullable), `metadata` (jsonb), `ip_address`, `user_agent`, `created_at`.
- `SuperAdminAuditService.record()` es **defensivo**: errores al insertar se loguean pero no rompen el flujo del super admin.
- Endpoint `GET /admin/audit-logs` (AdminGuard) con filtros `superAdminId`, `action`, `targetTenantId`, rango de fechas y cursor.
- Acciones registradas: `admin.login.success`, `admin.login.failed`, `admin.2fa.enabled`, `admin.2fa.disabled`, `admin.2fa.recovery_codes_regenerated`, `admin.2fa.challenge.success`, `admin.2fa.challenge.failed`, `admin.tenant.impersonate`, `admin.tenant.suspended`, `admin.tenant.reactivated`, `admin.tenant.trial_extended`.

## 14. SaaS billing (Fase 8)

### `subscription_plans` — campos adicionales (Fase 8)

- `stripe_price_id_monthly`, `stripe_price_id_yearly`, `stripe_product_id`, `is_active`, `features` (jsonb).

### `tenant_subscriptions` — campos adicionales (Fase 8)

- `stripe_customer_id`, `stripe_subscription_id`, `stripe_status` (espejo del status de Stripe), `current_period_start`, `current_period_end`, `cancel_at_period_end` (boolean), `canceled_at`.

### `billing_mode` + `platform_sepa_*` — cobro SaaS por SEPA directo (2026-09-15/17, PRs #503-#505)

Tercer modo de cobro de la suscripción (junto a Stripe y manual), para domiciliar
la cuota directamente contra la propia cuenta bancaria de la plataforma (p.ej.
BBVA) sin la comisión de Stripe. Espejo, a nivel plataforma, del `SepaModule`
que cada tenant ya usa para domiciliar a sus inquilinos (§8) — mismo patrón
pain.008, pero sin API de banco: fichero que se sube a mano.

- **`tenant_subscriptions.billing_mode`** (`'manual'|'stripe'|'sepa'`, default
  `'manual'`, backfill desde `stripe_subscription_id IS NOT NULL`). Fuente de
  verdad explícita — antes se inferia solo de `stripe_subscription_id`.
  `'stripe'` solo se alcanza vía el webhook `customer.subscription.updated`
  (no es un destino directo de `setBillingMode`, que solo acepta
  `'manual'|'sepa'`).
- **`platform_sepa_settings`** (singleton, sin `tenant_id`, sin RLS — mismo
  patrón `findFirst() ?? create()` que `platform_dunning_settings`):
  creditor_name, creditor_id, creditor_iban_encrypted (AES-GCM, AAD fijo
  `'platform-sepa-settings'`), creditor_bic, enabled. Un único acreedor para
  **todos** los tenants en modo `'sepa'` — cambiar de banco es reapuntar esta
  fila, sin migración por tenant.
- **`platform_sepa_mandates`** (deudor = el TENANT, no un customer; sin RLS,
  scopeada por `tenant_id` explícito vía `PrismaAdminService`, como
  `tenant_subscription_payments`): reference (`MND-…`), iban_encrypted (AAD =
  `tenant_id`) + iban_last4, bic, signed_at, sequence_type (FRST→RCUR),
  status (active/cancelled). Autoservicio: solo el propio tenant lo crea; el
  admin solo ve/cancela (soporte). Un mandato activo por tenant por
  soft-cancel-and-replace en código.
- **`platform_sepa_remittances`** + **`platform_sepa_remittance_items`**
  (sin RLS, tablas de plataforma): remesa = lote (name, message_id,
  collection_date, status generated/confirmed/cancelled, item_count,
  total_amount céntimos, xml); item = **tenant + periodo** (no factura,
  a diferencia de `sepa_remittance_items`) — `mandate_id`, amount céntimos,
  sequence_type, end_to_end_id, **`period_covered` @db.Date + índice único
  parcial `platform_sepa_remittance_items_live_period` (tenant_id,
  period_covered) WHERE item_status IN (pending, collected)** (la clave
  anti-doble-cobro, ya que no hay invoice al que colgar el unique; solo en SQL
  desde la migración `20261030100000_platform_sepa_retry_bounced`: un adeudo
  devuelto se vuelve a domiciliar por el mismo periodo con EndToEndId
  `…-R<n>`), `item_status` (pending/collected/bounced), bounced_at,
  bounce_reason. Marcar un adeudo como devuelto retira de la suscripción el
  periodo que pagaba (y la pasa a `past_due` si ya venció).
- **Importe**: plan + add-ons NO suspendidos y NO ya cobrados por su propio
  subscription item de Stripe (evita el doble cobro de un add-on en
  `billing_mode='stripe'` individual).
- **Flujo**: `POST /admin/platform-sepa/remittances/preview` → `POST
.../remittances` genera el XML con `buildPain008` (reutilizada tal cual del
  módulo tenant-facing) → descargar y subir al banco → `POST
.../remittances/:id/confirm` reutiliza `BillingSaasService.
recordManualPayment` (provider `'sepa'`, mismo candado/dedup/extensión de
  periodo que el pago manual) por item + rota FRST→RCUR. Si el banco
  devuelve un adeudo ya cobrado: `POST .../remittance-items/:id/bounce`
  marca el item `bounced` y fuerza `status='past_due'` en la suscripción
  **explícitamente** (único punto sin webhook — el periodo ya se adelantó al
  confirmar, así que el cron de morosos manuales no lo detectaría hasta el
  siguiente vencimiento) — `PlatformDunningService.run()` recoge el
  `past_due` sin ningún cambio en ese servicio (ya es agnóstico del origen
  del impago).
- Endpoints admin-only (`AdminGuard`); mandato con endpoints self-service del
  tenant en `/settings/saas-billing/sepa-mandate`.

### Contabilidad: Holded y asesoría (2026-10-01, #573–#575)

- `holded_settings.invoice_series_id` / `credit_note_series_id` (TEXT): series de Holded marcadas «No enviar a Verifactu» donde se copian las facturas y las rectificativas del tenant.
- `payments.holded_synced_at` (TIMESTAMPTZ): cobro ya copiado a Holded. `invoices.holded_cancelled_at` (TIMESTAMPTZ): anulación ya copiada.
- Copia sin duplicados (migración `20261005100000_holded_sync_claims`): `invoices.holded_sync_state` (TEXT: null | `creating` reservada y enviando | `approving` creada en Holded, falta aprobarla) + `invoices.holded_sync_started_at`; `payments.holded_sync_started_at` (reserva del cobro) + `payments.holded_reviewed_at` (cobro ya copiado y luego devuelto/reembolsado, revisado a mano en Holded). Una reserva que se queda porque Holded no respondió no se reintenta sola: sale «para revisar» pasados 5 minutos.
- `tenants.billing_legal_name` / `billing_address` / `billing_city` / `billing_postal_code` (TEXT): datos fiscales del tenant como destinatario de sus facturas de suscripción (junto a `tax_id` y `country`). La factura (`platform_invoices.tenant_name` / `tenant_address`) guarda una copia al emitirse.
- `platform_billing_settings.own_tenant_id` (UUID, FK `tenants` SET NULL): negocio propio de la SL emisora, incluido en la exportación para la asesoría.
- `platform_invoices.invoice_type` (TEXT, `F1` por defecto; `R1`/`R4` en rectificativas), `rectifies_invoice_id` (UUID, FK a sí misma, RESTRICT), `rectification_reason`, `correction_method` (`substitution`|`differences`). Las rectificativas van en la serie `R<año>`; la original pasa a `status` `rectified` (sustituida) o `cancelled` (abonada por completo).
- `platform_billing_settings.holded_enabled` / `holded_api_key_encrypted` (AES-GCM) / `holded_invoice_series_id` / `holded_last_sync_at` / `holded_last_error` y `platform_invoices.holded_document_id`: copia en Holded de las facturas de suscripción (desactivada por defecto).

## 14.9. Seguridad — columnas y permisos (auditoría 4, 2026-09-25)

- `customers.portal_session_version` (INT, default 0, #521): versión de sesión
  del portal del inquilino; viaja en el JWT del portal como `sv` y se compara en
  cada request. Se incrementa al restablecer o desactivar la contraseña del
  portal y con «Cerrar sesiones del portal» (staff) → invalida todas las
  sesiones vivas.
- `customer_messages.sender_verified` (BOOLEAN, default true, #523): `false`
  solo en emails entrantes sin DMARC `pass` (el `From` podría estar
  falsificado); el chat del staff lo marca «remitente no verificado».
  `customer_messages` es el hilo inquilino↔staff (un hilo por cliente; `channel`
  portal/whatsapp/email, `sender_type` customer/staff).
- `users.two_factor_last_step` / `super_admins.two_factor_last_step` (BIGINT
  nullable, #526): anti-replay TOTP.
- **Permisos del rol `storageos_app`** (#527): sin acceso (`REVOKE ALL`) a las
  26 tablas globales de plataforma sin RLS (`super_admins*`, `security_events`,
  `impersonation_logs`, `platform_*`, `processed_*_events`, `cron_runs`,
  `mrr_snapshots`, `tenant_followups`, `tenant_lifecycle_emails`). Se conservan
  `subscription_plans` y `subscription_addons` (los leen consultas del tenant).
  ⚠️ Los default privileges conceden CRUD a `storageos_app` en cada tabla nueva:
  **una tabla global nueva debe incluir su propio `REVOKE` (o RLS) en la
  migración.**
- `customer_message_reads` (RLS, PK `customer_id`+`user_id`, `last_read_at`): hasta cuándo ha leído cada usuario del equipo la conversación con un inquilino (bandeja «Mensajes» y badges por usuario). Sin fila, cuenta desde el alta del usuario. `customer_messages.read_at` sigue siendo el leído del equipo (avisos sin repetir) y el del inquilino en el portal.
- `support_ticket_reads` (RLS, PK `ticket_id`+`user_id`, `last_read_at`): hasta cuándo ha leído cada persona un ticket. `tenant_platform_message_reads` (RLS, PK `user_id`, `last_read_at`): lo mismo con los mensajes de TrasterOS (`tenant_platform_messages.read_at` queda sin uso).
- `customer_conversations` (RLS, PK `customer_id`): estado (`pending`, `answered`, `closed`), `assigned_user_id` y `reply_token` de la dirección de respuesta. `customer_canned_responses` (RLS): respuestas guardadas. `customer_messages` gana `is_internal`, `is_auto` y `extra_attachments`; `support_ticket_messages`, `extra_attachments`; `support_tickets`, `rating`, `rating_comment`, `rated_at`, `reply_token` y `waiting_reminded_at`; `communications`, `reply_to`; `tenants`, `message_hours`, `message_auto_reply_enabled` y `message_auto_reply`.
- `tenant_platform_messages` (RLS): mensajes de TrasterOS al tenant (`kind` direct/announcement/retention, asunto, cuerpo, `ticket_id` del correo directo, `super_admin_id`, `read_at`). Los lee el tenant en Soporte.
- Adjuntos de mensajes: `support_ticket_messages` y `customer_messages` ganan `attachment_key`, `attachment_mime`, `attachment_name` (imagen o PDF en `uploads`).
- Mandato SEPA firmado: `sepa_settings.creditor_address/_postal_code/_city/_country`; `sepa_mandates.signature_status` (`pending` | `signed` | `external`, los que ya existían quedan `external`), `signing_token_hash/_expires_at`, datos del deudor (`debtor_*`), firma (`signer_name`, `signature_method`, `signature_image`, `typed_signature`) y constancia (`document_text`, `document_hash`, `signed_ip`, `signed_user_agent`, `signed_at_ts`).
- Mandato SEPA de la plataforma firmado: `platform_sepa_settings.creditor_address/_postal_code/_city/_country` y `prenotice_days` (5); `platform_sepa_mandates.signature_status` (`signed` | `external`, los existentes `external`), datos del deudor, firma (`signer_name`, `signer_user_id`, `signature_*`, `typed_signature`) y constancia (`document_text`, `document_hash`, `signed_ip`, `signed_user_agent`, `signed_at_ts`); `platform_sepa_remittance_items.prenotice_sent_at/_recipients`.
- Cobros del panel admin (2026-10-30, migración `20261207100000_admin_billing_features`): `platform_redsys_orders.months` (meses de la suscripción que paga la orden, 1 por defecto), `platform_sepa_settings.auto_prepare` (preparar la remesa sola) y `platform_sepa_remittances.stale_notified_at` (aviso de remesa sin confirmar, una vez).
- Caducidad del mandato: `sepa_mandates.last_collected_at` y `platform_sepa_mandates.last_collected_at` (DATE, último adeudo presentado; estado `expired` a los 36 meses sin cobros).
- Revisión del mandato (migración `20261110160000_sepa_mandate_review`): `sepa_mandates.prenotice_days` y `platform_sepa_mandates.prenotice_days` (preaviso pactado en ese mandato; relleno con el del texto firmado o, si no, el del ajuste del acreedor), `sepa_mandates.signing_link_sent_to` (email del enlace de firma) y `platform_sepa_remittance_items.prenotice_status` (`sent` | `failed` | `no_email`); `item_status` admite `cancelled`.

## 15. Pendiente / post-MVP

Estado tras cerrar Fases 1-14 (MVP completo):

- **Cache `analytics_snapshots`**: si los 4 KPIs crecen en coste, materializar diariamente. Hoy se calculan on-demand sin tabla de snapshots.
- **AEAT `getStatus` por CSV**: hoy sólo cubrimos envío síncrono de alta + rectificativas. Consultar el estado posterior por CSV queda fuera del MVP.
- **WhatsAppProvider real (Meta WABA)**: la abstracción y stub existen desde Fase 5; falta integrar el proveedor en producción.
- **GoCardless (SEPA) y Redsys (TPV)**: el `PaymentGateway` ya tiene la abstracción; falta implementación de proveedores.
- **Bulk imports**: tablas/endpoints para carga masiva de customers, units y contratos.
- **`tenant_aeat_credentials_history`** ya no aplica: la propia tabla `tenant_aeat_credentials` actúa como histórico desde Fase 11A.2.
- **`security_events`** ya no aplica: implementada en Fase 11A.1.
- **Anulación/rectificación Veri\*Factu (F2, R1-R5)** ya no aplica: implementada en Fases 11A.4 y 13A.3 (diferencias + sustitución).
- **`api_keys`, `webhooks`, `webhook_deliveries`** ya no aplica: implementadas en Fase 14A.3.

## 16. Infra runtime

Banderas y modelos transversales que afectan al despliegue, no a una tabla concreta.

### Proveedor de correo de la plataforma (2026-09-30)

- **`platform_email_settings`** (singleton global, sin RLS, `REVOKE` al rol de la
  app): `provider` (`'brevo'|'resend'|NULL`; NULL = variable `EMAIL_PROVIDER`) +
  `fallback_enabled` (si el principal falla se reintenta con el otro). Las claves
  siguen en variables de entorno; un proveedor sin clave se salta. El envío lo
  decide `RoutingEmailProvider` (token `EMAIL_PROVIDER`), con el ajuste cacheado
  30 s. `communications.provider` guarda el proveedor que entregó realmente.
- **`tenants.staff_email_settings`** (jsonb, default `{}`): avisos por email al equipo que el tenant ha apagado; ausente = activado.
- **`tenants.customer_email_settings`** (jsonb, default `{}`): correos automáticos al inquilino que el tenant ha apagado (`{"invoice_issued": false}`); una clave ausente = activado.
- **`platform_email_settings.tipo_labels`** (jsonb, default `{}`): texto de la variable `{tipo}` del nombre del remitente por correo concreto (solo los cambiados).
- **`platform_email_settings.senders`** (jsonb, default `{}`): remitentes de la plataforma `{ default?, account?, subscription?, billing?, admin_messages?, staff_notices? }`, cada uno `{ name?, email?, replyTo? }`; vacío = variables `EMAIL_FROM_*`.
- **`tenant_email_domains`** (RLS, 1 por tenant, `domain` único global porque
  todos viven en la cuenta Brevo de la plataforma): `from_local_part`,
  `from_name?`, `reply_to?`, `status` (`pending|verified|failed`), `dns_records`
  (jsonb normalizado de Brevo), `verified_at`, `last_checked_at`, `last_error`.
  Se usa solo si está `verified` **y** el plan incluye `custom_domain`.
  `ownership_token` + `ownership_verified_at`: prueba de propiedad por tenant
  (TXT `_trasteros.<dominio>` = `trasteros-verification=<token>`); `verified`
  exige Brevo autenticado **y** propiedad probada. Borrar la fila no borra el
  dominio de Brevo.

### Flag `ENABLE_WORKERS_IN_API` (Fase 14A.1)

Variable de entorno booleana (default `true`).

- `true` (dev y test): el proceso de `apps/api` registra los providers de las colas BullMQ y procesa jobs in-process. Cómodo para desarrollar sin levantar un proceso adicional.
- `false` (producción, `.env.prod`): `apps/api` sólo encola; los workers se ejecutan en `apps/worker` (proceso separado, mismos módulos pero sólo los `Processor`s de BullMQ). Permite escalar API ⇄ worker independientemente y aislar fallos.

### Endpoint OpenAPI gated (Fase 13A.2)

- `GET /api/docs` (Swagger UI) y `GET /api/docs-json` (schema) se montan siempre en dev/test.
- En producción se exponen sólo si `OPENAPI_ENABLED=true`. Cuando se habilita, debe quedar detrás de auth en Nginx Proxy Manager o accesible solo por VPN: el schema describe rutas internas no destinadas a público.

### Versionado URI (Fase 13A.2)

- `app.enableVersioning({ type: VersioningType.URI, prefix: 'v', defaultVersion: '1' })`.
- TODAS las rutas viven bajo `/v1/...`. Rutas legacy responden **`308 Permanent Redirect`** preservando método HTTP y body.
- Excepciones marcadas `VERSION_NEUTRAL`: `/health`, `/webhooks/*`, `/public/widget/*`, `/api/docs`, `/api/docs-json`, `/api/csp-report`.

- `users.email_notice_prefs` (jsonb, 2026-10-04): avisos por correo al equipo que el usuario cambió (`{tipo: bool}`); lo que falta toma el defecto de su rol (propietario/gestor: sí; resto: no).
- `platform_email_logs` (global, REVOKE, 2026-10-04): correos que manda la plataforma (no los de un tenant a sus inquilinos). `recipient`, `subject`, `body_text` (null en los de cuenta), `kind`/`category`, `status` (sent/delivered/bounced/failed/suppressed), `provider`, `provider_message_id`, `error_message`, `delivered_at`, `tenant_id` (FK SET NULL; desde 2026-12-05 lo dice cada envío y solo se deduce del destinatario como último recurso). Retención 180 días. Desde 2026-12-05 (`20270509140000_platform_email_log_rows`): `attempts`, `job_key` (único parcial: los reintentos de la cola actualizan la misma fila), `from_name`, `reply_to`, `headers` (jsonb, para reenviar igual), `customer_id` y `lead_id` (inquilino o contacto que nombra un aviso al equipo; se vacía al anonimizarlo), `resend_of_id` (FK a sí misma, SET NULL), `last_resent_at` (bloqueo del doble clic al reenviar) y `updated_at`. Anonimizar un tenant vacía también el asunto y los correos suyos sin tenant (invitaciones y direcciones solo suyas).
- `sepa_remittance_items.prenotice_*` (2026-10-04): constancia del preaviso SEPA de cada adeudo — `prenotice_status` (null = pendiente, `sent`, `disabled`, `no_email`, `failed`), `prenotice_at`, `prenotice_recipient`, `prenotice_subject`, `prenotice_text`, `prenotice_communication_id` (FK SET NULL). Los preavisos en `communications` se conservan `RETENTION_SEPA_PRENOTICE_DAYS` (430) días.
- `invoice_status` += `rectified` (2026-10-05, migración `20261005140000_invoice_status_rectified`): factura emitida anulada con una rectificativa de abono por el total. Cuenta en los informes fiscales y en la cadena Veri\*Factu; no se cobra. `cancelled` queda para borradores.
- `invoices.chain_seq` / `previous_invoice_id` / `aeat_record_timestamp` (2026-10-05, migración `20261005160000_verifactu_chain`): cadena Veri\*Factu por emisor (posición única por tenant, registro anterior) y la FechaHoraHusoGenRegistro usada en la huella. `hash`/`previous_hash` en mayúsculas.
- `invoices.kind` (`invoice` | `deposit_receipt`) + `bundled_with_invoice_id` (2026-10-05, migración `20261005180000_deposit_receipts`): justificante de fianza (no es factura: sin IVA, sin Veri\*Factu, fuera de informes fiscales, Holded e ingresos) y la factura con la que se cobra en un solo pago.
- **Gastos (2026-11-13, migración `20270115100000_expenses_features`)**:
  - `expense_suppliers` (RLS; nombre, NIF único por empresa, categoría, IVA, retención, modelo y forma de pago por defecto, `is_active`);
  - `expense_categories` (RLS; categorías propias, en el gasto `custom:<id>`);
  - `expense_budgets` (RLS; presupuesto mensual por categoría);
  - en `expenses`: `supplier_id`, `vendor_tax_id`, `invoice_number`, desglose (`base_amount`, `vat_rate`, `vat_amount`, `vat_deductible`, `withholding_rate`, `withholding_amount`, `withholding_model` 111|115, `total_amount`), justificante (`receipt_key/name/mime`) y pago (`payment_status` paid|pending, `paid_at`, `payment_method`, `due_date`, `cash_movement_id`). `amount` sigue siendo el coste (base + IVA no deducible).
  - en `recurring_expenses`: `frequency` (monthly|quarterly|yearly), `start_date`, `end_date`, `supplier_id`, `vendor`, `vendor_tax_id`, desglose y `payment_method`;
  - en `cash_movements`: el tipo `expense_payment`.
- `fiscal_period_closures` (2026-11-13, migración `20270116100000_fiscal_features`, RLS): cierre de un trimestre fiscal (`year`, `quarter`, `snapshot` jsonb con IVA devengado y deducible, resultado, retenciones 111/115 y recuentos, `closed_by_user_id`, `reopened_at`/`reopened_by_user_id`/`reopen_reason`). Un cierre vigente por trimestre (índice único parcial sin reabrir). Mientras está cerrado no se tocan los gastos ni se anulan por error las facturas de ese periodo. En la misma migración: `tenants.accountant_email`, `accountant_report_frequency` (`off`|`monthly`|`quarterly`) y `accountant_report_last_period` (envío automático a la asesoría).
- `invoices.customer_name_snapshot` / `customer_tax_id_snapshot` / `customer_address_snapshot` (2026-11-13, migración `20270114100000_expenses_fiscal_review`): datos del cliente al emitir, para el libro de IVA, el 347 y las exportaciones (relleno de las ya emitidas con la ficha de entonces). En la misma migración: `expenses.recurring_expense_id` (FK SET NULL a la plantilla que lo generó) y la unicidad de `expenses.external_ref` pasa a `(tenant_id, external_ref)`.
- `invoices.issue_on_payment` (2026-11-12, migración `20270113100000_invoice_issue_on_payment`): primera factura de una reserva online; borrador «pendiente de pago» que se emite (número, fecha del cobro y Veri\*Factu) al cobrarse. Si la reserva caduca, se anula sin número ni rectificativa. Índice parcial `invoices_issue_on_payment_idx` sobre los borradores que esperan su cobro.
- `platform_email_settings.brevo_events_last_at` / `resend_events_last_at` (2026-11-13, migración `20270117100000_email_delivery_checks`): último aviso de entrega recibido de cada proveedor; Correo saliente lo enseña para saber si el webhook está conectado. Un rebote temporal deja la comunicación `bounced` con «Rebote temporal: …» sin bloquear la dirección.
- `platform_email_settings.health_bounce_pct` / `health_complaint_pct` / `health_failure_pct` (double, por defecto 3, 0,1 y 5) y `health_min_volume` (int, 50) (2026-12-07, migración `20270510140000_email_delivery_health`): umbrales de la salud de la entrega de 30 días (Correos enviados → Salud); si una tasa los pasa con el volumen mínimo, sale un aviso en «Hoy» del super admin. CHECK: porcentajes entre más de 0 y 100, volumen ≥ 1.
- `contracts.specific_conditions` (2026-11-14, migración `20270118100000_contract_specific_conditions`): condiciones propias del contrato, escritas en el borrador; van en el texto que se firma («Condiciones específicas de este contrato:») y no se cambian tras la firma.
- `contract_annexes` (2026-11-14, migración `20270119100000_contract_annexes`, RLS): anexo a un contrato firmado. `number` (1, 2… por contrato, único con `contract_id`), `title`, `body`, `status` (`pending`|`signed`|`cancelled`), `terms_text` (texto completo congelado al crearlo; las partes salen de la cabecera del contrato firmado) y `document_hash`, enlace de firma (`signing_token_hash`, `signing_token_expires_at`, 14 días; `sent_to`), evidencia de la firma (`signed_at`, `signer_name`, `signature_method`, `signature_image`, `typed_signature`, `ip_address`, `user_agent`, `channel`), `pdf_key` (se genera la primera vez que se pide) y `cancelled_at`. Borra en cascada con el contrato; anonimizar quita IP, navegador y `sent_to`.
- Subidas de precio (2026-11-14, migración `20270120100000_rent_increases_review`): `tenants.rent_increase_notice_days` (preaviso mínimo, 30), `rent_increases.cancelled_at` y, en `rent_increase_items`, `effective_date` (día en que cambia la cuota de ese contrato: el de la subida o el inicio de su siguiente periodo si paga por adelantado), `notice_status` (`sent`|`no_email`|`failed`), `notice_communication_id` (FK SET NULL a `communications`) y `notice_sent_at`. Índice parcial de pendientes por fecha. Los cambios de cuota pendientes (programados o de una subida) se calculan con `common/price-changes.ts`.
- Cartera (2026-11-14, migración `20270121100000_portfolio_features`): en `contracts`, `rent_increase_exempt_until` (DATE) y `rent_increase_exempt_reason` («no subir hasta…»: fuera de las subidas y de la actualización anual hasta esa fecha) y `anniversary_update_pct` (DECIMAL(5,2), % propio de la actualización anual; null = el del negocio); `tenants.rent_increase_notice_template` (JSONB `{ es: {subject, body}, en? }`, null = el texto de serie); en `contract_annexes`, `action` (JSONB, lo que hace al firmarse: `{type: 'renewal', months, newPrice, expectedEndDate}`), `action_applied_at` y `action_error`.
- `payments.customer_id` opcional (2026-10-05, migración `20261005200000_payment_customer_optional`): el cobro de una factura simplificada (F2) sin cliente crea su pago.
- `platform_invoices.holded_sync_state`/`holded_sync_started_at`/`holded_credit_note_id`/`holded_payment_started_at`/`holded_payment_synced_at` + `platform_billing_settings.holded_credit_note_series_id` (2026-10-06, migración `20261006100000_platform_holded_claims`): copia en Holded de las facturas de suscripción sin duplicados y con rectificativas.
- `invoice_series.is_rectification` + valor `credit_note` en `payment_method_type` (2026-10-06, migración `20261006120000_rectification_series_credit_compensation`): serie propia de rectificativas (la crea la app) y pago de compensación de un abono (no es dinero cobrado).

- `tenants.invoicing_mode`/`invoicing_mode_pending`/`invoicing_mode_pending_from`, `holded_settings.issuing_invoice_series_id`/`issuing_credit_note_series_id`, `invoices.issued_by` (2026-10-06, migración `20261006140000_tenant_invoicing_mode`): dónde se emiten las facturas del tenant (app con Veri\*Factu u Holded) con cambio programado al 1 de enero.

- `platform_billing_settings.prices_include_vat`/`stripe_tax_rate_id`/`stripe_tax_rate_percent` (2026-10-06, migración `20261006160000_platform_prices_vat`): precios de la plataforma con IVA incluido o +IVA.

- `platform_invoices.invoice_id`, `invoices.platform_payment_id`, `customers.platform_tenant_id`, `tenant_subscription_payments.invoicing_claimed_at` (2026-10-06, migración `20261006180000_platform_invoices_own_tenant`): facturas de suscripción emitidas como facturas del negocio propio; el único `(series, number)` de `platform_invoices` pasa a parcial `WHERE series <> 'own'`.

- `tenant_subscription_payments.refunded_amount`/`refunded_at`/`disputed_at`/`dispute_reason`, `platform_sepa_remittance_items.payment_id` (2026-10-06, migración `20261006200000_saas_payment_reversals`): devoluciones de los cobros de suscripción y su abono.

- `customers.deposit_exempt` y `contracts.deposit_payment_method` (`online`|`cash`) (2026-10-04, migración `20261007100000_deposit_exempt_cash`): inquilinos sin fianza y fianza cobrada en efectivo en el local (justificante sin enlazar a la 1ª factura y sin vencimiento).

- `communications.secrets_encrypted` (2026-10-03, migración `20261003100000_communication_secrets`): valores secretos de un envío (el PIN de acceso) cifrados AES-GCM con AAD = tenant; en `variables` y en el cuerpo guardado quedan tapados (`••••`) y solo se ponen al enviar.
- `dunning_action_type` += `email_reminder_final` + plantilla `invoice_overdue_final_email` (2026-10-03, migración `20261003160000_dunning_reminders`): segundo recordatorio de impago (antes nunca se programaba por el índice único por tipo).
- `tenants.transfer_iban` (2026-10-04, migración `20261004100000_tenant_transfer_iban`): IBAN para transferencias que sale en el correo de la factura cuando se paga a mano.
- `tenants.offline_transfer_enabled` / `offline_cash_enabled` / `offline_sepa_enabled` y `contracts.offline_payment_method` (`bank_transfer`|`cash`|`sepa_debit`) / `offline_payment_chosen_at` (2026-10-28, migración `20261121100000_offline_payment_options`): formas de pago sin pasarela que el inquilino puede elegir (cada una la activa el tenant) y la que eligió para la primera factura de su reserva.
- `contracts.booking_reminder_sent_at` (2026-10-04, migración `20261004120000_contract_booking_reminder`): recordatorio único de una reserva online enviada sin firmar o sin pagar.

## 17. Novedades de octubre de 2026 (migraciones `20261007100000` → `20261031120000`)

> Las tablas **globales** (sin `tenant_id` o leídas solo por el super admin) llevan `REVOKE ALL … FROM storageos_app`; las de tenant, RLS `tenant_isolation`.

### Fianza (`20261007100000_deposit_exempt_cash`)

- `customers.deposit_exempt` (bool): sus contratos nuevos salen con fianza 0.
- `contracts.deposit_payment_method` (`online`|`cash`): en efectivo el justificante sale sin enlazar a la 1ª factura y la fianza queda en «Hoy».

### Motor de precios (`20261008100000` – `20261009100000`)

- `competitor_facilities`: `phone`, `website`, `address`, `contact_method` (phone/web/visit/email/whatsapp/other) + `contact_notes`, `distance_km`, `inventory_complete` + `inventory_completed_at`, `known_total_units`, `current_promotion`, `promo_free_months`/`promo_discount_pct`/`promo_discount_months`, `deposit_amount`, `setup_fee`, `mandatory_insurance_monthly`, características y `last_reviewed_at`.
- `competitor_units.external_ref`.
- **`competitor_unit_observations`** (RLS): cada comprobación de un trastero de la competencia (precio y estado). Alimenta el histórico, la tendencia del mercado y el ritmo de alquiler.
- **`unit_price_history`** (RLS): cambios de precio de mis trasteros (`source` manual/suggestion). Alimenta la espera mínima entre cambios y el efecto de los cambios.
- `tenants.daily_summary_last_date` (DATE): último día, en la hora del tenant, en que salió el resumen del día por correo.
- `tenants.pricing_target_occupancy` (88), `pricing_max_step_pct` (8), `pricing_min_days_between_changes` (30); `facilities.pricing_positioning_pct` y `facilities.features` (text[]); `unit_types.min_price_monthly`/`max_price_monthly`.
- `leads.lost_reason_code` (too_expensive, found_other, not_needed, no_availability, location, no_response, other).

### Panel de administración (`20261010100000` – `20261010160000`)

- **`cron_heartbeats`** (global): `name`, `process` (api/worker), `expression`, `last_run_at`, `next_run_at`. Atrasada = la prevista pasó hace más de 15 min.
- `tenant_aeat_credentials.expiry_notified_days`: último hito avisado de caducidad (30/15/7/0).
- **`ai_usage_events`** (global): tokens de entrada/salida por llamada al modelo (`feature`, `model`, `user_id`).
- **`tenant_storage_usage`** (global): bytes y ficheros por tenant (`by_bucket` jsonb), medido a diario.
- **`product_updates`** (global): título, cuerpo Markdown, `category` new/improvement/fix, `feature` de pago opcional, `link` interno, `published_at` (null = borrador), `first_published_at` (la fecha que se conserva al volver a publicar). `users.product_updates_seen_at`.
- `support_tickets.first_response_at` + **`support_canned_responses`** (global).

### Facturación, cobros y migración (`20261011100000` – `20261011180000`, `20261011280000`)

- `invoice_items.tax_category`: `S1` (con IVA), `E1`–`E6` (exenta, por artículo de la Ley del IVA), `N1`/`N2` (no sujeta). Las líneas al 0 % anteriores pasan a `N1`.
- `contracts.billing_starts_on`: primer día que factura la app (contratos activados tras importar).
- `tenant_aeat_credentials.cert_organization_nif` (NIF de la entidad del certificado) y `representative_name`.
- `payments.returned_at`: fecha en que se devolvió un cobro ya cobrado (devolución bancaria, contracargo, fallo tardío).
- `tenants.bank_auto_reconcile`; `bank_statement_transactions.auto_matched` + `matched_payment_id` (FK SET NULL) para deshacer.
- IRPF: valor `withholding` en el enum `payment_method_type` (pago no monetario), `contracts.irpf_retention_pct`, `invoices.withholding_pct`/`withholding_amount`.

### Viviendas (`20261011200000` – `20261011260000`)

- `unit_types.property_kind` (`storage`|`housing`): el alquiler de una vivienda se factura exento (E1).
- `tenants.housing_contract_clauses`: plantilla de contrato de vivienda.
- `contracts.deposit_registry_body`, `deposit_registered_at`, `deposit_registry_reference`, `deposit_registry_receipt_key` (bucket privado), `deposit_registry_recovered_at`.
- `tenants.anniversary_update_enabled`/`anniversary_update_pct`/`anniversary_update_scope` (housing|all); `contracts.last_anniversary_update_on`.

### Propietarios — plan Administrador (`20261012100000` – `20261012160000`)

- **`owners`** (RLS): razón social, NIF (único por tenant), dirección, email, teléfono, IBAN cifrado AES-GCM + últimos 4, honorarios (`fee_type` percentage|fixed + `fee_value`), notas, activo.
- `facilities.owner_id` y `contracts.owner_id` (FK SET NULL): el contrato copia el propietario del local al crearse.
- `invoices.owner_id` e `invoice_series.owner_id` (FK RESTRICT): el propietario es el emisor. La cadena Veri\*Factu es por emisor: índice único `invoices_tenant_chain_seq` sobre `(tenant_id, COALESCE(owner_id, 0…), chain_seq)`.
- `tenant_aeat_credentials.owner_id`: certificado propio del propietario (si no tiene, se usa el del tenant como representante).
- **`owner_statements`** (RLS): foto de cada liquidación guardada o enviada (cobrado, devuelto, honorarios + IVA, gastos, retención, neto, pendiente, `detail` jsonb, `sent_at`/`sent_to`); única por propietario y periodo.
- `owner_statements.fee_invoice_id` (FK a `invoices` SET NULL, índice único parcial) y `customers.owner_id` (FK a `owners` SET NULL, índice único parcial: uno por propietario) (2026-12-01, migración `20270410100000_owner_statement_fee_invoice`): la factura de honorarios del negocio al propietario y el cliente que lo representa. Ese cliente no cuenta como inquilino: fuera de la lista de Inquilinos, del buscador, de las cifras de inquilinos (Analítica y panel admin), de las audiencias de campañas y de los correos automáticos al inquilino.

### Web de TrasterOS (`20261013100000` – `20261014100000`)

- **`platform_founder_offer`** (global, un registro): `enabled` (false), `title`, `text`, `setup_strike`, `setup_text`.
- **`platform_website`** (global, un registro): `logo_key` (bucket público, `platform/logo/…`), formulario de contacto (`contact_enabled`, `contact_email`, `contact_title`, `contact_subtitle`, `contact_show_phone`/`contact_require_phone`/`contact_show_company`/`contact_show_units`/`contact_show_profile`) y `footer` jsonb (null = `DEFAULT_PLATFORM_FOOTER` de shared).
- **`platform_contact_messages`** (global): mensajes del formulario (`email_sent`, `handled_at`, `ip_address`).
- `platform_website.seo` (jsonb; null = valores por defecto) y `platform_website.og_image_key` (imagen para redes, `platform/og/…`) — migración `20261015100000_platform_seo`.
- `platform_website.content_updated_at` (SEO rev. 2): último cambio **visible** de la web de TrasterOS (textos, pie, logo, oferta, SEO); es el `lastmod` de la portada y `/precios`. Guardar un ajuste que no se ve no la mueve — migración `20270422100000_platform_website_content_updated_at`.

### Web del tenant (`20261016100000`)

- `tenants.web_seo` (jsonb): título y descripción para Google de la portada, `/precios` y `/contacto` (`homeTitle`/`pricesTitle`/`contactTitle` ≤70, `*Description` ≤200; vacío = el generado). Las plantillas «Trstrom» y «Cabe», la reserva en `/reservar/<centro>` y las direcciones `/precios` y `/contacto` no tienen migración (valores de `tenants.web_template` y rutas del dominio propio).
- `tenants.web_favicon_key` (texto, null = el de TrasterOS): favicon de la web pública del tenant en el bucket público.
- `tenants.web_og_image_key` (texto, null = la generada con su nombre, color y logo): imagen para redes (Open Graph) de la web pública del tenant en el bucket público (SEO web F9).
- `tenants.web_hero_image_key` / `tenants.web_hero_background_key` (texto, null = la portada de siempre): fotos de la portada de la web pública (Web Premium) en el bucket público (`<tenant>/web-hero/…`): la entrada del local y el interior para el fondo difuminado.

### WhatsApp Business (`20261017100000` – `20261022100000`)

Extra `whatsapp_business` (solo de venta aparte). Tablas de tenant con RLS; la global, con REVOKE.

- **`tenant_whatsapp_settings`** (una por tenant): `phone_number_id` (único global: así se reparte el webhook), `waba_id`, `display_phone`, `verified_name`, `access_token_encrypted` (AES-GCM), `enabled`, `web_button_enabled`; asistente: `assistant_enabled`, `assistant_instructions`, `ai_mode` (`platform`|`own`, lo decide el super admin), `ai_monthly_limit`, clave propia (`own_ai_provider`/`own_ai_model`/`own_ai_base_url`/`own_ai_api_key_encrypted`), `ai_limit_notified_month`; reservas y plantillas: `assistant_bookings_enabled`, `reminder_template_name`/`reminder_template_language`; `privacy_url` (política que enlaza el aviso de IA).
- **`whatsapp_conversations`** (una por tenant y número, `wa_id`): `contact_name`, `customer_id`/`lead_id`, `last_inbound_at` (ventana de 24 h), `last_message_at`/`last_message_preview`, `unread_count`, `assistant_enabled` (se pausa al responder el equipo o al pasar a una persona), `contract_id` (reserva preparada por el asistente) + `booking_reminder_sent_at`, `language` (idioma del contacto).
- **`whatsapp_messages`**: `direction` in/out, `sender` contact/staff/assistant, `body`, `wa_message_id` (único: deduplica y casa los avisos de estado), `status`, `error`, `sent_by_user_id`, `ai_key_source` (platform/own: el límite mensual se cuenta con estas filas, por eso al anonimizar se vacían y no se borran); archivos: `media_type` (image/audio/video/document/sticker), `media_key` (bucket privado `uploads`, `<tenant>/whatsapp/<conversación>/…`), `media_mime`, `media_filename`, `media_size`.
- **`platform_ai_settings`** (global, un registro, REVOKE): asistente IA del panel — clave de Anthropic cifrada (AAD `platform-ai-settings`; null = `ANTHROPIC_API_KEY`), modelo (null = `AI_MODEL`), `monthly_query_limit` (300) `daily_user_limit` (50) y `portal_daily_limit` (20, preguntas al día por inquilino en el área de clientes). Relacionado: `ai_usage_events.counts_as_query` (la reserva de cada pregunta, creada antes de llamar al modelo; las llamadas guardan solo los tokens) y `ai_usage_events.customer_id` (inquilino del chatbot), `subscription_addons.grants_ai_queries`, `tenants.ai_monthly_limit` (límite propio) y `tenants.ai_limit_notified` (último aviso, `AAAA-MM:80|100`). `tenants.ai_mode` (`platform`|`own`), `ai_own_api_key_encrypted` (AES-GCM, AAD = tenant) y `ai_own_model`; `ai_usage_events.own_key` (consulta con la clave del tenant: no cuenta para el límite ni para el coste).
- **`platform_whatsapp_ai_settings`** (global, un registro, REVOKE): IA de WhatsApp de la plataforma — proveedor (anthropic/openai/minimax/openai_compatible), modelo, URL, clave cifrada (AAD `platform-whatsapp-ai`), `monthly_reply_limit` (300), `enabled`.
- **RGPD**: anonimizar a un inquilino o un tenant vacía sus mensajes, quita el número y borra sus archivos; la limpieza diaria borra las conversaciones sin movimiento en `RETENTION_WHATSAPP_DAYS` (365) y sus archivos.
- **App de Meta propia** (`20261023100000_whatsapp_own_app`): `tenant_whatsapp_settings.app_secret_encrypted`, `webhook_verify_token_encrypted` y `webhook_verify_token_hash` (único) para números conectados con la app de Meta del propio tenant.

### Cobro con tarjeta (`20261024100000` – `20261024140000`)

- **Catálogo y precios (migración `20261208100000_admin_catalog_features`)**: `subscription_plans.is_public` (false = plan oculto, no sale en la web ni en el autoservicio; lo asigna el super admin); `subscription_addons.price_tiers` (jsonb `[{minQuantity, unitPrice}]`, precio por tramos de cantidad; se congela al asignar); `platform_coupons` gana `stripe_coupon_id` (espejo en Stripe), `plan_ids` (solo esos planes), `duration_months` (primeras N cuotas), `once_per_tenant` y `valid_from`; tablas globales con REVOKE `catalog_price_history` (cambios de precio de planes y extras, con quién), `platform_coupon_redemptions` (cada uso: tenant, `manual`|`stripe`, pago y descuento) y `platform_quote_offers` (propuestas del simulador: plan, ciclo, extras, cupón, total y estado `sent`|`accepted`|`rejected`); `tenants.application_fee_pct` (comisión propia por cobros con tarjeta; null = la general).
- **`platform_payment_settings`** (global, un registro, REVOKE): `application_fee_pct` (comisión de la plataforma sobre los cobros con tarjeta por Stripe Connect, 2 % por defecto).
- **`tenant_stripe_accounts`** (RLS, una por tenant): `stripe_account_id` (único), `charges_enabled`, `payouts_enabled`, `details_submitted`, `requirements_due`, `disabled_reason`.
- `tenants.card_provider` (`redsys`|`stripe`, null = Redsys si está activo).
- `payment_methods.stripe_account_id` y `network_txn_id` (pago por referencia de Redsys); `payments.stripe_account_id` + `application_fee_amount`.
- `redsys_settings.card_on_file_enabled`, `redsys_orders.save_card`.

### Cupones (`20261025100000` – `20261026100000`)

- **`coupons`** (RLS): código, tipo (porcentaje / importe fijo / meses gratis con mínimo de meses), condiciones (tipos, locales, meses mínimos, importe mínimo, solo clientes nuevos, `once_per_customer`), fechas y usos.
- **`coupon_redemptions`** (RLS): un uso por contrato.
- `contracts.first_payment_months` (1, 3, 6 o 12; meses que cubre la primera factura).

### Landings de promoción (`20261026120000` – `20261026140000`)

- **`promo_landings`** (RLS): `/promo/<nombre>` con textos, foto, ventajas, condiciones, cupón opcional, locales y tamaños, secciones, fechas, SEO e `indexable` (false por defecto).
- **`promo_landing_visits`** (RLS, sin datos personales): id aleatorio del navegador + UTM.
- `marketing_channels.promo_landing_id` (FK SET NULL): enlaces y QR de cada origen.

### Rendimiento de los anuncios (`20261108140000`)

- **`ad_metrics_daily`** (RLS): impresiones, clics, gasto y conversiones por canal de anuncios y día.

### Instagram y Facebook (`20261108180000`)

- **`tenant_social_accounts`**, **`social_daily_metrics`** y **`social_posts`** (RLS): página y cuenta de Instagram del tenant, métricas por red y día y publicaciones recientes.

### Resumen de marketing (`20261108160000`)

- **`tenants.marketing_report_enabled`** / **`marketing_report_last_month`**: correo mensual «Tu marketing en <mes>».

### Google Analytics 4 (`20261108120000`)

- **`tenant_ga4`**, **`ga4_source_rows`**, **`ga4_page_rows`** (RLS): conexión y datos diarios de la propiedad de GA4 del tenant.

### Analítica propia de la web (`20261108100000`)

- **`web_events`** (RLS, sin datos personales): páginas vistas y clics de contacto con su origen y dispositivo.

### Web del tenant (`20261027100000` – `20261028100000`)

- `tenants.web_favicon_key` (favicon de la web pública) y `tenants.web_legal` (aviso legal, privacidad y cookies).
- `tenants.web_content_updated_at` (SEO web M11): último cambio de lo que enseña la web del negocio (ajustes, marca, textos, FAQ, zonas); con las fechas de sus locales, trasteros y tamaños da el `lastmod` de su sitemap.

### Panel super admin (`20261029100000` – `20261029140000`)

- `impersonation_logs.read_only` (`20261029100000_impersonation_read_only`): la sesión de soporte solo puede leer; el token lleva rol `readonly`.
- `platform_alert_settings` (`20261029120000_platform_chat_alerts`): `telegram_bot_token_encrypted`, `telegram_chat_id`, `slack_webhook_url_encrypted` (cifrados AES-GCM), `chat_daily_enabled`, `chat_weekly_enabled`.
- **`admin_approval_requests`** (`20261029140000`, global, REVOKE): `tenant_id`, `requested_by_id`/`decided_by_id` (FK a `super_admins`, SET NULL), `action` (suspend, change_plan, extend_trial, manual_payment, set_features, update_tenant, assign_addon, remove_addon), `payload` jsonb (los mismos datos que el endpoint de cada acción), `reason`, `status` (pending/approved/rejected/failed), `decision_note`, `error`, `decided_at`.

### Pagos del SaaS y análisis completo (`20261030100000` – `20261031120000`)

- `platform_sepa_remittance_items` (`20261030100000_platform_sepa_retry_bounced`): el único `(tenant, periodo)` pasa a índice parcial sobre `pending`/`collected` (un adeudo devuelto se puede reintentar).
- `tenants.auto_end_contracts` (`20261031100000`, por defecto `true`): el contrato en baja se finaliza solo el día siguiente a su fecha de fin.
- `invoices.charge_held_at` y `communications.held_at` (`20261031120000_suspension_holds`, índices parciales): cobro automático y envío retenidos mientras el tenant estaba suspendido; el cron `suspension-holds.release` los libera al reactivarse (envíos de más de 30 días → `skipped`).

### Paneles admin y del tenant, portal (`20261101100000` – `20261104100000`)

- `tenants.web_header_branded` (bool): cabecera de la web pública con el color de marca.
- `tenant_feature_overrides.expires_at` / `trial_addon_id` (FK a `subscription_addons`, SET NULL) / `expiry_notified_at`: cortesías y pruebas de extras con fecha; origen nuevo `trial`.
- **`feature_interest_events`** (RLS): `user_id`, `feature`, `path` — el tenant pulsó una función que no tiene.
- `platform_alert_settings.chat_commercial_enabled` / `chat_commercial_last_at` (avisos comerciales por Telegram/Slack) y `send_activation` (correos de activación días 3/7/12).
- **`payment_plans`** (RLS): `customer_id`, `status` (active/completed/broken/cancelled), `invoice_ids` UUID[] (GIN), `total_amount`, `paid_at_start`, `installments` jsonb, `grace_days`; con un plan activo y al día el escalado, los reintentos y la remesa no tocan esas facturas.
- **`customer_interest_events`** (RLS): `customer_id`, `kind` (seguro, trastero adicional o más grande, pase nocturno), `unit_type_id` — miró en el portal y no contrató.
- **`customer_offers`** (RLS): `kind`, `title`, `message`, `price_gross`, `status` (open/interested/declined/accepted/expired), `seen_at`, `responded_at`, `accepted_at`, `expires_at` — propuestas de Oportunidades que ve el inquilino en el portal.
- `customers.portal_last_seen_at`: última visita al portal (como mucho una anotación por hora).
- `dunning_actions.superseded_at`: acción sustituida; el índice único de acciones activas la excluye.

### Páginas de zona y SEO local (`20261105100000` – `20261107120000`)

Extra `local_seo` (solo de venta aparte). Tablas de tenant con RLS.

- **`web_area_pages`**: `slug` (único por tenant), `name`, `facility_ids` UUID[], `nearest_note`, `intro`, `nearby_areas` TEXT[], `faqs` jsonb, `seo_title`, `seo_description`, `h1` (H1 propio, null = el generado), `is_published`. Los textos admiten variables de dato real (`{precio_desde}`, `{horario}`, `{ciudad}`, `{local}`) que la web sustituye al servir la página. Las páginas de ciudad se generan solas; esta tabla guarda el texto propio y las zonas cercanas.
- `20261106100000_local_seo_courtesy`: override `local_seo` (`manual`) para los tenants con páginas de zona publicadas.
- **`tenant_search_console`** (una por tenant): `site_url` (`sc-domain:…` o `https://…/`), `status` (pending/connected/error), `last_error`, `connected_at`, `last_synced_at`, `monthly_report` (por defecto sí), `last_report_month` (`AAAA-MM`, no se repite el informe).
- **`search_console_rows`**: `date`, `query`, `page`, `clicks`, `impressions`, `position` (media del día) — búsquedas descargadas de Google; se guardan unos 16 meses.

### Revisión del CRM (2026-10-24, migración `20261112100000_crm_review`)

- `referrals.reward_type` / `reward_value` / `reward_applied_at` / `reward_invoice_id` (FK invoices SET NULL): la recompensa del que recomienda se descuenta una vez del alquiler de su siguiente factura recurrente (reserva atómica; si la factura falla, se libera).
- `reviews.published_on_web`: solo las valoraciones publicadas por el equipo salen como testimonios en la web pública.

### Funcionalidades del CRM (2026-10-25, migración `20261112120000_crm_features`)

- `lead_followups` (RLS): recordatorios con fecha de un contacto (`pending`/`done`). `lead_activities` (RLS): llamadas, visitas y notas.
- `leads.unattended_notified_at`; `tenants.lead_response_hours` (4) y `lead_auto_assign` (`off`|`round_robin`|`facility`).
- `leads.booked_at` (reserva online hecha desde el contacto; se gana al firmar) y `leads.returned_at` (volvió a escribir y nadie le ha atendido); `tenants.lead_retention_months` (12: los perdidos sin actividad se anonimizan después); `customer_offers.metadata` (lo propuesto: `contractIds`, `contractId`, `channel`); los seguimientos de contactos e inquilinos admiten `status = 'cancelled'` (2026-11-15, migración `20270124100000_leads_review`).
- `leads.reply_token` (dirección propia para que las respuestas por correo vuelvan a la ficha), `nurture_step` y `nurture_last_at` (secuencia automática de correos; 3 = terminada o cortada); `tenants.lead_nurture_enabled`, `lead_use_business_hours` y `lead_quote_reminder_days` (3); `lead_followups` y `customer_followups` ganan `assigned_to_user_id` y `outcome` (2026-11-15, migración `20270125100000_leads_features`).
- `lead_quotes` (RLS): cada presupuesto enviado a un contacto (canal `email`|`whatsapp`, local, tamaño, meses, cupón, total, cuota con IVA, enlace, quién, `reminder_sent_at`, `booked_at`).
- `lead_visits` (RLS): visitas al local (`scheduled`|`done`|`no_show`|`cancelled`, fecha y hora, local, responsable, `reminder_sent_at`).
- `opportunity_dismissals` (RLS, único por inquilino y tipo): oportunidades pospuestas (`until`) o descartadas para siempre (`until` null), con motivo y quién.
- `campaign_links` (RLS, único por campaña y posición) y `campaign_clicks` (RLS, único por enlace y destinatario `c:<id>`/`l:<id>`).
- `campaign_templates` (RLS): asunto y mensaje reutilizables.
- `reviews.google_requested_at`.
- `winback_sends.step` (1|2, único por tenant, cliente y paso) y `tenants.winback_second_*` (activado, días, asunto, mensaje, cupón).

### Funcionalidades de Inventario (2026-10-25, migración `20261113100000_inventory_features`)

- `products.min_stock` (null = sin aviso de reponer).
- `product_stock_movements` (RLS): cada entrada o salida de stock (`adjust`, `set`, `sale`, `sale_cancelled`) con local, cantidad, stock resultante (en ajustes), venta y usuario.
- `facility_documents` (RLS): documentos internos del local (`licence`, `insurance`, `lease`, `inspection`, `other`) en el bucket privado `uploads` (`<tenant>/facilities/<local>/documents/`), con `expires_on` y `expiry_notified_at` (un aviso por fecha).
- `units.maintenance_until`: vuelta prevista al servicio de un trastero en mantenimiento (se borra al salir de mantenimiento).
- `facility_documents.expired_notified_at` (2026-11-06): segundo aviso, cuando el documento ya ha caducado.
- `facilities.opening_exceptions` JSONB (2026-11-06): festivos y días con otro horario, `[{date, label?, hours|null}]`. `opening_hours` admite `open2`/`close2`. `directions`, `maps_url`, `image_alts` JSONB (`{key: texto}`) y `deleted_snapshot` JSONB (dirección y lo que se apagó al borrar, para restaurar).
- `facility_slug_redirects` (RLS, 2026-11-06): direcciones antiguas de un local. Única por `(tenant_id, old_slug)`; se borra la fila si otro local o una landing con dirección corta toma esa dirección.

### Funcionalidades de la Operativa (2026-10-25, migración `20261114100000_operations_features`)

- `notifications.user_id` (FK CASCADE): aviso para una sola persona (p. ej. a quien se le asigna una tarea); null = para el equipo que ve su local.
- `tenants.task_auto_rules` (jsonb): tareas automáticas (bienvenida, revisión tras la salida, llamada para renovar); null = apagadas.
- `reservations.deposit_invoice_id` (FK SET NULL a `invoices`): factura de la señal.
- `contracts.pending_credit_amount` / `pending_credit_reason`: descuento pendiente (la señal cobrada) que se resta una vez del alquiler de la siguiente factura.
- Tabla `customer_authorized_persons` (RLS): personas autorizadas por el inquilino (nombre, documento, teléfono, relación, puede entrar / recoger / gestionar, notas). Se borran al anonimizar al inquilino o al tenant.
- `contracts.end_date_before_ending` (migración `20261122100000_portal_review`): fecha de fin que tenía el contrato antes de pedir la baja; se devuelve al cancelarla.
- Migración `20261123100000_portal_improvements`: `unit_change_requests.target_unit_id` (FK SET NULL a `units`, el trastero libre que elige el inquilino) y `desired_date`; `customers.whatsapp_opt_out_at` (no quiere avisos por WhatsApp: el outbox los deja `skipped`); `redsys_orders.extra_invoice_ids UUID[]` (otras facturas del mismo inquilino pagadas en la misma orden, «Pagar todo»).

### Vencimientos y avisos (2026-10-29, migración `20261124100000_business_reminders`)

- `business_reminders` (RLS): título, `category`, `due_date` (DATE), `recurrence` + `interval_months`, `notify_days_before` INT[] (por defecto 30/7/1/0), `notify_email`/`notify_in_app`/`notify_push`, `recipient_mode` (`managers`|`users`) + `recipient_user_ids` UUID[], `extra_emails` TEXT[], `overdue_reminders` + `overdue_max_days` (7), `amount`, `vendor`, `link`, `notes`, `facility_id` (SET NULL; null = toda la empresa), `status` (`active`|`paused`|`done`), `snoozed_until` (DATE), `template_key` (`fiscal_303:4-20`, `business_domain`…) y `created_by_user_id` (SET NULL).
- `business_reminder_completions` (RLS): cada vez que se marca hecho — fecha que vencía, quién y cuándo, nota, importe, `expense_id` (SET NULL) y justificante (`receipt_key` en `uploads`, nombre y tipo).
- `business_reminder_notices` (RLS): avisos enviados, único por (`reminder_id`, `due_date`, `kind`); `kind` = `d<días>`, `overdue:<fecha>` o `snooze:<fecha>`.
- `tenants.reminders_weekly_digest` (false), `reminders_digest_last_date`, `reminders_ics_token_hash` (único, sha256 del token del calendario) y `reminders_ics_token_encrypted` (AES-GCM, AAD = tenant, para volver a enseñar el enlace).
- Planes: la migración añade `business_reminders` a `subscription_plans.tenant_features` de `starter`, `pro` y `administrador`.
- `business_reminders.anchor_day` (SMALLINT, 2026-11-14, migración `20270122100000_daily_ops_review`): día del mes de un vencimiento que se repite; la siguiente fecha vuelve a ese día (31 → 28 de febrero → 31 de marzo).
- `business_reminders.attachments`, `tasks.photos` (jsonb de ficheros) y en `maintenance_plans` `lead_days`, `estimated_cost`, `supplier_id` (FK a `expense_suppliers`, SET NULL) (2026-11-14, migración `20270123100000_daily_ops_features`).

### Negocio del panel admin (2026-10-29)

- `platform_business_goals` (global, REVOKE, un registro): `mrr_target`, `signups_target_monthly`, `trial_conversion_target_pct`, `target_date`, `updated_at`.
- `tenant_health_snapshots` (global, REVOKE): `tenant_id` (FK CASCADE), `month` (DATE, primer día), `score`, `level`; único `(tenant_id, month)`. Se reescribe la del mes en curso al calcular la salud de todos los tenants.
- `platform_alert_settings` += `business_alerts_enabled`, `alert_mrr_drop_pct`, `alert_churn_pct`, `alert_ai_cost_usd_week`, `alert_big_tenant_mrr`.

### Condiciones generales aceptadas (2026-10-29)

- `legal_doc_versions` (RLS): `tenant_id`, `doc` (`condiciones-contratacion`), `version` (1, 2…), `title`, `content` (Markdown tal cual se aceptó), `content_hash` (SHA-256); únicos `(tenant_id, doc, version)` y `(tenant_id, doc, content_hash)`. Inmutable.
- `legal_doc_acceptances` (RLS): `version_id` (FK RESTRICT), `customer_id` (CASCADE), `contract_id` (SET NULL), `channel` (`remote` | `in_person`), `ip_address`, `user_agent`, `accepted_at`.

### Mejoras del apartado Tenants del panel admin (2026-10-29)

- `super_admin_saved_views` (global, REVOKE): vistas guardadas de las listas del panel admin por super admin (`page`, `name`, `filters` jsonb; único por super admin + página + nombre).
- `tenant_followups.assigned_to_id` (FK SET NULL a `super_admins`): quién se encarga del seguimiento.
- `tenants.risk_snoozed_until` / `risk_snooze_reason`: «ignorar» el tenant en la lista En riesgo hasta esa fecha.

### Chat con IA de la web pública (2026-10-29)

- `web_chat_conversations` (RLS): una por tenant y visitante (`visitor_id`, id aleatorio del navegador; sin datos personales), idioma, página, `lead_id` (FK SET NULL si dejó sus datos), nº de mensajes y último mensaje. Se borran 90 días después del último mensaje y al anonimizar el tenant.
- `web_chat_conversations` (2026-10-29, mejoras): `mode` ai | human (human = la atiende el equipo y la IA no responde), `handoff_requested_at`, `handoff_summary` (resumen con IA para el equipo), `staff_unread`, `staff_replied_at`, `contract_id` (FK SET NULL: reserva hecha en el chat o en la web después de chatear, por el `visitorId` de la reserva) y `booked_in_chat`.
- `web_chat_messages`: `role` visitor | assistant | staff, `content`, `fallback` (respuesta de respaldo sin IA: límite, sin clave o error; no cuenta como respuesta del asistente), `unanswered` (pregunta que el asistente no supo responder), `rating` (1 / -1, valoración del visitante) y `sender_user_id` (FK SET NULL, quien respondió del equipo).
- `tenants.web_chat_bookings_enabled` (true), `web_chat_handoff_enabled` (true), `web_chat_shared_instructions` (false: usar las indicaciones del asistente de WhatsApp).
- `tenant_whatsapp_settings.assistant_hours_mode` (always | outside | inside), `team_hours` (jsonb, mismo formato que el horario de un local), `alert_intents` (text[], por defecto reclamacion y baja), `followup_enabled`, `followup_template_name`, `followup_template_language`. `whatsapp_conversations.intent` (precio, disponibilidad, reserva, horario, pago, reclamacion, baja, otro), `handoff_summary` y `followup_sent_at` (seguimiento enviado, una vez).
- `tenants.web_chat_enabled` (por defecto sí), `web_chat_instructions`, `web_chat_monthly_limit` (null = el general), `web_chat_limit_notified`, `web_chat_key_notified` (aviso mensual de que falta la clave propia).
- `platform_ai_settings.web_monthly_limit` (300), `web_visitor_daily_limit` (15), `web_model` (null = `claude-haiku-5-5`).
- `ai_usage_events.feature = 'web_chat'`: respuestas del chat de la web; cuentan para su propio límite, no para el del panel.

### Blog: herramientas de SEO (2026-11-02, migración `20261209100000_blog_seo_tools`)

- `blog_posts.cover_image_alt` (texto alternativo de la portada; null = el título) y `related_post_ids` (UUID[], hasta 3, en orden; las que ya no existan o no estén publicadas no salen).

### Comunicación del panel admin (2026-11-02)

- `support_tickets.opened_by_admin`: el ticket lo abrió el super admin al escribir al tenant (no cuenta en los tiempos de respuesta).
- `platform_banner.ends_at` (deja de verse) y `dismissible` (cada usuario lo puede cerrar; nunca el crítico).
- `users.platform_news_opt_out_at`: baja de los anuncios comerciales de TrasterOS.
- `platform_announcements` (global): anuncios con su segmento, estado (draft/scheduled/sending/sent/cancelled), fecha programada y recuentos. `platform_email_logs.announcement_id` y `body_html`.
- `platform_announcement_recipients` (global, REVOKE; 2026-12-05): un destinatario por anuncio, tenant y email (`tenant_name` y `full_name` para rellenar las variables al reanudar), `status` `pending|sent|failed|skipped`, `reason` (`opted_out`, `blocked` o el error), `round` (cada reenvío suma uno; el trabajo de la cola lleva el id fijo `ann-<id>-<round>`), `claimed_at` (reserva del trabajo que lo envía), `delivery` (aviso del proveedor), `provider_message_id`, `email_log_id`. `platform_announcements` gana `recipients_resolved_at`, `sending_started_at`, `scheduled_by_id` y `last_error`. Desde el 2026-12-07, `origin` (`campaign` = pantalla Anuncios, `direct` = mensaje uno a uno desde Tenants o Pruebas; índice `(origin, sent_at)`; la migración marca `direct` los enviados con `tenantIds` en el segmento).
- `platform_banners` (global, sustituye a `platform_banner`): mensaje, nivel, fechas de inicio y fin, enlace, planes, estados, prioridad.
- `platform_email_templates` (global): texto propio de los correos automáticos (sin fila = el de serie).
- `platform_email_template_versions` (global, REVOKE): versiones anteriores de cada correo (`code`, `subject`, `body`, `reason`, `super_admin_id`, `replaced_at`).
- `platform_nps_surveys` y `platform_nps_responses` (globales): encuestas a los propietarios y sus respuestas (una por usuario; `queued_at` = cuándo se encoló su correo, null = pendiente: el envío se puede reanudar). Mejoras (`20270515110000`): `platform_nps_surveys.reminder_days`/`continuous`; `platform_nps_responses.round` (única por encuesta, usuario y ronda), `reminded_at` y `followup_id` (FK a `tenant_followups`, SET NULL).
- `product_updates.image_key` y `highlighted`; `tenant_platform_messages.attachments` (jsonb).

### Plataforma del panel admin: mejoras (2026-11-03)

- `platform_contact_messages` += `note`, `assigned_to_id` (FK super_admins SET NULL), `replied_at`, `reply_subject`, `reply_body`.
- `platform_website.home` (jsonb): textos propios de la portada.
- `platform_legal_versions` (global, REVOKE): cada versión guardada de un texto legal, con autor y si se pidió aceptarla.
- `platform_legal_acceptances` (global, REVOKE): tenant, usuario, versión, IP y fecha; único por tenant y versión.
- `platform_ai_settings` += `monthly_cost_alert_usd`, `plan_limits` (jsonb slug → consultas).
- `platform_alert_settings` += `daily_hour`, `chat_contact_enabled`.
- `platform_alert_logs` (global, REVOKE): avisos al administrador enviados (canal, tipo, resultado, resumen).

### Seguridad y sistema del panel admin (`20261213100000_admin_security_review`)

- `security_event_type` += `admin_login_failed`, `admin_two_factor_failed`.
- `super_admins` += `password_reset_token_hash`, `password_reset_expires_at`, `tokens_valid_after` (los access tokens anteriores dejan de valer).
- `super_admin_sessions.rotated_from_id`: sesión de la que sale al rotar.
- **`security_alert_states`** (global, REVOKE): `kind`, `identifier`, `last_sent_at`. Última alerta de fuerza bruta por email o IP.
- **`platform_security_settings`** (global, REVOKE, un registro): `require_admin_two_factor`, `admin_two_factor_grace_days`, `admin_two_factor_required_since`.

### Mejoras de seguridad y sistema (`20261214100000_admin_security_features`)

- `security_event_type` += `login_blocked`.
- `audit_logs.impersonation_id`: sesión de impersonación en la que se hizo la acción.
- **`security_blocks`** (global, REVOKE): `kind` (ip/email), `value`, `reason`, `expires_at`, `created_by_id` (FK SET NULL). Único por `kind` y `value`.
- `platform_security_settings.alert_cooldown_minutes` (60).

### Mejoras de «Hoy» (`20261215100000_admin_today_features`)

- **`admin_today_snoozes`** (global, REVOKE): `kind`, `ref`, `label`, `until`, `created_by_id` (FK SET NULL). Único por `kind` y `ref`.
- `platform_alert_settings.instant_alerts_enabled` (por defecto sí).

### `today_snoozes` (2026-11-05)

Avisos de «Hoy» apartados por el equipo: `kind`, `ref_id`, `label`, `until`, `created_by_user_id`; único por tenant, tipo y referencia; con RLS. `users.daily_summary_prefs` guarda hora, locales y push del resumen del día y `users.daily_summary_last_date` reserva el envío; `tenants.daily_summary_last_date` queda sin uso.

### Alta del tenant (2026-11-05)

`users.terms_accepted_at/terms_accepted_hash/terms_accepted_ip/terms_accepted_user_agent`: constancia de los términos y la privacidad aceptados al registrarse (huella SHA-256 de los dos textos vigentes). `tenants.onboarding_state` (jsonb): `{ skipped: string[] }`, los pasos de la Puesta en marcha que el tenant ha dado por resueltos. `tenant_lifecycle_emails` gana los tipos `verify_reminder_1` y `verify_reminder_2`.

`customers.is_test`: inquilino de prueba de la puesta en marcha; no factura, no cuenta en el checklist y se borra con un clic. `tenants.onboarding_state` añade `path`, `wizard` y `testRunAt`.

`tenants.onboarding_state.dismissedTips`: sugerencias descartadas de «Siguiente paso».

### Resumen del panel (2026-11-05)

`users.dashboard_layout` (jsonb, `{}` por defecto): qué tarjetas ve cada usuario en el Resumen y en qué orden.

### Accesos del panel del tenant (`20261220100000_access_features`)

`access_credentials.customer_id` admite nulo: un acceso temporal de proveedor o equipo no tiene inquilino y lleva `holder_name`, `holder_kind` y `valid_from`, con fecha de fin obligatoria. `access_devices.last_heartbeat_at/offline_notified_at`: latido del equipo y aviso de sin conexión. `access_credential_sync.last_error`: qué falló al pasar una credencial a un terminal. `tenants.access_cut_mode` (todo, solo adicionales o nada; `all` por defecto), `access_cut_days` (14) y `access_alerts` (jsonb, avisos de seguridad con su interruptor).

### Contratos (`20261221100000_contract_term_months`)

`contracts.term_months`: meses de cada prórroga automática. Se fija en la primera prórroga (o al renovar a mano) para no recalcularlo desde la fecha de inicio. `deposit_status = held` solo indica que el contrato lleva fianza: lo cobrado se deduce del justificante (`common/deposit-collected.ts`).

`20261222100000_contract_features`: `contracts.scheduled_price/_date/_reason` (cambio de cuota programado), `scheduled_unit_id/_date/_price/_prorate` (traslado programado, con el destino en `reserved`), `deposit_applied_amount`, `deposit_return_method`, `deposit_returned_on`, `deposit_return_reference`. `waitlist_entries.held_unit_id` y `hold_token_hash` (trastero guardado 48 h y huella del enlace del aviso) y `converted_contract_id`.

### Inquilinos (`20261223100000_customer_features`)

`customers.merged_into_customer_id` (fusionado en otro: borrado y sin restaurar) y `billing_email` (facturas, cobros y recordatorios). Con RLS: `customer_contacts` (personas de una empresa), `customer_document_requests` (`pending`, `fulfilled`, `cancelled`; se cierra al subir un documento de ese tipo) y `customer_saved_views` (vistas de la lista, únicas por nombre).

### Reservas y lista de espera (`20261224100000_reservations_features`)

`tenants.waitlist_hold_hours` (48), `waitlist_stale_days` (90, 0 = no se pregunta), `reservation_signal_policy` (`refund`|`keep`). `reservations.reminder_sent_at`. `waitlist_entries.queue_date` (orden de la cola), `hold_expires_at`, `no_reply_alerted_at`, `preassigned_unit_id` (FK SET NULL a `units`), `interest_asked_at`, `interest_confirmed_at`, `interest_token_hash` (huella del enlace «¿Sigues buscando?»). `assigned_to_user_id` (FK SET NULL a `users`) en `reservations`, `waitlist_entries`, `unit_change_requests` y `unit_requests`.

### Facturas (`20261231100000_invoices_review`)

`tenants.invoice_due_days` (15): días para pagar una factura desde que se emite. `invoices.consumed_benefits` (jsonb): lo que la factura gastó del contrato (`freeMonth`, `creditCents`, `creditReason`), para devolverlo si se cancela el borrador o se anula la factura. Con RLS: `invoice_refunds`, una fila por devolución (`via`: `gateway`, `bank`, `manual` o `external`, con el pago, el motivo, el id de la pasarela y quién la hizo); FK a `invoices` en cascada y a `payments` y `users` SET NULL.

### Facturas, mejoras (`20270101100000_invoices_features`)

`customers.invoice_due_days` (null = el plazo del negocio, `tenants.invoice_due_days`): días para pagar sus facturas desde que se emiten. `contracts.credit_balance` (DECIMAL, 0): saldo a favor del inquilino, de una devolución hecha «como saldo a favor» (`invoice_refunds.via = 'credit'`); la siguiente factura del contrato lo descuenta al emitirse con un pago `credit_note` y el saldo baja. Con RLS: `invoice_saved_views` (vistas de la lista de facturas del equipo: `name` único por tenant, `filters` jsonb, `created_by_user_id` FK SET NULL). Índice `audit_logs_tenant_entity_idx (tenant_id, entity_type, entity_id)` para el historial de una ficha.

### Contrato v2 (`20270106100000_contract_v2`)

`tenants.move_out_end_of_month` (bool, `true`): la baja surte efecto el último día del mes en que se cumple el preaviso (false = el día que elija el inquilino). `tenants.deposit_return_days` (int, 15): días para devolver la fianza desde la entrega del trastero. `tenants.returned_payment_fee` (DECIMAL(10,2), null = ninguno): gastos por recibo devuelto o pago rechazado, sin IVA. Los tres salen en el contrato.

`contracts.move_out_end_of_month` (bool, null) y `contracts.prepaid_credit_at_list_price` (bool, `false`) (`20270106110000_contract_signed_rules`): las reglas que dice el texto firmado, guardadas al firmar. Null/false = contrato firmado antes del contrato v2 (o importado): baja cualquier día con el preaviso y abono de lo prepagado en proporción (el primer pago de varios meses no se abona).

### Desistimiento (`20270107100000_contract_withdrawal`)

`contracts.withdrawal_deadline` (DATE, null): último día para desistir (14 días naturales desde la firma). Solo en los contratos que un particular firma por enlace (no en viviendas); null = no tiene derecho de desistimiento. `contracts.immediate_start_requested_at` (TIMESTAMPTZ, null): cuándo pidió expresamente empezar antes de que acabara ese plazo (art. 98.8 TRLGDCU); con ella, al desistir paga los días usados. `contracts.withdrawn_at` (TIMESTAMPTZ, null): cuándo se registró el desistimiento (el contrato queda cancelado; el día en que lo comunicó va en el evento `note_added` con `kind: 'withdrawn'`).

### Revisión de Cobros (`20270108100000_collections_review` + `_backfill`)

Valores nuevos de `payment_method_type`: `deposit` (fianza retenida aplicada a una factura: no es dinero nuevo y la caja no la cuenta; el relleno pasa a él los pagos «Aplicado de la fianza retenida») y `bizum` (también el que llega por Redsys). `redsys_orders.pay_method` (`card` | `bizum`): con qué pidió pagar el inquilino, para anotar el cobro con su forma real.

Conciliación: `bank_statements.file_hash` (único parcial por tenant: el mismo fichero no se importa dos veces) y `warnings` (TEXT[], lo que no cuadra en el fichero: saldos, totales, registros que faltan). `bank_statement_transactions.fingerprint` (único parcial por tenant: un movimiento repetido en dos descargas se reconoce), `matched_payment_ids` (UUID[], los cobros que creó el apunte, para deshacerlo; el relleno copia `matched_payment_id`), `unapplied_amount` (céntimos de un abono que no se aplicó a ninguna factura) y `credit_contract_id` (FK SET NULL: ese sobrante quedó como saldo a favor del contrato). **RGPD**: el extracto y sus movimientos (nombres y conceptos del banco) se conservan como registro contable; anonimizar a un inquilino no los toca.

Caja: `cash_closures.reopened_at`, `reopened_by_user_id` (FK SET NULL) y `reopen_reason`; los índices únicos de un cierre por día (global y por local) solo cuentan los cierres no reabiertos (`WHERE reopened_at IS NULL`). `invoice_refunds.method` (`payment_method_type`): cómo se devolvió el dinero (el relleno toma la forma del cobro devuelto); índice `invoice_refunds_tenant_created_idx`.

Remesas SEPA: `sepa_remittance_items.payment_id` (FK SET NULL, con índice): el cobro que registró ese adeudo; `status` admite `unapplied` (el banco lo cobró pero la factura ya estaba pagada o anulada: hay que devolverlo; el relleno pasa a él los `failed` que no eran un rechazo del banco). `sepa_mandates.status` admite `replacing` (otra cuenta pendiente de firma; el firmado sigue cobrando hasta que se firma el nuevo).

Impagos: `delinquency_case_status` gana `contract_resolved` (contrato resuelto, bienes en el trastero bloqueado) y `goods_moved` (bienes trasladados a custodia). `delinquency_cases.notice_days` (plazo del requerimiento, ≥ 15), `notice_tracking` (nº del burofax), `notice_received_at` (el plazo cuenta desde ahí), `contract_resolved_at`, `goods_moved_at` y `custody_location`. `disposal_type` toma ahora `court_order`, `written_agreement` o `abandonment` (los valores antiguos se conservan en los expedientes que ya los tenían). `delinquency_case_files.kind` admite `custody_act`; `delinquency_case_events.event_type` gana `notice_received`, `contract_resolved`, `goods_moved` y `disposal_started`. Un trastero con un expediente abierto queda `blocked` al terminar o cancelar su contrato (`units.out_of_service_reason` «Impago: bienes retenidos hasta vaciarlo»).

### Mejoras de Cobros (`20270109100000`…`20270109150000`)

Caja (`_cash_features`): tabla `cash_movements` (RLS): `facility_id` (null = caja de toda la empresa), `movement_date` (día del negocio), `kind` (`opening_float` fondo de apertura · `change_in` entrada de cambio · `bank_withdrawal` retirada al banco), `amount` (> 0), `notes`, `created_by_user_id`. `cash_closures.denominations` (JSONB, recuento por billetes y monedas `{"<céntimos>": unidades}`) y `breakdown` (JSONB, de dónde salía el esperado, para imprimir el cierre tal como se cerró).

Recibos devueltos (`_returned_receipts_features`): `payments.return_code` y `sepa_remittance_items.return_code` (código de devolución SEPA). `invoices.return_fee_source_id` (el cobro o el adeudo devuelto cuyos gastos carga la factura; único parcial por tenant: una factura de gastos por devolución).

Impagos (`_collections_features`): `delinquency_cases.paused_at` y `payment_plan_id` (FK SET NULL; en pausa mientras se cumple un plan de pagos), `overlock_removed_at`, `surplus_cents` y `surplus_returned_at` (lo que sobró al liquidar y cuándo se devolvió) y `alerts_sent` (JSONB, avisos ya enviados al equipo). Tabla `delinquency_pickup_requests` (RLS): cita de retirada que pide el inquilino — `preferred_date`, `preferred_time` (`morning`|`afternoon`|`any`), `status` (`pending`|`approved`|`rejected`|`done`|`cancelled`; una sola pendiente por expediente), `approved_from`/`approved_until` (la franja), `credential_id` (FK SET NULL, el código de un uso), `resolution_note`, `resolved_by_user_id`, `resolved_at`. `tenants.dunning_first_reminder_days` (1) y `dunning_second_reminder_days` (7).

Remesas SEPA (`_sepa_features`): `sepa_settings.auto_prepare`, `auto_prepare_day` (1-28) y `last_auto_prepared_month`; `sepa_remittances.auto_prepared`, `stale_notified_at` y `bank_response_at`; `sepa_mandates.expiry_notified_for` (DATE, la caducidad ya avisada).

Conciliación (`_bank_reconciliation_features` y `_bank_statement_balances`): `bank_statements.source` (`n43`|`csv`) y `balances_known` (false = un CSV sin columna de saldo: no se conocen los saldos). `bank_statement_transactions.matched_remittance_id` (FK SET NULL: el abono de una remesa conciliado de una vez) y `expense_id` (FK SET NULL: el gasto en que se convirtió un cargo); `status` admite `expense`. Tabla `bank_match_rules` (RLS): `pattern` (en mayúsculas y sin acentos), `kind` (`customer`|`expense`), `customer_id` (FK CASCADE) o `expense_category`, `hits`, `last_used_at`, `created_by_user_id`; único `(tenant_id, kind, pattern)`.

### Leads del panel admin (2026-11-12)

Migración `20270111100000_platform_leads`. Tablas globales (sin tenant, REVOKE a `storageos_app`): solo las usa el super admin.

- **`platform_leads`**: quien se interesa por TrasterOS. `status` (`new` · `contacted` · `interested` · `trial` · `customer` · `lost`), `source` (`web_contact`, `signup`, `admin`, `phone`, `email`, `event`, `referral`, `social`, `ads`, `partner`, `other`), empresa, persona, email (en minúsculas), teléfono, trasteros, locales, perfil, programa actual, ciudad, plan que le interesa (`plan_slug`), primer mensaje, `assigned_to_id` y `created_by_id` (FK super*admins SET NULL), `tenant_id` (FK tenants SET NULL, **único**: una cuenta es de un lead como mucho), `utm*\*`, la fecha de cada fase (`contacted_at`, `interested_at`, `trial_at`, `customer_at`, `lost_at`), `lost_reason_code`/`lost_reason`, `first_response_at`(tiempo de respuesta),`unattended_notified_at`(aviso de sin atender ya dado) y`discarded_at` («No es un lead»).
- **`platform_lead_activities`**: lo que pasa con el lead (`note`, `call`, `demo`, `meeting`, `whatsapp`, `email_out` con `subject`, `web_form`, `signup`, `quote`, `system`), con autor (SET NULL); se borra con el lead.
- **`platform_lead_followups`**: seguimientos con fecha (`pending`/`done`), autor y responsable (SET NULL); se borran con el lead.
- `platform_quote_offers.tenant_id` pasa a admitir nulo y gana `lead_id` (FK SET NULL): una propuesta a un lead sin cuenta; al vincularse a su tenant pasa a ser suya. Borrar un lead borra antes sus propuestas sin tenant.
- La migración pasa a leads los mensajes del formulario (uno por email, con sus mensajes, respuestas y notas como actividad) y los tenants que estaban en prueba (al lead del formulario con su email o a uno nuevo «Registro en la web»).

### Blog de TrasterOS (2026-11-12)

Migración `20270112100000_platform_blog`. Tabla global (sin tenant, REVOKE a `storageos_app`):

- **`platform_blog_posts`**: guías de trasteros.pro/blog. `slug` único, `title`, `excerpt`, `content_markdown`, `cover_image_key` (bucket público, `platform/blog/<id>/…`) y `cover_image_alt`, `seo_title`, `seo_description`, `is_published` y `published_at` (se fija la primera vez que se publica; índice `(is_published, published_at DESC)`). La migración trae 4 guías en borrador.
- `platform_website.home` (jsonb) gana `testimonials` (hasta 6) y `platform_leads.source` admite `demo` y `calculator`.

### Campañas y Comunicaciones: arreglos (`20270126100000_campaigns_review`)

- `campaigns.facility_scope` (UUID[], no nulo, por defecto vacío = toda la empresa): locales de quien creó la campaña; su audiencia se limita a los inquilinos con contrato en ellos y a los contactos de esos locales.
- `campaigns.results_snapshot` (jsonb): resultados guardados antes de que la limpieza de 180 días borre los envíos.
- La migración libera las reservas del win-back sin correo de los últimos 90 días (una variable mal escrita las dejaba marcadas) y tapa con `••••` el código de los enlaces con acceso (firma, anexo, domiciliación, valoración, descarga de factura, `?token=`) en los envíos ya guardados.

### Campañas y Comunicaciones: mejoras (`20270127100000_campaigns_features`)

- En `campaigns`: `subject_en` y `body_text_en` (versión en inglés), `coupon_code` y `whatsapp_template` (nombre e idioma de la plantilla aprobada de WhatsApp).
- **`campaign_segments`** (RLS): segmentos guardados del negocio (nombre y filtros).
- **`campaign_automations`** (RLS): campañas automáticas (aniversario del inquilino y contactos que no avanzan), apagadas por defecto, con su texto, canal y días.
- **`campaign_automation_sends`** (RLS): un envío por automática, destinatario y periodo. `recipient_key` es texto (`c:<id>` inquilino, `l:<id>` contacto) sin clave ajena, así que no entra en `CUSTOMER_REFERENCES`.

### Fianzas con servicio (`20270128100000_deposit_service_invoice`)

- `contracts.deposit_service_invoice_id` (sin clave ajena): factura con IVA del servicio pagado con la fianza al liquidarla (limpieza, vaciado, retirada de enseres).
- `tenants.deposit_registry_storage` (por defecto `false`): depositar también las fianzas de los trasteros (las de vivienda siempre).

### Fidelización: arreglos (`20270129100000_loyalty_review`)

- `promotions.announce_on_web`: la promoción que anuncia la web (y cuyo código acepta la reserva online). La migración marca en cada negocio la que su web anunciaba hasta ese día.
- `referrals.reward_applied_amount`: lo ya descontado de una recompensa fija que se reparte entre varias facturas. Los referidos concedidos y sin descontar cuyo recomendado no ha pagado vuelven a `pending` (la recompensa se gana al pagar).
- `reviews.publish_consent`: permiso del autor para publicar su valoración en la web.

### Fidelización: mejoras (`20270130100000_loyalty_features`)

- En `promotions`: `duration_months` (el contrato guarda `discount_expires_at` y vuelve solo a su precio), `unit_type_ids`, `facility_ids`, `new_customers_only` y `once_per_customer`.
- En `coupons`: `announce_on_web`, `kind` (normal o personal) y `personal_for` (inquilino o contacto del cupón personal de un solo uso).
- `referrals.reward_skipped_reason` (recompensa no concedida por el tope anual o por otra causa).
- En `reviews`: `reminded_at` (recordatorio a los 7 días) y `exit_reason` (motivo de la baja en la encuesta de salida).
- En `tenants`: `referral_friend_reward_type/value` (premio del recomendado), `referral_max_rewards_per_year`, `reviews_reminder_enabled`, `reviews_yearly_enabled` y `booking_recovery_coupon_pct/days` (cupón del recordatorio de reservas sin terminar).

### Marketing: seguridad (`20270131100000_marketing_security`)

- `tenant_ga4.verified_at` y **índice único** de `tenant_ga4.property_id`: una propiedad de Google Analytics solo puede estar en un negocio (si estaba en dos, se queda el que la conectó antes).
- La migración borra de `ga4_page_rows` y `web_events` las rutas `/sign/…` (llevaban el enlace secreto) y las credenciales de anuncios y las conexiones con Google de los negocios anonimizados.

### Marketing: revisión (`20270201100000_marketing_review`)

- `tenants.web_chat_team_hours` (jsonb): horario del equipo para el chat de la web.
- `web_chat_conversations.utm_source/utm_medium/utm_campaign`: origen de la visita en cada conversación.
- En `marketing_channels`: `renewal_months`, `renewal_notified_on`, `last_sync_at`, `last_sync_error`, `sync_failing_since` y `sync_failure_notified_at` (renovación periódica y estado de la sincronización del gasto).
- `contracts.signing_token_encrypted`: copia cifrada del enlace de firma, para que los recordatorios reenvíen el mismo.
- Índices nuevos para los informes de contactos, visitas y gastos.

### Marketing: mejoras (`20270202100000_marketing_features`)

- En `leads`: `marketing_channel_id` (canal con el que llegó; los informes lo usan antes que el origen) y `click_ids` (jsonb con `gclid`, `gbraid`, `wbraid`, `fbclid` y la hora, solo con «Aceptar todas» las cookies).
- En `marketing_channels`: `coupon_id`, `monthly_budget`, `budget_notified_month` y `midmonth_notified_month`.
- `google_ads_settings.conversion_action_id` y `meta_ads_settings.pixel_id`; tabla **`ad_conversion_uploads`** (RLS, único por contrato y plataforma): cada contrato firmado de quien llegó por un anuncio, enviado una vez.
- `web_events.facility_id/unit_type_id` (local y tamaño al empezar una reserva).
- Tablas ya sumadas **`web_visits`** (visitante, día en la zona del negocio y origen) y **`web_page_daily`** (RLS), rellenas con los eventos que había; los informes de visitas las leen.
- **`marketing_annotations`** (RLS): notas en la gráfica de visitas.
- `error_notified_at` en GA4, redes y Search Console (aviso de conexión rota); `social_posts.link_clicks`; `web_chat_conversations.assigned_to_user_id`; `tenants.web_chat_limit_warned`.

### Equipo comercial (`20270203100000_sales_reps`)

Todas las tablas nuevas son de la plataforma (sin tenant ni RLS, con `REVOKE` a `storageos_app`); solo las usa el panel de administración.

- `super_admin_role` gana `sales`. En `super_admins`: `sales_code` (único), `phone`, `whatsapp` y `booking_url`.
- `super_admin_notifications.recipient_id`: aviso personal (solo lo ve ese super admin). Los avisos sin destinatario son los del feed común.
- En `tenants`: `sales_rep_id`, `sales_assigned_at` y `sales_source` (`link`, `code`, `created`, `lead`, `manual`, `import`). En `platform_leads`: `sales_rep_id` y `sales_assigned_at`.
- `platform_quote_offers.opened_at`, `expires_at` (15 días) y `reminder_sent_at`; `platform_coupons.sales_allowed`.
- **`sales_assignments`**: historial de quién llevaba cada cuenta y desde cuándo (la comisión de un cobro es del comercial que la tenía ese día).
- **`sales_account_profiles`** (PK `lead_id`): ficha de llamada (nota fija, estado, temperatura, quién decide, mejor momento, siguiente paso, último resultado y contacto, días de prueba ampliados y pruebas de extras dadas).
- **`sales_commission_plans`** (PK `rep_id`: %, meses, fijo por venta, fijo por extra y notas) y **`sales_commission_concepts`** (trabajos extra con su importe).
- **`sales_addon_claims`** (único `tenant_addon_id`): extra contratado por un cliente de un comercial; `part_of_sale` (antes del primer pago o de la asignación: cuenta solo) o por aprobar.
- **`sales_commission_items`**: movimientos (`revenue`, `sale`, `addon_sale`, `concept`, `adjustment`), con base, %, importe con signo, estado y liquidación; únicos parciales para la venta y cada extra.
- **`sales_settlements`** (único comercial + mes), **`sales_targets`**, **`platform_sales_settings`** (un registro: días de prueba de más con el código, liberar prospectos, topes del comercial, correos con su nombre y cuenta de demostración).
- **`sales_materials`**, **`sales_templates`**, **`sales_cadences`** y **`sales_cadence_enrollments`** (`followup_ids` UUID[]). La migración crea dos cadencias y cuatro plantillas de partida.

### Ajustes del equipo comercial (`20270204100000_sales_two_factor_exempt`)

- `super_admins.sales_two_factor_exempt` (por defecto `false`): la dirección le quita a un comercial la verificación en dos pasos obligatoria.
- `sales_settlements`: desde esta versión una liquidación nace `paid` (se paga en efectivo); `pending_payment` solo queda para las antiguas.

### Revisión del equipo comercial (`20270205100000_sales_review`)

- `sales_commission_items.split` (jsonb, opcional): reparto del cobro entre el plan y los extras, sin IVA ni devoluciones, tal como era al cobrarse. Lo lleva la primera partida de cada cobro; los recálculos lo escalan por lo que queda tras las devoluciones, así que contratar o quitar un extra después no cambia la comisión de cobros anteriores.
- **`sales_wins`** (PK `tenant_id`, `REVOKE`): la venta de cada cliente de comercial (su primer pago): comercial, mes en hora de España, fecha y lo que aportaba al mes entonces. Es lo que cuentan los objetivos; se borra si se devuelve todo lo cobrado.
- `platform_sales_settings.demo_resetting_at`: reinicio de la cuenta de demostración en marcha (uno a la vez; caduca a los 15 minutos).

### Funcionalidades del equipo comercial (`20270206100000_sales_features`)

- `sales_commission_plans.guarantee_months` (meses que el cliente tiene que seguir para que cuente el fijo de la venta; null = sin garantía), `sale_tiers` (jsonb `[{fromSales, amount}]`: a partir de esas ventas en un mes, cada venta del mes paga ese fijo) y `target_bonus` (bonus por cumplir el objetivo del mes).
- `sales_commission_items`: `tenant_id` admite nulo (el tramo y el bonus son del mes, no de un cliente); tipos nuevos `tier` y `bonus`, únicos por comercial y mes (índices parciales); `related_item_id` (FK a sí misma) en los descuentos y reintegros de una venta.
- `sales_settlements.received_at` / `received_note`: el comercial confirma que ha recibido la liquidación en efectivo.

### Plan Basic por trastero (`20270207100000_plan_basic`)

- `subscription_plans.included_units`: trasteros incluidos en la cuota (Basic cobra 1 € por trastero desde ahí, con un mínimo).
- `subscription_addons.plan_slugs` (planes en los que se puede contratar; vacío = todos), `max_quantity` y `is_system` (extra interno que gestiona la plataforma: los «Trasteros de más» del plan Basic; no sale en «Hoy», cobros pendientes ni acciones del admin).
- `tenant_subscriptions.units_billed_for`: sin uso desde la revisión de los planes (los trasteros de más se cuentan justo antes de cada cobro).
- Datos: Pro hasta 1.000 trasteros, Administrador hasta 1.500 y el plan gratis oculto.

### Prueba con el plan elegido (`20270208100000_plan_trial`)

- `tenants.free_plan_ends_at`: fecha en que un cliente del plan gratis pasa a Basic (se avisa con 30 días). Al acabar la prueba o ese plazo sin pagar, la suscripción queda `expired` y el panel en solo lectura.

### Leads del admin con comercial (`20270209100000_lead_sales_rep_backfill`)

- Sin cambios de estructura: pone en la cartera de su comercial (`platform_leads.sales_rep_id`, `sales_assignments` con `source = 'manual'`) los leads asignados a un comercial desde el panel admin antes del arreglo.

### Citas de los comerciales (`20270210100000_sales_appointments`)

- **`sales_appointments`** (global, `REVOKE`): lead, comercial, `kind` (`in_person` | `call` | `video`), título, `starts_at`, `duration_minutes`, lugar o enlace, notas, `status` (`scheduled` | `done` | `cancelled` | `no_show`), quién la puso y `day_reminder_sent_at`/`hour_reminder_sent_at` (recordatorios del día antes y una hora antes).

### Posiciones en Google: totales por día (`20270210100000_search_console_days`)

- **`search_console_days`** (RLS, único por negocio y día): clics, apariciones y posición de cada día tal como los da Google (con las búsquedas que no detalla). Los totales de Posiciones en Google, el informe y el Resumen de marketing salen de aquí.

### Mejoras de Mercado (`20270211100000_market_improvements`)

- `competitor_facilities.review_every_days` (cada cuántos días revisarlo; null = 30) y `promo_ends_at` (después la promoción no cuenta en el precio comparable).
- **`competitor_promotions`** (RLS): histórico de las promociones de cada competidor (descripción, meses gratis, descuento, fin, `started_at`, `ended_at`); se rellenó con la que tenía cada uno.
- `tenant_search_console.brand_terms` (palabras de la marca), `report_recipient_ids` (quién recibe el informe; vacío = los propietarios) y `last_drop_alert_at` (aviso de caída, uno por semana).
- **`seo_tracked_keywords`** (RLS, única por negocio y búsqueda sin mayúsculas): búsquedas que se siguen con su `target_position`.
- **`search_console_devices`** (RLS, única por negocio, día y dispositivo): totales por día de `MOBILE`, `DESKTOP` y `TABLET`.

### Informes: alcance por local (`20270212100000_report_run_scope`)

- `report_runs.facility_scoped` y `facility_scope` (UUID[]): el informe se generó para quien solo ve unos locales y solo lleva los suyos.

### Informes programados (`20270213100000_report_schedules`)

- **`report_schedules`** (RLS): informe (`generator_code`, `format`, `params`), frecuencia (`frequency`, `weekday`, `day_of_month`, `hour`), destinatarios, `next_run_at`, último envío (`last_run_at`, `last_run_id`, `last_error`) y quién lo creó.

### Preguntas programadas al asistente IA (`20270213110000_ai_scheduled_questions`)

- **`ai_scheduled_questions`** (RLS): pregunta de un usuario que el asistente responde cada día o semana a una hora, con la última conversación que generó y el último error.

### Una sola serie por defecto (`20270214100000_invoice_series_single_default`)

- Deja una sola `invoice_series.is_default` por negocio y emisor (propietario o el propio negocio) e índice único parcial `invoice_series_single_default`.

### Configuración del panel del tenant (`20270215100000_settings_improvements`)

- `invitations.tenant_role_id` y `facility_ids`: el rol a medida y los locales con los que entra el invitado.
- `data_subject_requests.received_at` y `rejection_reason`.
- `faq_entries.question_en` / `answer_en` (versión en inglés de la web).
- `blog_posts.publish_at` (publicación programada).
- `blog_posts.show_toc` (BOOLEAN, por defecto `true`): enseñar el índice de subtítulos al principio de la entrada (migración `20270427100000_blog_show_toc`).
- `tenants.blog_settings` (JSONB, null = por defecto): llamada a la acción del final de las entradas del blog (`endCta`) y barra fija del móvil (`mobileBar`) (migración `20270428100000_blog_settings`). `web_events.kind` admite `cta_click` (clic en una llamada a la acción de una entrada; no suma a `web_visits` ni a `web_page_daily`). Contactos del formulario de una entrada: `leads.source = 'blog'`.
- `tenants.dunning_whatsapp_reminders` y `email_reply_to` (dirección a la que responden los inquilinos).
- **`web_slug_redirects`** (RLS): direcciones antiguas de entradas del blog y landings de promoción (`kind`, `old_slug`, `target_id`) que redirigen a la nueva.

### Soporte: motivo de cierre (`20270216110000_support_ticket_closed_reason`)

- `support_tickets.closed_reason` (cerrado por el tenant, por el equipo o solo por falta de respuesta).

### Novedades (`20270217100000_product_updates_improvements`)

- `product_updates.target_plans` / `target_roles` (vacío = para todos).
- `users.product_updates_digest_month`: último resumen mensual de novedades enviado.
- **`product_update_reactions`** (RLS): «me sirve» / «no me sirve» por usuario y novedad.
- **`tenant_addon_trials`** (RLS): pruebas de extras, del super admin o pedidas por el propio tenant (`source`), una por negocio y extra.

### Destacadas vistas (`20270509120000_product_update_highlight_views`)

- **`product_update_highlight_views`** (RLS): la novedad destacada que cada usuario ya ha cerrado (una por usuario y novedad); el aviso al entrar sale una vez por usuario en cualquier dispositivo (antes se recordaba en el navegador).

### Cifras de las novedades y envíos del resumen (`20270510120000_product_update_metrics_digest_runs`)

- **`product_update_events`** (RLS; claves ajenas en cascada a tenant, novedad y usuario): lo que hace cada usuario con una novedad (`open`: abrir su enlace `/updates?n=`; `email`: llegar desde el resumen por correo; `view`, `trial`, `plans`: pulsar «Ver», «Probar gratis» o «Ver planes»). Única por novedad, usuario y tipo (cifras de usuarios únicos). Se conserva al anonimizar (solo ids).
- **`product_update_digest_runs`** (global, `REVOKE`): cada envío del resumen mensual (`trigger` `auto` | `manual`, `super_admin_id` SET NULL, `status` `running` | `done` | `failed`, novedades, a cuántos les tocaba, enviados, sin encolar, omitidos, `excluded` jsonb con los motivos de quien no lo recibe, error y fechas). Lo de después (entregados, rebotes, quejas) sale de `platform_email_logs` por su `job_key`.

### Guías de «Cómo funciona» (`20270217110000_help_topics`)

- **`platform_help_topics`** (global, `REVOKE`): cambios del super admin sobre las guías que vienen en el código (`topic_id`) y guías nuevas: grupo, título, resumen, pasos, enlaces, palabras clave, función de pago, imagen, vídeo, orden, publicada y oculta. `original_hash` (migración `20270514120000`): huella (FNV-1a) del texto de la guía del código cuando se guardó el texto propio, para avisar si el código la corrige después.
- **`platform_help_misses`** (global, `REVOKE`; migración `20270515120000`): búsquedas de guías sin resultado, pantallas sin guía y preguntas al asistente sin guía. Único `(kind, key)` con `key` = texto normalizado; `query`, `count`, `requested_count` (cuántas veces se pidió la guía), `first_seen_at`, `last_seen_at`, `resolved_at`. Sin datos personales.

### Soporte (`20270217120000_support_improvements`)

- `support_tickets.page_url`, `user_agent`, `screen_size` (desde dónde se abrió) y `ai_answer` (lo que respondió el asistente antes de abrirlo).
- **`support_ticket_watchers`** (RLS): compañeros que siguen un ticket.
- **`platform_service_status`** y **`platform_service_incidents`** (globales, `REVOKE`): estado del servicio que se enseña a los tenants (`ok`, `degraded`, `incident`) y su historial.

### Trasteros cedidos (`20270218100000_unit_status_ceded`, `20270218110000_unit_cessions`, `20270220100000_unit_cessions_improvements`, `20270511100000_unit_cession_deposit`)

- Valor `ceded` en `unit_status`: el trastero no se alquila ni se reserva y cuenta como fuera de servicio en las cifras.
- **`unit_cessions`** (RLS): trastero prestado sin contrato, cobro ni factura. Persona (`holder_name`, `holder_phone`) o inquilino enlazado (`customer_id`, no lo ve en su área de clientes), `starts_on`, `ends_on` (null = sin fecha de fin, con `review_every_months` 1/3/6/12 para recordar revisarla), notas, código de acceso (`access_credential_id`), estado anterior del trastero, aviso previo (`notice_days`: 0, 3, 7, 15 o 30), `snoozed_until`, avisos enviados, cierre (`ended_at`, `ended_by_user_id`, `ended_unit_status`, `ended_reason`). Una viva por trastero (`unit_cessions_live_unit_key`).
- Índice `access_logs_credential_id_occurred_at_idx` (últimos accesos de cada código).
- Fianza de la cesión (`20270511100000_unit_cession_deposit`, solo informativa: no hay cobro, factura ni caja): `deposit_amount` (null = sin fianza), `deposit_received_on` (null con importe = pendiente de recibir), `deposit_returned_on`, `deposit_returned_amount` (lo devuelto; se guarda también cuando es entera) y `deposit_notes`. CHECK `unit_cessions_deposit_check`: importes ≥ 0, no se devuelve sin recibir y no más de lo recibido. Anonimizar (inquilino o tenant) vacía `deposit_notes`.

### «Hoy» del super admin (`20270221100000_admin_today_snooze_fingerprint`, `20270222100000_admin_today_improvements`)

- `admin_today_snoozes.fingerprint` (jsonb): cómo estaba el aviso al apartarlo; si empeora, vuelve a salir.
- **`admin_reviewed_jobs`** (global, `REVOKE`, PK `queue` + `job_id`): trabajos de cola fallidos marcados como revisados (dejan de contar; si vuelven a fallar, salen otra vez). Se borran a los 30 días.
- **`admin_today_visits`** (global, `REVOKE`, PK `super_admin_id`): última vez que cada super admin vio «Hoy» y la foto de lo que había, para el resumen «Desde tu última visita».

## 18. Panel super admin y SEO Avanzado (migraciones `20270223100000` → `20270322100000`, 2026-11-22/26)

Dos bloques: las revisiones y mejoras del panel del super admin (#1005–#1020) y el plan de SEO Avanzado (#1021–#1032). Salvo que se diga otra cosa, las tablas del panel admin son **globales** (sin `tenant_id` o accesibles solo con la conexión de administración) y llevan `REVOKE ALL … FROM storageos_app`.

### Métricas y Finanzas (`20270223100000_mrr_snapshots_without_vat`, `20270224100000_admin_metrics_finance_improvements`)

- `mrr_snapshots`: solo datos; las fotos mensuales de MRR ya guardadas pasan a sin IVA para que el primer mes no salga como una caída.
- **`mrr_forecasts`** (global, `REVOKE`): previsión de MRR de cada mes (`made_month`, `target_month`, `months_ahead`, `base_mrr`, `prudent`, `expected`, `optimistic`). Única por `made_month` + `target_month`; sirve para medir la precisión de las previsiones pasadas.
- **`platform_finance_settings`** (global, `REVOKE`, un registro): comisiones estimadas por forma de cobro (`stripe_*`, `redsys_*`, `sepa_*`, `manual_*`, porcentaje y fijo), `usd_eur_rate` y `email_cost`, para el margen por mes y por tenant.
- **`platform_marketing_spend`** (global, `REVOKE`): gasto de marketing por mes (`month` `AAAA-MM` único, `amount`, `note`), para el coste de adquisición.
- **`platform_metric_annotations`** (global, `REVOKE`): anotaciones con fecha que salen como líneas en los gráficos de Métricas (`date`, `text`, `author_id` → `super_admins`, `SET NULL`).
- `platform_alert_settings.alert_concentration_pct` (25) y `platform_business_goals.collected_target_monthly` (objetivo de cobro del mes).

### Salud, Adopción y Uso (`20270226100000_admin_health_adoption_usage_improvements`)

- `users.last_active_day`: último día en que el usuario del tenant estuvo activo (una escritura por usuario y día).
- **`tenant_activity_days`** (global, `REVOKE`, PK `user_id` + `day`): un registro por usuario y día activo; de aquí salen los días y usuarios activos en 30 días.
- **`tenant_health_daily`** (global, `REVOKE`, PK `tenant_id` + `day`): foto diaria de la salud (`score`, `level`, `segment`), 400 días; alimenta la mini gráfica y el aviso de caída.
- **`platform_health_settings`** (global, `REVOKE`, un registro): pesos de la salud de clientes y de pruebas (`client_weights`, `trial_weights`, suman 100), `drop_alert_points` (15) y los umbrales del consumo anómalo.
- **`tenant_storage_usage_history`** (global, `REVOKE`, PK `tenant_id` + `month`): almacenamiento medido cada mes (`bytes`, `objects`, `by_bucket`); la migración copia la medición actual como la del mes en que se hizo.

### Leads del super admin (`20270227100000_platform_leads_review`, `20270228100000_platform_leads_improvements`)

- `platform_leads.awaiting_reply_since`: un perdido que vuelve a escribir espera desde ese mensaje.
- `platform_leads`: motivo de descarte (`discard_reason_code`, `discard_reason`), fusión (`merged_into_id`, `SET NULL`), `reply_token` (único; dirección de respuesta `p-…@`), reparto (`auto_assigned_at`, `response_due_at`, `reassigned_at`), parados (`stale_notified_status`, `stale_notified_at`) y `sequence_opt_out`.
- `platform_lead_activities.attachments` (jsonb) y `platform_quote_offers.open_count` / `last_opened_at` / `open_notified_at` (las ya abiertas cuentan una vez y no vuelven a avisar).
- **`platform_lead_settings`** (global, `REVOKE`, un registro): reparto (`assign_mode` `off|round_robin|zone`, `round_robin_ids`, `zone_rules`), plazo de respuesta (`response_hours`, horas laborables), días de parado por fase (`stale_days`), `high_value_monthly` y `sequence_auto_start`.
- **`platform_lead_sequences`** (global, `REVOKE`; única `is_default` por índice parcial): pasos de correo automáticos; la migración crea «Si no contesta» (días 2, 5 y 10).
- **`platform_lead_sequence_enrollments`** (global, `REVOKE`): una matrícula activa por lead (índice único parcial), paso siguiente y `next_run_at` y motivo de parada.

### Tenants del super admin (`20270301100000_admin_tenants_review`, `20270302100000_admin_tenants_improvements`)

- `users.tokens_valid_after`: un acceso anterior a esa fecha se rechaza (401 `session_revoked`), salvo impersonación.
- `tenants.cancel_scheduled_at/reason/note/by` y `anonymize_scheduled_at/reason/by` (índices parciales): bajas y anonimizaciones programadas.
- `tenant_subscription_payments.extended_period`, `voided_at`, `void_reason` (pago a mano anulado), `impersonation_logs.user_id` (impersonar como un usuario), `admin_approval_requests.snapshot`, `super_admin_saved_views.columns` / `sort` y `tenant_interactions.pinned_at` (nota fijada).
- **`tenant_data_exports`** (con `tenant_id`, RLS): cada exportación de datos pedida por el super admin (`status`, `file_key`, `file_bytes`, `counts`, `error`).

### Comerciales: reparto, cartera y recuperación (`20270303100000_sales_bulk_assign`, `20270305100000_sales_recovery`, `20270305110000_sales_recovery_backfill`, `20270306100000_sales_portfolios_view`)

- `platform_leads.sales_batch` (lote del reparto), `sales_seen_at` («Nuevo para ti» mientras sea nulo; lo ya asignado queda visto) y `sales_release_warned_at`; índices parciales por lote y por nuevos.
- Archivado: `platform_leads.sales_archived_at`, `sales_recover_on` (fecha para volver a intentarlo), `sales_recover_notified_at` y `do_not_contact`. Un archivado es un perdido con `sales_archived_at`; los perdidos que ya llevaban los comerciales pasan a archivados y la migración `20270305110000` les pone la fecha de su motivo contando desde que se perdieron.
- `platform_sales_settings.recover_months` (jsonb, meses por motivo) y `first_contact_alert_days` (5); `platform_leads.sales_first_contact_warned_at`.
- **`sales_recoveries`** (global, `REVOKE`): cada archivado con comercial (`lead_id`, `rep_id`, `tenant_id` `SET NULL`, `kind` `prospect|client`, `reason_code`, `archived_at`, `recover_on`, `recovered_at`, `won_at`).
- `sales_commission_items.recovery_id` (`SET NULL`) con índice único parcial: una partida `recovery` por recuperación.

### Seguimientos, Trials, En riesgo y Oportunidades (`20270307100000_risk_snooze_kind`, `20270308100000_followup_outcome`, `20270308110000_opportunity_dismissals_offers`)

- `tenants.risk_snoozed_kind`: la sección de «En riesgo» en la que se ignoró al tenant.
- `tenant_followups` y `platform_lead_followups`: `outcome` («qué pasó») y `completed_by_id` (→ `super_admins`, `SET NULL`), sin relación en Prisma.
- **`platform_opportunity_dismissals`** (global, `REVOKE`): oportunidades descartadas por tenant y extra (`until` nulo = siempre, `reason`); única por tenant y extra.
- **`platform_addon_offers`** (global, `REVOKE`): cada propuesta de extra enviada (`tenant_id`, `addon_id`, `trial_days`, `trial_until`, `recipients`, `source` `single|bulk`, `sent_at`); la migración la rellena desde `admin.saas_addon.proposed`.

### Problemas de facturación y Dominios propios (`20270309100000_admin_custom_domain_health`, `20270310100000_admin_domains_ops`)

- `tenants.custom_domain_paused_verified_at` («En pausa»: el plan ya no incluye la función; `custom_domain_verified_at` queda nulo y la fecha se guarda aquí), `custom_domain_checked_at`, `custom_domain_check_ok` y `custom_domain_check_issue`.
- **`platform_domain_checks`** (global, `REVOKE`): cada comprobación completa de un dominio (DNS, `www`, https con tiempo y estado, validez y caducidad del certificado, `detail`).
- **`platform_domain_checklists`** (global, `REVOKE`, PK `tenant_id`): casillas de la guía de activación por tenant.
- **`platform_domain_cleanups`** (global, `REVOKE`): Proxy Hosts de NPM por borrar cuando un tenant cambia o quita su dominio (`reason`, `done_at`, `done_by_id`).
- **`platform_domain_settings`** (global, `REVOKE`, un registro): `notify_tenant_enabled` (aviso por correo al tenant, apagado por defecto).

### SEO Avanzado: modelo general

Un solo motor para dos ámbitos. **`tenant_id` nulo = proyecto de la plataforma** (trasteros.pro, solo lo ve el super admin con la conexión de administración); con valor, es de ese tenant. Todas las tablas de SEO llevan `tenant_id` (copia del dueño del proyecto) y política RLS `tenant_isolation` sobre `app.current_tenant`: un `tenant_id` nulo nunca cumple la política, así que el rol de la app no ve nada de la plataforma. Los datos de SISTRIX son por «fondo» (el dueño de la conexión con que se pidió el dato; nulo = la plataforma). Todas se borran al anonimizar un tenant (`AdminTenantsService.anonymize`); el e2e `admin-tenants-review-2` obliga a que toda tabla con `tenant_id` esté tratada o conservada a propósito.

### SEO: proyectos y descarga de Search Console (`20270311100000_seo_advanced_base`, `20270311110000_seo_migrate_search_console`, `20270312100000_seo_advanced_panel`)

- **`seo_projects`**: nombre, país, idioma, tipo de negocio, estrategia (`local|national|international`), términos de marca, `weights`, `frequencies`, estado. Único por tenant (`tenant_id` no nulo); la plataforma puede tener los que quiera. Columnas que añaden las PR siguientes: `use_platform_sistrix`, `opportunity_settings`, `diagnostic_settings`, `technical_settings`, `crawl_settings`, `alert_settings`, `report_settings`, `platform_conversions`, `ga4_*`, `ai_visibility_settings` y las fechas `*_calculated_at`.
- **`seo_project_domains`**: dominio y propiedad de Search Console (`gsc_property`), papel principal o secundario y `verification` (`own|gsc_access`, `own` en todos los existentes). Único por proyecto y dominio.
- **`seo_gsc_metrics`**: los diez cruces de Search Console en una tabla (`grain`: `site`, `device`, `country`, `search_type`, `query`, `page`, `query_page`, `query_device`, `query_country`, `page_device`), dimensiones ausentes como cadena vacía y clave única con `md5` de las dimensiones; `source` (`api|import`) e `import_id` (en cascada). Índices por dominio, cruce y fecha, y (PR 5) `(domain_id, grain, query, date)`.
- **`seo_sync_runs`**: ejecuciones de la descarga y de las tandas de SISTRIX. Una viva por dominio y tipo (`seo_sync_runs_active_key`, parcial sobre `queued|running`) y una viva por proyecto y tipo de dato de SISTRIX (`seo_sync_runs_sistrix_active_key`, parcial sobre `queued|running|waiting`); columnas `data_type`, `progress`, `items_total/done/failed`, `paused_reason`, `paused_until`, `credits_used`.
- **`seo_gsc_imports`** y **`seo_gsc_import_rows`**: Excel históricos de Search Console importados (sha256 único por proyecto) y sus filas por pestaña.
- Función `seo_migrate_search_console()` (repetible, sin acceso público): copia lo de «SEO local» a proyectos, dominios y métricas sin tocar sus tablas, que siguen alimentando «Posiciones en Google».

### SEO: SISTRIX y proveedores (`20270313100000_seo_sistrix`)

- **`seo_provider_connections`** (RLS): conexión con SISTRIX por MCP (OAuth, tokens y cliente cifrados) o por API (clave cifrada y 4 últimas letras); `tenant_id` nulo = la de la plataforma; única por dueño y proveedor.
- **`seo_oauth_states`** (global, `REVOKE`): `state` hash de un solo uso del OAuth.
- **`seo_sync_settings`** (RLS): frecuencias, tope de peticiones por día y por tanda (`max_requests_per_day` 300, `max_requests_per_batch` 60) y pausa entre llamadas (`pause_ms`), por dueño; **`seo_keywords`** (global, `REVOKE`): palabras únicas por texto, país e idioma.
- **`seo_competitors`**, **`seo_project_keywords`** (palabras seguidas del proyecto), **`seo_keyword_metrics`**, **`seo_domain_metrics`**, **`seo_domain_keywords`**, **`seo_serp_results`**, **`seo_domain_opportunities`**, **`seo_backlink_targets`** y **`seo_ai_visibility`** (RLS): datos de SISTRIX por «fondo».
- **`seo_api_requests`** (RLS): registro de cada petición (sin secretos; se borra a los `RETENTION_SEO_API_REQUESTS_DAYS`, 90). **`seo_api_cache`** (RLS): caché por consulta con `expires_at`.

### SEO: oportunidades y diagnóstico (`20270314100000_seo_opportunities`, `20270315100000_seo_diagnostics`)

- **`seo_opportunities`**: clave estable (`sha1` de tipo + dominio + búsqueda, única por proyecto), puntuación y factores, métricas, estado, motivo al descartar, asignación (usuario o super admin) y notas.
- **`seo_cannibalizations`** y **`seo_index_findings`**: clave estable única por proyecto, estado `new|reviewed|fixed|ok`, notas, `active` y `returned_at` (lo arreglado que Google vuelve a enseñar sale como nuevo). Tablas propias y no tipos de `seo_opportunities` por tener otra forma y otros umbrales. Los hallazgos con `evidence = 'inspection'` los ponen la inspección de URL y el rastreador.

### SEO: plan de actuaciones y tareas (`20270316100000_seo_plan`)

- **`seo_changes`** (actuaciones): día y hora del cambio, tipo, URLs como se apuntaron y normalizadas, palabras, enlaces a oportunidad, canibalización, hallazgo y tarea. El antes y después no se guarda: se calcula al leer desde `seo_gsc_metrics`.
- **`seo_tasks`**: tipo, estado, prioridad, responsable (`assigned_to_user_id` o `assigned_to_super_admin_id`), fechas límite y de publicación, URL, palabras, orden en su columna, enlaces y avisos ya dados. Tabla propia y no `tasks` (proyectos sin tenant, responsables super admin).

### SEO: importación de los Excel maestros (`20270317100000_seo_master_import`)

- **`seo_master_imports`** (sha256 único por proyecto; Resumen, reglas, resultado por hoja y avisos), **`seo_master_import_items`** (lo que creó o rellenó, con los valores puestos, para deshacerlo al borrar) y **`seo_keyword_groups`** (grupos con prioridad, URL objetivo y nota; únicos por proyecto y nombre).
- `master_import_id` en `seo_project_keywords`, `seo_competitors` y `seo_tasks` (`SET NULL`) y en `seo_keyword_metrics`, `seo_domain_keywords` y `seo_gsc_imports` (se borran con la importación); `seo_tasks.external_ref` (P01… del plan).

### SEO: conversiones, alertas e informes (`20270318100000_seo_advanced_reports`)

- **`seo_conversions_daily`**: conversiones de Google (`utm_source=google`, medio `organic` o vacío) por día, tipo y página de entrada.
- **`seo_alerts`**: una viva por clave (`seo_alerts_live_key`, parcial `status <> 'resolved'`) y **`seo_reports`**: informes enviados (único `project_id` + `kind` + `period_key`, así el cron no repite).
- `seo_reports.attempts` (SEO rev. 2): intentos de envío; un informe fallido se reintenta como mucho 4 veces, pasada una hora, sin repetir destinatarios — migración `20270425150000_seo_report_attempts`.
- `seo_projects.alert_settings`, `report_settings`, `platform_conversions`, `conversions_calculated_at`, `alerts_checked_at`.
- Página de entrada y origen donde faltaban: `leads.landing_path`, `waitlist_entries.utm_source/medium/campaign` + `landing_path`, `platform_contact_messages.kind` + `utm_*` + `landing_path` y `tenants.signup_utm_*` + `signup_landing_path`.

### SEO: inspección de URL y velocidad (`20270319100000_seo_url_inspection`)

- **`seo_url_inspections`** (histórico de inspecciones; una pendiente por proyecto y URL, índice parcial `queued|running`) y **`seo_pagespeed_runs`** (cada medición por URL y estrategia, una pendiente por proyecto, URL y estrategia).
- `seo_projects.technical_settings`, `technical_updated_at`, `pagespeed_scheduled_at`; índice `seo_index_findings (project_id, evidence)`.

### SEO: rastreo (`20270320100000_seo_crawler`)

- **`seo_crawls`** (un rastreo vivo por proyecto: `seo_crawls_live_key`), **`seo_crawl_pages`** (cada URL de cada rastreo, única por rastreo y `url_key`; se conservan los 10 últimos de cada proyecto) y **`seo_crawl_issues`** (incidencias con ciclo de vida, clave única por proyecto). `seo_projects.crawl_settings`.

### SEO: asistente y borradores (`20270321100000_seo_ai`)

- **`seo_ai_conversations`**, **`seo_ai_messages`**, **`seo_ai_actions`** (acciones propuestas que se ejecutan al confirmar, una vez, y caducan a 7 días) y **`seo_content_briefs`** (borradores de contenido), con RLS.
- **`platform_ai_usage_events`** (global, `REVOKE`): consumo de IA de la plataforma sin tenant (con `tenantId` nulo el asistente usa la clave de la plataforma).

### SEO: Google Analytics y visibilidad en IA (`20270322100000_seo_ga4_ai_visibility`)

- `seo_projects.ga4_property_id`, `ga4_source`, `ga4_status`, `ga4_last_error`, `ga4_connected_at`, `ga4_synced_at`, `ga4_initial_done_at` y `ai_visibility_settings`.
- **`seo_ga4_landing_daily`**: tráfico orgánico de Google por proyecto, día, host y página de entrada (sesiones, usuarios, interacción, duración, páginas vistas, eventos clave). Tabla propia y no `ga4_page_rows` (esa es todo el tráfico por página vista, sin canal ni página de entrada).
- **`seo_ai_prompts`** (prompts y respuestas de los seguidos) y **`seo_ai_sources`** (fuentes y marcas que compiten), con RLS; `seo_ai_visibility.subject_type` (`domain|brand`) y su índice único rehecho.

### Franjas de acceso hasta las 24:00 (2026-12-01)

- `20270406120000_access_window_end_of_day` (solo datos): el fin de las franjas por credencial guardado como `23:59` pasa a `24:00` (`access_credentials.allowed_hours.windows[].end` admite ahora `24:00`, fin del día). El toque de queda del local no cambia.

### Webs: funcionalidades de la segunda revisión del SEO (2026-12-02)

- `20270426100000_seo_deploy_checks`: `seo_crawl_issues.intended` (lo intencionado del rastreo, aparte y sin alerta); **`seo_deploy_versions`** (global, `REVOKE`: una fila por versión del worker, para que solo una réplica encole la comprobación) y **`seo_deploy_checks`** (RLS, única por proyecto y versión: URL comprobadas, problemas y estado).
- `20270426110000_platform_subdomain_wildcard`: **`platform_subdomain_settings`** (global, `REVOKE`, un registro): `wildcard_enabled`, la última prueba (host, ok, código, detalle, fecha) y `updated_by_id` (sin FK).
- `20270426130000_ga4_measurement_protocol`: `tenants.ga4_api_secret_encrypted` (AES-GCM, AAD = tenant), `tenants.signup_ga4_client_id/signup_ga4_session_id`, `contracts.ga4_client_id/ga4_session_id` (identificador de GA4 con «Aceptar todas»; se borra a los 90 días y al anonimizar), `platform_website.ga4_api_secret_encrypted` (AAD `platform-ga4-mp`) y **`ga4_measurement_events`** (global, `REVOKE`; única por `destination`, `event_name` y `dedupe_key`: la fila es la reserva atómica del envío; estado `pending|sending|sent|failed|skipped`, intentos y siguiente intento; se borra a los 180 días).
- `20270429100000_platform_blog_editor`: `platform_blog_posts.show_toc` (por defecto `true`), `platform_website.blog_settings` (JSONB, null = tarjeta final «Prueba TrasterOS 30 días gratis» → `/register` y barra del móvil apagada) y **`platform_blog_cta_clicks`** (global, `REVOKE`; clave `(post_id, day)`, `clicks`; borrado en cascada con la entrada; solo el recuento, sin datos de quien hace clic). `platform_leads.source` y `platform_contact_messages.kind` admiten `blog`.

### Plan SEO de las webs y baja del plan (2026-11-29/30, `20270401100000` → `20270405100000`)

- `20270401100000_city_page_single_facility`: `tenants.city_page_for_single_facility` (apagado; la página de la ciudad es la página con reserva aunque haya un solo local).
- `20270402100000_platform_blog_author`: `platform_blog_posts.author_name`.
- `20270402100000_saas_cancel_request`: `tenant_subscriptions.cancel_requested_at` y `cancel_request_reason` (baja pedida con pago manual; se aplica al vencer `current_period_end` y un pago posterior la anula).
- `20270402110000_platform_blog_slug_redirects`: tabla global (REVOKE) `platform_blog_slug_redirects` (`old_slug` único → `target_id`, en cascada).
- `20270403100000_tenant_blog_meta`: `blog_posts.author_name` y `categories` (TEXT[]).
- `20270404100000_tenant_h1_variables`: `web_area_pages.h1`; `facilities.seo_title` y `seo_description`.
- `20270405100000_platform_blog_schedule_categories`: `platform_blog_posts.categories` (TEXT[]) y `publish_at` (publicación programada).

### Cobros del panel admin: arreglos (2026-12-03)

- `20270430100000_subscription_billing_cycle`: `tenant_subscriptions.billing_cycle` (`monthly|yearly`, CHECK, por defecto `monthly`; el ciclo se guarda, no se deduce del periodo) y `cancelled_debt_amount` / `cancelled_debt_periods` / `cancelled_debt_since` (deuda de una baja por impago); `platform_redsys_orders.coupon_id` / `coupon_discount_cents` / `coupon_periods` y `platform_sepa_remittance_items.coupon_id` / `coupon_discount_cents` (el cupón aplicado al cobrar, para anotar su uso al confirmar).
- `20270430110000_platform_invoices_review`: `tenant_subscription_payments.invoicing_error` / `invoicing_failed_at` (cobro sin factura y por qué) y `platform_invoices.credit_pending_amount` / `credit_pending_reason` / `credit_error` / `credit_failed_at` (abono pendiente de emitir) y `last_sent_at`; índices parciales para lo que hay que revisar.
- `20270430120000_addon_payment_description` (solo datos): la descripción de los pagos de un extra cobrado aparte pasa de «Add-on: X» a «Extra: X»; el pago lleva en `period_start`/`period_end` el mes del extra.
- `20270430130000_dunning_escalation`: un solo registro en `platform_dunning_settings` (índice único `platform_dunning_settings_singleton`), `enabled_at` (desde cuándo cuenta el escalado) y umbrales estrictamente crecientes. Las marcas del escalado comparten `platform_dunning_events` (`alert_past_due`, `rearm`, `manual_reminder`).

### Cobros del panel admin: mejoras (2026-12-03)

- `20270501100000_cobros_renewal_notices`: **`platform_renewal_notice_settings`** (global, `REVOKE`, un registro con índice único `((true))`: `enabled` —por defecto `false`—, `days_before` 1-30, por defecto 7) y **`platform_renewal_notices`** (global, `REVOKE`; único `(tenant_id, period_end)`: un aviso por periodo; `amount`, `recipients`, `delivered`, `problem`, `sent_at`).
- `20270501110000_payment_promises`: **`platform_payment_promises`** (global, `REVOKE`): `tenant_id` (FK CASCADE), `until` (DATE, último día sin reclamar, día de Madrid), `reason`, `created_by_id`/`created_by_name`, `ended_at`/`ended_reason` (`paid` | `expired` | `removed` | `replaced`) y `ended_by_id`. Una vigente por tenant (índice único parcial `platform_payment_promises_one_active` sobre `ended_at IS NULL`).
- `20270501110100_dunning_history_templates`: `platform_dunning_events.amount` (DECIMAL, lo reclamado) y `recipients` (TEXT[], a quién se envió), con índice por `sent_at`; `platform_dunning_settings.templates` (JSONB `{reminder_1|reminder_2|suspended|manual: {subject, body, updatedAt}}`, null = los textos de siempre).
- Anonimizar un tenant borra sus filas de `platform_payment_promises` y `platform_renewal_notices`.

### Cuenta SEPA, Remesas SEPA y TPV Redsys: arreglos (2026-12-03)

- `20270502100000_platform_sepa_review`: `platform_sepa_remittance_items.periods` / `coupon_periods` / `installments` (jsonb: fecha, importe y descuento de cada cuota del adeudo, tope 3) / `removed_reason` / `from_read_only`; el índice único de periodo vivo solo cuenta `pending`. `platform_sepa_mandates.signer_email`, `cancelled_at`, `cancelled_by` (`tenant` | `admin` | `system`) e índice único parcial de un mandato activo por tenant. `platform_sepa_settings.singleton` (un registro) y `creditor_changed_at`. `platform_sepa_remittances.file_changed_at` y el `xml` cifrado (`enc:`). `tenant_subscriptions.sepa_excluded_at` / `sepa_excluded_reason` (fuera de las remesas tras dos devoluciones).
- `20270502110000_platform_redsys_fixes`: `platform_redsys_orders.unanswered_notified_at`, `resolved_at`, `resolved_by`, `register_error`, `includes_addons`, `review_notified_at` e índice `(status, created_at)`.
- `20270502130000_platform_sepa_evidence_retention`: `platform_sepa_mandates.evidence_purge_after` (al anonimizar el tenant: el más tarde entre el último adeudo y la anonimización, más 14 meses) y `evidence_purged_at` (la tarea diaria borra entonces texto, firma, evidencia, titular, IBAN cifrado y los destinatarios de los preavisos); `platform_sepa_remittances.xml_purged_at` (el fichero se borra a los 14 meses de la fecha de cargo).
- **Regla**: la prueba de un adeudo SEPA (mandato y fichero) se guarda 14 meses tras el cargo, aunque el tenant se anonimice, y no se enseña salvo a un superadmin con motivo.

### Cuenta SEPA, Remesas SEPA y TPV Redsys: mejoras (2026-12-03)

- `20270503100000_platform_sepa_improvements`: `platform_sepa_remittance_items.return_code` (código de rechazo o devolución del banco: AM04, MD06…, de la respuesta pain.002 o puesto a mano); `platform_sepa_remittances.bank_response_at` (última respuesta del banco cargada), `file_downloaded_at` (se descargó el fichero para subirlo) y `upload_reminded_at` (recordatorio del último día para subirlo, una vez); `platform_sepa_settings.auto_prepare_days` (INTEGER[], días del mes 1–28 de la remesa automática; vacío = cada día); `platform_sepa_mandates.replaced_by_id` (el mandato que lo sustituyó al cambiar de cuenta: un adeudo ya anunciado se cobra todavía con este), `expiry_notified_for` (DATE: fecha de caducidad de la que ya se avisó 60 días antes) y `new_account_requested_at` (el super admin pidió una cuenta nueva). Sin tablas nuevas.
- `20270503110000_platform_redsys_improvements`: `platform_redsys_settings.last_notification_at` / `last_notification_order` / `last_notification_result` (último aviso del banco: `approved` | `denied` | `bad_signature` | `unknown_order` | `mismatch` | `no_key`) y `card_notices_enabled` (avisos al tenant del cobro automático, encendidos por defecto); `platform_redsys_orders.notified_at` (cuándo llegó el aviso del banco de ese pedido) e índice `(created_at DESC, order)`. Tabla global nueva **`platform_redsys_card_notices`** (REVOKE para el rol de la app; FK al tenant en CASCADE): un aviso por tenant, tipo (`charge_failed` primer rechazo de una cuota · `card_expiring` 30 días antes · `card_expired` hasta 60 días después) y clave (fin del periodo de la cuota, o `AAAA-MM:últimas4` de la tarjeta; único), con destinatarios, entregados y el problema si no salió. Anonimizar el tenant los borra.

### Migración desde otro programa (2026-12-04)

- `20270505100000_import_column_mappings`: tabla **`import_column_mappings`** (RLS): `importer` (`customers`, `units`, `contracts`, `sepa-mandates`, `expenses`, `leads`, `legacy-balances`, `legacy-invoices`), `headers_key` (sha256 de las cabeceras normalizadas, sin orden), `headers` (TEXT[]), `column_map` (jsonb: cabecera normalizada → campo o `__ignore`), `updated_by_user_id` (sin FK); único `(tenant_id, importer, headers_key)`. Configuración: se conserva al anonimizar y en el vaciado.
- `20270505110000_legacy_balances`: tabla **`legacy_balance_imports`** (RLS; un lote por importación de saldos: `source` —programa de origen—, recuentos y totales de deudas y saldos a favor, `credits` jsonb `[{contractId, amount}]` para deshacer, `undone_at/by`). En **`invoices`**: `kind = 'legacy_balance'` («saldo anterior»: deuda de una factura del sistema anterior que se cobra aquí; número interno `SA-<número original>`, `sequence_number = 0`, sin huella ni Veri\*Factu, una línea N1 al 0 % con el pendiente con IVA), `legacy_number`, `legacy_issue_date` (DATE), `legacy_source`, `legacy_import_id` (FK SET NULL) y `dunning_paused` (bool, false; los saldos nacen en true: sin escalado, recargo ni reintentos). Único parcial `invoices_legacy_number_unique (tenant_id, legacy_number) WHERE kind = 'legacy_balance' AND legacy_number IS NOT NULL AND status <> 'cancelled' AND deleted_at IS NULL`. Los saldos a favor no son documentos: suman a `contracts.credit_balance`.
- `20270505120000_legacy_invoices`: tablas **`legacy_invoice_batches`** (RLS; lote con `source_system`, `file_name`, recuentos) y **`legacy_invoices`** (RLS; `batch_id` CASCADE, `customer_id` CASCADE, `contract_id?` SET NULL, `source_system`, `number`, `issue_date`, `due_date?`, `concept?`, `unit_label?`, `base`, `tax_amount`, `total`, `amount_paid`, `status` `paid|pending|cancelled`, `paid_at?`, `balance_invoice_id?` → `invoices` SET NULL: el saldo creado a partir de ella; se pone a null al anular ese saldo). Único `(tenant_id, source_system, number)`. Solo consulta: ningún proceso de cobro, fiscal ni informe la lee. Anonimizar conserva número, fechas e importes y vacía concepto y trastero; el vaciado de datos de prueba la borra.
- **Regla `RECEIVABLE_KIND`** (`apps/api/src/common/invoice-kinds.ts`, `{ in: ['invoice', 'legacy_balance'] }`): toda consulta de **deuda o cobro** (Deudores, Cobros del mes, aging, «Hoy», estado de cuenta, expedientes, escalado, remesas SEPA, planes de pago, portal, liquidación del propietario, «Cobrado» del Resumen y Analítica, efectivo del 347) usa `RECEIVABLE_KIND`; toda consulta de **facturación** (libros de IVA, 303, facturas del 347, Veri\*Factu, Holded, «Facturado», cuenta de resultados, recurrente, cierre del mes) sigue con `kind: 'invoice'`. Un uso nuevo de `kind: 'invoice'` tiene que decidir a cuál de los dos pertenece.

### Catálogo y precios del panel admin: arreglos (2026-12-04)

- `20270506100000_catalog_pricing`: en **`tenant_subscriptions`**, `plan_price_monthly` / `plan_price_yearly` (precio del plan **congelado** en la suscripción; el catálogo solo se usa al crearla o al cambiar de plan), `extra_unit_price` (precio del trastero de más del Basic, congelado igual: lo toman la fila «Trasteros de más», su línea de Stripe, la deuda y el MRR), `coupon_id` (FK SET NULL, índice), `coupon_redemption_id`, `coupon_months` (null = siempre), `coupon_starts_at` y `coupon_assigned_at` (**cupón asignado**: lo conserva aunque el cupón se desactive o caduque). `tenant_subscription_payments.coupon_id`. Disparador `tenant_subscriptions_freeze_plan_price` (BEFORE INSERT / UPDATE OF `plan_id`, `billing_cycle`): congela los precios al crear y al cambiar de plan y pasa a mensual un anual sin precio anual o de plan por trastero. Índice único `platform_coupon_redemptions_coupon_tenant_key` (un canje por cupón y tenant; `platform_coupons.used_count` = tenants).
- `20270506110000_catalog_plans`: `subscription_plans.description` y `seeded_features` (TEXT[]: las funciones que sembró el código; el bootstrap solo añade las nuevas, sin quitar lo editado).
- `20270506120000_addon_debts_and_charge_dates`: `tenant_subscription_addons.cancelled_at` (extra cancelado con meses sin pagar: la fila se queda suspendida con su deuda, congelada en `suspended_at`, hasta cobrarla o condonarla).
- `20270506130000_payment_application_fee_refunded`: `payments.application_fee_refunded` (DECIMAL(12,2), comisión de Stripe Connect devuelta en reembolsos) e índice `payments_stripe_account_id_idx`.
- `20270506140000_quote_offer_snapshot`: `platform_quote_offers.snapshot` (jsonb: precios del plan y de los extras, cupón con su duración, desglose y lo que tenía el tenant al enviarla); estados nuevos `expired` y `superseded`; índice `(lead_id, status)`.
- **Regla**: el importe de una cuota sale siempre de `computeSubscriptionCharge` (`@storageos/shared`), con el precio congelado de la suscripción y su cupón asignado; ninguna vía (deuda, remesa, TPV, pago a mano, simulador, Stripe, MRR) calcula la cuota por su cuenta.

### Catálogo y precios del panel admin: mejoras (2026-12-04)

- `20270507100000_catalog_price_changes`: tablas globales (REVOKE para el rol de la app) **`platform_price_changes`** (cambio de precio programado de un plan o un extra: precio nuevo mensual y anual, Price de Stripe, `effective_date`, estado `scheduled` | `applied` | `cancelled`, nota y quién; índice único parcial: uno programado por plan o extra) y **`platform_price_change_targets`** (cada cuenta afectada, fijada al programarlo: precio de antes, ciclo, forma de cobro, si va por Stripe, estado del aviso y del resultado, error de Stripe; guarda `tenant_id` sin datos personales y se conserva al anonimizar).
- `20270507110000_addon_billing_channel`: en **`tenant_subscription_addons`**, `cancel_at` (baja programada al final del mes pagado; mientras no llega, el extra sigue activo y no se cobra ningún mes que empiece desde ese día), `reminder_1_at`, `reminder_2_at` y `reminders_for` (recordatorios del escalado de un extra que se cobra aparte y la deuda a la que se refieren). En **`platform_redsys_orders`**, `tenant_addon_id` (FK SET NULL), `addon_due_at` y `addon_name` (pago de un extra con el TPV de la plataforma, en una orden aparte de la de la cuota).
- `20270507120000_coupon_offer_improvements`: en **`platform_quote_offers`**, `invalid_reason` / `invalid_at` (la propuesta ya no se puede aceptar y por qué), `invalid_notified_at` y `changed_notified_at` (avisos enviados una vez); índices `(status, expires_at)` y `tenant_subscription_payments (coupon_id, created_at)`. `platform_coupon_redemptions.source` admite `admin`, `self`, `offer`, `manual` y `stripe`.
- `20270507130000_scheduled_plan_change`: en **`tenant_subscriptions`**, `scheduled_plan_id` (FK SET NULL), `scheduled_billing_cycle` (`monthly` | `yearly`), `scheduled_plan_at`, `scheduled_plan_coupon`, `scheduled_plan_requested_at` y `scheduled_plan_by_user_id` (bajada de plan programada al final del periodo pagado, decisión M6). Mientras está programada, las cuotas que se calculan (la definición única de la deuda, `dueInputOf`) ya usan el plan nuevo: su precio de catálogo, su ciclo, sin los extras que incluye o no admite y sin un cupón que no vale para él. Disparador `tenant_subscriptions_clear_scheduled_plan` (BEFORE UPDATE OF `plan_id`, `stripe_subscription_id`): cualquier otro cambio de plan o el paso a Stripe la borra.
- `20270508100000_sepa_mandate_tiers` (domiciliación SEPA por tramos, 2026-12-05): `subscription_addons.amount_bands` (jsonb `{addonPlans, includedPlans}`: cada tramo `{upTo, amount}`, el suplemento al mes; lo usa el extra interno «Domiciliaciones adicionales», `addon-sepa-mandates`). En **`tenant_subscriptions`**, `sepa_tiers_since` (desde cuándo se le aplican los tramos; null = cuenta anterior con su precio congelado; DEFAULT `now()` para las nuevas y el disparador `tenant_subscriptions_sepa_tiers_on_plan_change` lo pone al cambiar de plan), `sepa_tier_bands` (tramos congelados al empezar), `sepa_mandates_count` / `sepa_mandates_counted_at` (último recuento de mandatos activos y cobrables) y `sepa_tier_notices` (avisos al 90 % ya enviados, uno por tramo). `platform_price_changes.sepa_bands` y el tipo `sepa_tiers` (empezar a aplicar los tramos a las cuentas actuales con aviso). El suplemento va en la fila del extra interno (cantidad 1, precio = suplemento), con la cuota por cualquier vía y sin cupón.
- `20270509130000_banner_dismissals_admin_notification_reads` (revisión de Comunicación, 2026-12-05): `platform_banners.content_updated_at` (último cambio del texto, el nivel o el enlace, o «volver a enseñarlo»; relleno con `updated_at`). Tabla **`platform_banner_dismissals`** (RLS por `tenant_id`; banner, usuario y fecha del cierre; PK `(banner_id, user_id)`, FK en cascada a banner, usuario y tenant): un cierre vale mientras `dismissed_at >= content_updated_at`. Tabla global **`super_admin_notification_reads`** (REVOKE; PK `(notification_id, super_admin_id)`, en cascada): lo leído de las notificaciones del super admin por persona; la migración copia el `read_at` anterior a todos los que podían verla. `super_admin_notifications.read_at` queda sin uso. Las notificaciones del super admin se borran a los 180 días. Los banners guardados con el estado `active` (antes, estado del tenant) pasan a `active` + `past_due` + `read_only` (situaciones de `tenantMetricsState`), para que lleguen a los mismos tenants.
- `20270510130000_banner_stats_service_status` (mejoras de Comunicación, 2026-12-07): en **`platform_banners`**, `source` (`manual` | `service_status`, por defecto `manual`) y `service_incident_id` (FK a `platform_service_incidents`, SET NULL, único: un banner por incidencia). En **`platform_service_status`**, `show_banner` (por defecto `true`: con «degradado» o «incidencia» sale también un banner). Tabla **`platform_banner_views`** (RLS por `tenant_id`; PK `(banner_id, user_id)`, FK en cascada a banner, usuario y tenant): `first_seen_at`, `last_seen_at`, `first_clicked_at`, `last_clicked_at`, `clicks` (vuelve a 1 con el primer clic tras un cambio del texto). Las cifras del panel cuentan las filas con `last_seen_at`/`last_clicked_at >= content_updated_at`.

### Casos de éxito de trasteros.pro (2026-12-08)

- `20270512100000_success_stories`: tablas globales (REVOKE para el rol de la app) **`platform_success_stories`** (`slug` único, `name`, `location`, `units_count`, `summary`, `website_url`, `logo_key`/`logo_alt`, `cover_image_key`/`cover_image_alt`, `og_image_key` —imágenes en el bucket público, `platform/success-stories/<id>/…`—, `highlights` jsonb `[{value, label}]` (hasta 4), `blocks` jsonb en su orden `[{key, enabled, title, challenge, solution, result, images: [{key, alt, caption}], metric: {value, label}|null, featureSlug, timeRows: [{task, beforeMinutes, nowMinutes}]}]` (claves `centro`, `reservas`, `accesos`, `facturas`, `impagos`, `ocupacion`, `tiempo`; la tabla de tiempos solo en `tiempo`), `seo_title`, `seo_description`, `is_published` y `published_at` (se fija la primera vez); índice `(is_published, published_at DESC)`) y **`platform_success_story_slug_redirects`** (`old_slug` único → `target_id`, en cascada). La migración siembra el caso `guardalobox` (GUÁRDALO) en borrador, con los 7 bloques activos y huecos `[cifra]`. `platform_leads.source` y `platform_contact_messages.kind` admiten `success_story`.
- `20270513100000_success_stories_metrics` (PR 2): en **`platform_success_stories`**, `tenant_id` (FK a `tenants`, SET NULL; centro del que salen las cifras calculadas), `featured_on_home` (índice único parcial `platform_success_stories_one_featured`: un caso a la vez en la portada), `computed_metrics` (jsonb `{tenantId, calculatedAt, values: [{key, value, base}]}`, solo agregados) y `metrics_as_of` (DATE, fecha de los datos de las cifras calculadas publicadas). Las cifras guardadas en `highlights` y en `blocks[].metric` admiten `source` (clave de la cifra calculada). Tabla global nueva **`platform_success_story_stats`** (REVOKE; `story_id` en cascada, `day`, `visits`, `demo_clicks`, `trial_clicks`, `website_clicks`; único `(story_id, day)`), sin datos de quien visita.

### Correos automáticos: interruptores por tipo (`20270514100000_lifecycle_emails_review`)

`platform_alert_settings` += `send_trial_ended`, `send_free_plan`, `send_suspension`, `send_unverified`, `send_extra_trial` (todos `true`; `send_trial_ended` toma el valor de `send_trial_reminders`). `send_past_due` ya no se usa (el aviso de pago pendiente de la cuota lo manda Recordatorios de impago). `tenant_lifecycle_emails.type` lleva ahora la fecha en los avisos por episodio: `trial_t7|t3|t1:<día en que acaba>` y `trial_ended:<día>`. Datos: `{importe} al mes` pasa a `{importe}` en los textos propios y el texto propio de `past_due` pasa a `platform_dunning_settings.templates.reminder_1` si ese no tenía el suyo.

### Avisos al equipo y Telegram (2026-12-10)

- `20270516100000_user_notification_prefs`: `users.notification_prefs` (jsonb por canal y grupo, `{push: {...}, telegram: {...}}`; vacío = valores por defecto).
- `20270517100000_telegram_alerts`: `tenants.telegram_enabled` (apagado) y `telegram_detail` (encendido); tabla global **`platform_telegram_settings`** (REVOKE; token del bot cifrado, usuario, secreto y último error del webhook); tabla **`telegram_chats`** (RLS; `user_id` nulo = grupo del equipo, uno por negocio; único por negocio y usuario y por negocio y chat; `prefs` del grupo). Anonimizar un tenant borra sus chats.

## Arreglos de Plataforma (2026-12-10)

Migraciones `20270518110000_platform_blog_fixes`, `20270518120000_platform_legal_fixes` y `20270518130000_email_outbound_fixes`.

- `platform_blog_posts.content_updated_at`: última vez que cambió lo que se lee (título, entradilla, texto o portada).
- `platform_contact_messages.marketing_consent_at`: cuándo marcó «quiero recibir novedades».
- `platform_legal_versions` += `withdrawn_at`, `notice_sent_at`, `notice_recipients`, `notice_error`.
- `platform_email_logs.via_fallback` y `communications.via_fallback`: salió por el proveedor de respaldo.
- `platform_email_settings` es un solo registro (índice único `platform_email_settings_singleton`).

## Mejoras de Plataforma y avisos (2026-12-10)

Migraciones `20270519100000_push_device_user_agent`, `20270519110000_email_provider_retry`, `20270519130000_platform_blog_versions` y `20270519140000_platform_contact_spam`.

- `push_subscriptions.user_agent`: para nombrar cada dispositivo.
- `platform_email_logs.auto_retried_at`, `communications.auto_retried_at` y `retry_provider`: reenvío automático por el otro proveedor.
- `platform_blog_post_versions` (global, `REVOKE`): cómo estaba cada entrada antes de cada guardado (30 por entrada).
- `platform_contact_messages.spam_reason`: motivo por el que se aparta como spam (no avisa ni entra en Leads, y se puede recuperar).

## Asistente IA, IA de WhatsApp y Alertas al admin: arreglos (2026-12-10)

- `20270520100000_ai_limits_cost`: los cinco límites de `platform_ai_settings` admiten NULL (sin tope; 0 = bloqueado). `ai_usage_events` y `platform_ai_usage_events` += `cache_write_tokens` y `cache_read_tokens` (van dentro de `input_tokens`).
- `20270520110000_whatsapp_ai_fixes`: `platform_whatsapp_ai_settings` es un solo registro, `monthly_reply_limit` admite NULL y guarda el estado de la IA (`last_ok_at`, `last_error_at`, `last_error`, `failing_since`, `failure_count`, `failure_notified_at`). `tenants.whatsapp_ai_mode` y `whatsapp_ai_monthly_limit` (copiados de `tenant_whatsapp_settings`, cuyas `ai_mode` y `ai_monthly_limit` quedan sin uso). `tenant_whatsapp_settings` += `ai_no_ai_notified_month`, `ai_near_limit_notified_month`, `own_ai_failing_since`. `whatsapp_conversations` += `ai_calls_count`, `ai_calls_since`, `ai_pending_since`.
- `20270520120000_alerts_fixes`: `platform_alert_settings` es un solo registro. Tabla global **`platform_chat_retries`** (REVOKE): avisos por Telegram o Slack que se vuelven a intentar.

## Asistente IA, IA de WhatsApp y Alertas al admin: mejoras (2026-12-10)

- `20270521100000_ai_cost_cap_models`: `platform_ai_settings` += `monthly_cost_cap_usd` (NULL = sin tope), `portal_model`, `draft_model`.
- `20270521110000_whatsapp_ai_improvements`: `platform_whatsapp_ai_settings` += proveedor de respaldo y su estado (`backup_*`), `max_output_tokens`, `model_prices` (jsonb) y `limit_alerts_enabled`; `tenant_whatsapp_settings` += `ai_last_error`, `ai_last_error_at`.
- `20270521120000_admin_alerts_improvements`: `platform_alert_settings` += `channels_off` (jsonb), `quiet_*`, `reminder_hours`, `resolved_notices_enabled`, `business_instant_*`; `platform_alert_logs` += `target`, `author_name`. Tablas globales con `REVOKE`: `platform_alert_incidents` (problemas abiertos), `platform_alert_held` (en espera por silencio), `platform_alert_snapshots` (foto de cada aviso periódico) y `platform_ai_health` (estado de la IA del asistente).
- `20270521130000_single_usd_eur_rate`: quita `platform_whatsapp_ai_settings.usd_eur_rate`; el cambio dólar-euro es solo `platform_finance_settings.usd_eur_rate`.

## Paquetes de respuestas de IA (2026-12-11)

- `20270522100000_ai_reply_packs`: `subscription_addons` += `grants_whatsapp_replies` y `grants_web_chat_replies` (respuestas al mes que suma cada unidad del extra a la IA de WhatsApp y al chat con IA de la web; como `grants_ai_queries`). `platform_whatsapp_ai_settings` += `plan_limits` (jsonb `{ "<slug>": n }`, respuestas al mes por plan; un plan que no esté usa `monthly_reply_limit`).
- Límite efectivo de cada IA = (el propio del tenant, o el de su plan, o el general) + lo que suman sus extras con `suspended_at` nulo × `quantity`. NULL = sin tope (los paquetes no cambian nada); 0 = bloqueado salvo lo comprado. Se calcula en un solo sitio por IA: `effectiveAiMonthlyLimit` (shared) con `common/ai-reply-packs.ts`, desde `WhatsappAiLimitsService` (WhatsApp) y `AiQuotaService` (asistente y chat de la web).
- Extras de serie nuevos (los crea el arranque): `addon-whatsapp-replies` y `addon-web-chat-replies` (500 respuestas, 15 €, sin función propia).

## Seguridad, Registro de acciones e Impersonaciones (2026-12-11)

- `20270523100000_security_events_coverage`: `security_event_type` += `portal_login_failed`, `two_factor_failed`, `session_recovered`, `api_key_invalid`; índice `security_events (ip_address, occurred_at DESC)`; las IP de `security_blocks` pasan a su forma canónica.
- `20270523110000_super_admin_audit_fixes`: `super_admin_audit_logs` += `actor_name`, `actor_email` (copia del autor). `tenants` += `cancel_scheduled_billing_mode`, `retention_playbook_at` (ninguna regla lee ya del registro). `super_admins` += `two_factor_failed_count`, `two_factor_failed_since`. Borra los textos personales del registro de los tenants ya anonimizados.
- `20270523120000_impersonation_owner_notice`: `impersonation_logs` += `owner_notice_status` (`pending`|`sent`|`failed`|`recent`; nulo = no tocaba avisar) y `owner_notice_at`.

## Seguridad y avisos de cuenta: mejoras (2026-12-11)

- `20270524100000_security_block_history`: `security_blocks.source` (`manual`|`auto`); `platform_security_settings` += `auto_block_enabled` (false), `auto_block_threshold` (30), `auto_block_hours` (24). Tabla global **`security_block_history`** (REVOKE): cada bloqueo con motivo, autor y cómo terminó (`removed`|`expired`|`replaced`); se rellena con los que ya había, se borra pasados `RETENTION_SUPER_ADMIN_AUDIT_DAYS` desde que termina y anonimizar un negocio borra sus emails.
- `20270524110000_account_notices`: tabla global **`super_admin_known_devices`** (REVOKE): IP (en IPv6, la red /64) y navegador y sistema desde los que ha entrado cada super admin. `super_admins.delicate_action_notices` (false).

## Super admins, Sistema y colas, Estado del servicio y Webhooks (2026-12-11)

- `20270525100000_super_admin_invitations`: `super_admins.invited_at` (no nulo = invitación sin aceptar, con `is_active` false). Pasa a pendientes las cuentas invitadas que nunca se han usado.
- `20270525110000_cron_run_results`: `cron_heartbeats` += `processes`, `time_zone`, `period_seconds`, `last_finished_at`, `last_success_at`, `last_error_at`, `last_error`, `last_duration_ms`, `consecutive_failures`, `missed_at`.
- `20270525120000_service_status_one_open`: una sola fila en `platform_service_status` y una sola incidencia abierta (índices únicos solo en SQL: `platform_service_status_single_row`, `platform_service_incidents_one_open`).
- `20270525130000_webhooks_review`: índices en `webhook_deliveries` (`created_at`; `status, created_at`; y el parcial de entregas correctas, solo en SQL); `webhooks` += `previous_secret`, `previous_secret_expires_at`; `processed_stripe_events` y `processed_gocardless_events` += `completed_at` (nulo = a medias, el reintento vuelve a entrar). Tabla global **`platform_webhook_cleanup_runs`** (REVOKE): cada limpieza de envíos, cuánto borró y si falló.

### Gateway de accesos (2026-12-17)

El equipo de cada centro que habla con las controladoras de las puertas. Tres tablas con RLS:

- `gateways`: uno por local (`facility_id` único). `connection_mode` (`raspberry`, `vpn`, `public_ip`; lo elige el super admin), `public_key` (Ed25519; null = sin equipo), código de alta (solo su hash, con caducidad y fecha de uso), `version`, `health` y `last_seen_at`.
- `access_controllers`: controladora de un gateway. Fabricante, dirección en la red del local, usuario, contraseña cifrada, modelo, n.º de serie, si contesta y `event_cursor` (hasta dónde se ha leído su historial).
- `access_orders`: lo que se le pide a una controladora. `kind` `put` | `remove` | `open` y `status` `pending` | `delivered` | `applied` | `failed` | `unconfirmed` | `expired` | `superseded`. Un índice parcial deja una sola orden viva por código. `fingerprint` resume cómo tiene que quedar (nunca lleva el PIN). Se guardan 90 días, menos la última de cada código.

Además: `access_devices.controller_id/controller_door` (una puerta de una controladora, con `provider = 'gateway'`), `access_credentials.hardware_number` (el número con el que la controladora identifica el código, desde 1000001) y `access_logs.hardware_event_ref` (único: un acceso leído dos veces se apunta una).

**De dónde salen las órdenes.** No se encolan al cambiar un código: cada vez que el gateway pregunta se compara lo que debería haber (`access_credentials`) con las últimas órdenes y se crean las que faltan. Así no se pierde ningún cambio. `access_credential_sync` guarda lo que de verdad puede haber en la puerta: la fila se crea cuando la orden sale y se borra cuando la controladora confirma que lo ha quitado.

**Ampliación (2026-12-18 → 12-22).**

- `gateways`: arquitectura, grupo de actualización, última actualización y versiones fallidas, avisos de desconexión y disco, modo rescate (`rescue_active`) y puesta en marcha (`commissioning`, `commissioned_at`).
- `access_controllers`: desfase de reloj, fecha del último inventario, dirección encontrada si cambia de IP (`found_address`) y certificado nuevo pendiente de aceptar (`cert_changed`, `cert_fingerprint`).
- `access_orders`: además de `put`, `remove` y `open`, los tipos `set_clock`, `support_restart`, `support_logs`, `support_probe`, `unlock_user` y `accept_cert`. Las del equipo entero no tienen controladora (`controller_id` nulo, `gateway_id`) y `detail` guarda el resultado.
- `access_keypad_numbers` (RLS): el número de usuario de cada código en cada local.
- `access_controller_unknown_refs` (RLS): fichas que la controladora tiene y TrasterOS no conoce.
- `gateway_maintenance_sessions` (RLS): sesiones de mantenimiento, con motivo, caducidad y claves públicas.
- `gateway_releases` y `gateway_release_files` (globales): versiones publicadas, un fichero firmado por arquitectura, porcentaje de despliegue y parada (`paused_at`, `paused_reason`).
- `gateway_support_logs` (global, sin acceso del rol de la aplicación): registros pedidos al equipo, sin secretos; se borran a los 7 días.
- `20270705100000_redsys_orders_applying`: `redsys_orders.applying_at`, `review_reason` y `review_notified_at`, y dos estados nuevos: `applying` (aprobada por el banco, aplicándose a la factura; si el proceso se corta, la retoma el reenvío de Redsys o el repaso de cobros) y `review` (lo cobrado no coincide con lo que se pidió: no se aplica y se avisa al equipo). `integrity_list()` los admite.
- `20270715100000_one_open_gateway_charge`: `payments_one_live_gateway_charge` solo cuenta los cobros en curso (`pending`, `processing`), no los confirmados.
