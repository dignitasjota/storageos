# ROADMAP

Plan de desarrollo por fases. El objetivo es llegar a un MVP funcional con el menor scope posible, y luego iterar.

## Fase 0 — Setup (1-2 días)

- [x] Inicializar monorepo con pnpm workspaces + Turborepo
- [x] Configurar TypeScript estricto, ESLint, Prettier (Husky + lint-staged pospuesto a Fase 1)
- [x] Esqueleto NestJS en `apps/api`
- [x] Esqueleto Next.js 15 en `apps/web` con Tailwind + shadcn/ui (init, sin componentes)
- [x] Paquete `packages/database` con Prisma inicializado (modelo `Tenant` mínimo y migración inicial)
- [x] `docker-compose.yml` para desarrollo: postgres, redis, minio, **mailpit** (en vez de mailhog), createbuckets
- [x] `docker-compose.prod.yml` (placeholder, se completa en Fase 8)
- [x] `.env.example` documentado (raíz + apps + packages/database)
- [x] README con instrucciones de instalación y arranque
- [x] CI básico (GitHub Actions): lint + typecheck + build (`.github/workflows/ci.yml`)

## Fase 1 — Fundamentos multi-tenant (MVP core, 1-2 semanas)

Subdividida en sub-fases 1A–1F para facilitar revisiones intermedias.

### 1A — Schema completo + RLS + seeds ✅

- [x] Schema Prisma: `tenants`, `users`, `subscription_plans`, `tenant_subscriptions`, `audit_logs` + enums (`TenantStatus`, `UserRole`, `SubscriptionStatus`)
- [x] Función SQL `uuid_generate_v7()` (UUID v7 timestamp-ordered)
- [x] Rol Postgres `storageos_app` restringido sin `BYPASSRLS`
- [x] Row-Level Security policies (`tenants`, `users`, `tenant_subscriptions`, `audit_logs`)
- [x] Prisma client con helper `withTenantContext` (`set_config('app.current_tenant')`)
- [x] Seed dev idempotente (3 planes + tenant demo + owner + audit logs); credenciales por env
- [x] Tests Vitest (11/11): uuid_v7, RLS, seed
- [x] Husky + lint-staged

### 1B — Auth backend ✅

- [x] Tabla `sessions` con RLS (refresh tokens opacos + rotacion + reuso paranoid)
- [x] Schemas Zod compartidos en `@storageos/shared/auth` (Register, Login + DTOs)
- [x] `PrismaService` (`storageos_app`, RLS) + `PrismaAdminService` (`storageos`, bypass)
- [x] AsyncLocalStorage para tenant context por request
- [x] `TokensService`: access JWT HS256 + refresh opaco argon2id
- [x] `SessionsService`: create, rotate (3 tx separadas), revoke, revokeAllForUser; deteccion de reuso paranoid
- [x] `AuthService` con 6 flujos: register, login, refresh, logout, logout-all, me
- [x] `AuthController` + `JwtStrategy` (passport-jwt) + `@Public()` + `@CurrentUser()` + `JwtAuthGuard` global
- [x] Throttler diferenciado: 5/min login, 3/h register, 30/min refresh, 60/min default
- [x] Audit logs: auth.register, login.success/failed, refresh, logout, logout_all
- [x] Tests unit (19/19) + e2e Supertest (29/29)
- [x] `docs/API.md` documentado

### 1C — Frontend publico y layout autenticado ✅

- [x] Paginas publicas: landing, `/login`, `/register` (route groups `(public)` y `(app)`)
- [x] Layout de panel autenticado con `shadcn/sidebar` oficial + header (FacilitySwitcher placeholder, UserMenu, ThemeToggle, TrialBanner)
- [x] Componentes UI base instalados (button, input, label, form, card, dropdown-menu, sheet, sidebar, separator, skeleton, avatar, badge, alert, sonner, checkbox, tooltip)
- [x] Auth client con TanStack Query: store Zustand (access en memoria), fetcher con refresh transparente + cola de requests, hooks (useMe, useLogin, useRegister, useLogout, useLogoutAll)
- [x] `AuthBootstrap` que recupera el access token desde la cookie al cargar `/dashboard`
- [x] `middleware.ts` que redirige rutas autenticadas a `/login?next=...` sin cookie
- [x] react-hook-form + `zodResolver` con los schemas compartidos en `@storageos/shared/auth`
- [x] next-intl (locale `es-ES`, sin prefijo de URL) + next-themes (light/dark/system)
- [x] Fuente Geist + paleta neutral con accent azul
- [x] Dashboard placeholder con datos reales de `/auth/me`

### 1D — Verificacion email + password recovery ✅

- [x] Tabla `email_verification_tokens` (RLS) + `password_reset_tokens` (RLS) + `users.email_verified_at`
- [x] EmailService con nodemailer (Mailpit en dev) + plantillas React Email (verificacion y reset)
- [x] Endpoints: `POST /auth/verify-email`, `POST /auth/resend-verification`, `POST /auth/password/forgot`, `POST /auth/password/reset`
- [x] `register` no emite tokens; envia email de verificacion y devuelve `requiresEmailVerification: true`
- [x] Login bloqueado con 403 + `code: email_not_verified` hasta verificar
- [x] Reset de password revoca **todas** las sesiones del usuario
- [x] Filter de excepciones propaga el campo `code` para distinguir sub-tipos de 403
- [x] Tests e2e con Mailpit API (37/37 verdes)
- [x] Frontend: paginas `/verify-email-sent`, `/verify-email/[token]`, `/forgot-password`, `/forgot-password-sent`, `/reset-password/[token]`

### 1E — User management + invitaciones + audit logs ✅

- [x] Tabla `invitations` con RLS + indice unico parcial para invitaciones pendientes
- [x] Schemas Zod en `@storageos/shared/users` (Invite, UpdateUser, UpdateProfile, ChangePassword, AcceptInvitation)
- [x] `RolesGuard` con decorador `@Roles(...)` (orden global: Throttler → JwtAuth → Roles)
- [x] `InvitationTokensService` con tokens opacos `<invitationId>.<secret>` + hash argon2id + atomic single-use
- [x] `InvitationsService`: list/create/revoke/resend + accept publico (resend invalida el token anterior con `revokedReason: 'replaced_by_resend'`)
- [x] React Email template `invitation-email.tsx`
- [x] Endpoints admin `/invitations` (owner/manager) + publicos `/invitations/token/:token` y `/invitations/token/:token/accept`
- [x] `UsersService` con invariantes: solo invitaciones (sin POST /users directo), unico owner, transferencia explicita, manager no puede asignar manager
- [x] Endpoints `/users` (list/detail/update/deactivate/transfer-ownership) + `/me` (PATCH perfil, POST change-password)
- [x] Change-password revoca otras sesiones y mantiene la actual
- [x] Aceptar invitacion verifica email automaticamente
- [x] Audit logs ampliados: user.invited, user.invitation_revoked, user.invitation_resent, user.invitation_accepted, user.updated, user.deactivated, user.ownership_transferred, user.password_changed
- [x] Tests e2e (50/50 verdes) cubriendo invitations, users, /me
- [x] Frontend `/settings/users` (tabla + invitar/editar/desactivar/transferir/revocar/reenviar)
- [x] Frontend `/settings/profile` con tabs (datos personales + cambio de contrasena)
- [x] Frontend publico `/invite/[token]` (aceptar invitacion -> login automatico)
- [x] Componentes shadcn adicionales: table, dialog, select, tabs

### 1F — 2FA TOTP ✅

- [x] Migracion: `users.two_factor_pending_secret`, tabla `recovery_codes` con RLS
- [x] `CryptoService` AES-256-GCM (`MASTER_ENCRYPTION_KEY`) para cifrar el TOTP secret en BD
- [x] `TotpService` (otpauth, SHA1, 6 digitos, periodo 30s, ventana ±1)
- [x] `RecoveryCodesService`: 10 codigos `XXXX-XXXX`, hashed argon2id, single-use atomico
- [x] Endpoints autenticados: `POST /auth/2fa/setup`, `/verify`, `/disable`, `/recovery-codes/regenerate`, `GET /auth/2fa/status`
- [x] Login con challenge: `/auth/login` devuelve `{ requires2fa, pendingToken }` cuando 2FA esta activado; `POST /auth/2fa/challenge` emite la sesion real
- [x] `pendingToken` JWT corto con secret independiente (`JWT_2FA_PENDING_SECRET`, TTL 5 min, purpose `2fa_pending`)
- [x] Audit logs: `auth.2fa.enabled/disabled/challenge.success/failed/recovery_codes_regenerated/recovery_code_used`
- [x] Throttle 5/min en `/auth/2fa/challenge` y `/auth/2fa/disable`
- [x] Tests e2e (9/9 verdes) cubriendo setup/verify/login challenge/recovery single-use/regenerate/disable
- [x] Frontend `/settings/security` con setup (QR + secret manual), verify, recovery codes (copiar/descargar/regenerar), disable
- [x] Frontend `/login` con paso de challenge integrado (estado en memoria, TOTP o recovery code)
- [x] **Opt-in**. El gate "must_setup_2fa" para roles owner/manager se introducira en Fase 8 / seguridad como politica de tenant

## Fase 2 — Locales, trasteros y plano ✅

- [x] Schema: `facilities`, `facility_floors`, `unit_types`, `units`, `unit_status_history` + RLS + columnas generadas `area_m2`/`volume_m3`
- [x] `unit_types` por tenant (compartidos entre facilities), `floors` opcional con default automática
- [x] API CRUD para facilities (soft delete), unit_types, units (con cursor pagination + filtros)
- [x] `POST /units/:id/change-status` con `unit_status_history` + transiciones válidas (`occupied` reservado a contratos en Fase 3)
- [x] `GET /units/:id/history` para timeline del trastero
- [x] MinIO + `@aws-sdk/client-s3` con signed URLs PUT directos: `POST /floors/:id/plan-upload-url` + `PATCH /floors/:id/plan`
- [x] `PATCH /floors/:id/units-layout` para guardar coordenadas del editor visual en `$transaction`
- [x] `GET /dashboard/occupancy` agregado por facility + por unit_type
- [x] Audit logs ampliados: `facility.created/updated/deleted`, `unit_type.*`, `floor.*`, `unit.created/updated/deleted/status_changed`
- [x] Tests e2e (10 nuevos, 69/69 totales): facilities CRUD, unit_types duplicate/deactivate, units codigo único, change-status con transiciones, dashboard agregación, plan-upload-url
- [x] Bug fix crítico en helper de tests: `env-setup.ts` no overrideaba `DATABASE_URL` cuando `packages/database/.env` ya lo había cargado como admin → RLS quedaba bypass en tests
- [x] Frontend `<DataTable>` reutilizable sobre TanStack Table v8 + shadcn Table (sorting/filtering/pagination)
- [x] Frontend `/facilities` (lista + alta) y `/facilities/[id]` con tabs (Trasteros, Plantas y plano, Tipos)
- [x] Frontend `/units` listado global con filtros (facility, status, tipo)
- [x] Frontend `/units/[id]` con stats + historial de estados
- [x] Editor visual `<PlanEditor>` con react-konva: imagen de fondo, rectángulos drag + snap a grid, guardar layout
- [x] Dashboard `/dashboard` con `<OccupancyCard>` (donut Recharts) + agregación por facility
- [x] `<FacilitySwitcher>` real en AppHeader: persiste selección en Zustand + localStorage

## Fase 3 — Inquilinos, contratos y reservas ✅

- [x] Schema: `customers` (soft delete), `customer_documents`, `contracts` (state machine), `contract_events`, `reservations` + RLS
- [x] **EXCLUDE USING gist** sobre `tstzrange` para evitar overbooking en reservations a nivel BD (extensión `btree_gist` + columna generada `time_range`)
- [x] CRUD customers con búsqueda full-text + KYC toggle + soft delete
- [x] CustomerDocuments con signed URL PUT a MinIO (PDF/PNG/JPG/WebP, máx 10 MB, tipos `id_front`/`id_back`/`proof_of_address`/`other`)
- [x] CRUD contracts con número secuencial `CT-{year}-{NNNNN}` por tenant
- [x] **State machine** contracts: `draft → active → ending → ended` + `cancel`. Cambios disparan `contract_events` y sincronizan `unit.status`
- [x] **Pricing snapshot**: precio congelado al firmar; cambios via `POST /contracts/:id/change-price` con motivo
- [x] Reservations: `pending → confirmed → converted/cancelled/expired`; convert genera contrato `draft`
- [x] `PricingService` ligero (base − descuento). Pricing rules + promotions quedan para Fase 4
- [x] `ContractPdfService` con Puppeteer headless (síncrono); PDF a MinIO + `signedPdfUrl`. Dynamic import por ESM/Jest
- [x] Audit logs: `customer.*`, `customer_document.*`, `contract.*`, `reservation.*`
- [x] Tests e2e (14 nuevos, 83/83 totales): customers, contracts state machine + invariantes, EXCLUDE constraint, convert reserva
- [x] Frontend `/customers` + `/customers/[id]` con tabs (contratos, reservas, documentos, datos)
- [x] Frontend `/contracts` + `/contracts/new` wizard 4 pasos + `/contracts/[id]` con timeline + PDF
- [x] Frontend `/reservations` con confirm/cancel/convert dialog
- [x] Plano interactivo: click sobre unit `available` muestra acciones (nuevo contrato / reservar / detalle)

## Fase 4 — Facturación y pagos ✅

- [x] Schema completo: `invoice_series`, `invoices` (con campos Verifactu: hash, previous*hash, qr_code_url, verifactu_mode, aeat*\*), `invoice_items`, `payments`, `payment_methods` (tokens cifrados AES-GCM), `dunning_actions`, `pricing_rules`, `promotions`, `data_subject_requests`, `consents` + RLS
- [x] **Verifactu ready** con `AEAT_MODE=stub` en Fase 4 (sandbox/production en Fase 8): hash SHA-256 encadenado entre facturas de la misma serie, QR AEAT generado con `qrcode`, estructura completa de envío preparada
- [x] **Numeración secuencial** atómica por serie con `prefix/year/00001`. Inmutable tras emitir
- [x] **State machine de invoices**: `draft → issued → paid/overdue/cancelled/refunded/partially_refunded` con transiciones validadas
- [x] **Invoicing custom + Stripe PaymentIntents** (no Stripe Billing managed). Patrón `PaymentGateway` interface + `StripeGateway`. Charges automáticos al cobrar invoice + webhook handler con verificación HMAC firma `Stripe-Signature`
- [x] **PaymentMethodsService** con Stripe SetupIntent + tokens cifrados con `CryptoService` (AES-256-GCM, ADR-007)
- [x] **`InvoicePdfService`** con Puppeteer + plantilla HTML inline + QR Verifactu embebido data-url + PDF a MinIO bucket `invoices`
- [x] **BullMQ + Redis** activado en mismo proceso NestJS (apps/worker separado para Fase 8). Colas: billing/dunning/payments/verifactu/email
- [x] **Cron diario `billing.generate-recurring`**: identifica contratos activos sin factura emitida para el periodo y crea drafts (no auto-issue: el admin revisa antes de emitir, para evitar errores costosos con hash Verifactu)
- [x] **PricingService extendido**: resuelve `pricing_rules` activas (scope unit/unit_type/facility/tenant + condiciones jsonb) + `promotions` con código. Snapshot del precio efectivo en cada `invoice_items.unit_price`
- [x] **DunningService** con state machine `issued → overdue` (cron diario) + calendario de acciones (+1 email recordatorio, +7 email con recargo, +14 access_block para Fase 5, +30 legal_notice manual)
- [x] **RgpdService**: exportación de datos del customer en JSON + anonimización irreversible (preserva invoices por obligación fiscal Verifactu, sustituye datos personales por `*** ANONIMIZADO ***`)
- [x] **Customer portal mínimo** con magic link in-memory: `POST /portal/login/{request,consume}`, lista de facturas + pago (UI placeholder, integración Stripe Elements en una iteración posterior)
- [x] Audit logs ampliados: `invoice.*`, `payment.*`, `payment_method.*`, `dunning.*.executed`, `rgpd.*`, `invoice_series.*`
- [x] Tests e2e (7 nuevos: invoice state machine, hash encadenado, mark-paid parcial/total, refund, series unique, portal magic link)
- [x] Frontend `/invoices` + `/invoices/[id]` con timeline, acciones según estado, PDF generate/download, visor QR Verifactu
- [x] Frontend `/payments` listado global
- [x] Frontend `/settings/billing` con CRUD de series de facturación
- [x] Frontend público `/portal/login` + `/portal/consume` con lista de facturas del cliente
- [x] Dashboard con `<BillingMetricsCard>`: MRR, pendiente de cobro, vencidas, cobrado este mes

## Fase 5 — Comunicaciones y CRM básico ✅

- [x] Schema: `leads`, `communications` (outbox), `message_templates`, `automation_rules`, `automation_runs` + RLS
- [x] `EmailProvider` abstracto (`smtp` para Mailpit en dev, `resend` para producción) seleccionado por env `EMAIL_PROVIDER`
- [x] Templating engine Handlebars con whitelist de variables por trigger (defensa contra fugas)
- [x] Plantillas built-in (welcome, contract_signed, contract_ending_soon, invoice_issued, invoice_overdue, reservation_confirmed, lead_thanks) seedables vía `MessageTemplatesService.seedBuiltins(tenantId)`
- [x] `CommunicationsService` con outbox pattern: persistencia BD antes de encolar, BullMQ con backoff exponencial, estados pending → processing → sent/failed, retry manual
- [x] `WhatsAppProvider` abstracto + stub (Fase 5: log only, sin envío real). Listo para WABA en Fase 8.
- [x] Endpoints `/message-templates` (CRUD + preview), `/communications` (list + send + retry), `/automations` (CRUD)
- [x] Motor de automatizaciones con `EventEmitter2`: triggers `customer_created`, `contract_signed`, `contract_ending_soon`, `contract_ended`, `invoice_issued`, `invoice_overdue`, `invoice_paid`, `reservation_confirmed`, `lead_created`. Reglas filtran por trigger + isActive y encolan job.
- [x] Emisión de eventos de dominio desde `ContractsService.sign`, `CustomersService.create`, `LeadsService.create*` (más triggers se irán añadiendo según necesidad)
- [x] `LeadsService` con state machine `new → contacted → qualified → won|lost` + conversion atomic a customer (+ opcional reservation)
- [x] Frontend `/leads` kanban con drag-and-drop nativo HTML5, `/communications`, `/message-templates`, `/automations`
- [x] Widget público `/widget/[slug]` (iframe-friendly): Next.js layout sin auth, middleware CSP `frame-ancestors *` + `X-Frame-Options: ALLOWALL`, honeypot anti-bot, throttle 5/min/IP en `POST /public/widget/:slug/leads`
- [x] `/settings/widget` con URL pública + snippet de embed + vista previa

## Fase 6 — Operativa y reporting ✅

- [x] Schema: `tasks`, `task_comments`, `incidents`, `incident_comments`, `products`, `product_stock`, `product_sales`, `product_sale_items`, `report_runs` + RLS para todas
- [x] **Tasks** (`/tasks`): trabajo planificado con state machine `open → in_progress → done | cancelled` (con rollbacks limitados), priority `low|normal|high|urgent`, asignación a user del tenant, due date, comentarios en tabla separada
- [x] **Incidents** (`/incidents`): problemas reportados con state machine `reported → investigating → resolved|dismissed`, severity `low|medium|high|critical`, vínculos a unit/customer/contract, comentarios. Emite `domain.incident_created` con `severity ≥ high` para automations
- [x] **Products + ventas accesorios**: catálogo por tenant (`/products`), stock por facility con bloqueo de overselling, `ProductSalesService` que crea factura Verifactu inline reusando `InvoicesService.create + issue` cuando hay customer
- [x] **Analytics** (`/analytics`): 4 KPIs en endpoints separados
  - Occupancy física y económica con MRR actual vs potencial
  - Churn mensual con cohort por mes de inicio
  - Aging buckets (0-30/30-60/60-90/+90) sobre facturas pendientes
  - Leads funnel (new/contacted/qualified/won/lost) con tasas de conversión y breakdown por source
- [x] **Reports** (`/reports`): Registry de `ReportGenerator` (invoices_period, contracts_active, aging_at_date). PDF con Puppeteer + Excel con exceljs server-side. Cola BullMQ `reports` con worker async, tabla `report_runs` con polling. Subida a MinIO bucket `storageos-reports` con TTL 7 días
- [x] Frontend: `/tasks`, `/incidents`, `/products`, `/analytics`, `/reports` + sidebar items

## Fase 7 — Control de accesos físicos ✅

- [x] Schema: `access_credentials`, `access_devices`, `access_logs` + RLS
- [x] **Credenciales** con métodos `pin` / `qr` / `rfid`, state machine `pending → active → suspended ⇄ active → revoked` (+ `expired` via fecha). PIN/QR-token hashed con argon2id; revelación solo al crear/rotar. RFID UID en claro.
- [x] **Devices** (`AccessDevice`) con API key (argon2id) para autenticación HTTP, opcional `mqttTopic`. Endpoint `/access/devices/:id/ping` para test de conectividad.
- [x] **`LockProvider` abstracto** + `StubLockProvider` (dev/test) + `MqttLockProvider` (publica comandos `<prefix>/<tenantId>/<topic>/open` en broker MQTT). Selector via env `LOCK_PROVIDER=stub|mqtt`.
- [x] **`/access/verify`** sin auth de user, autenticado por header `X-Device-Key`. Verifica credencial activa contra device, valida facility/unit/horario, registra en `access_logs` (allowed/denied\_\*/error), invoca `LockProvider.open` si allowed.
- [x] **Audit trail completo**: cada intento (exitoso, denegado, error) queda en `access_logs` con device + credential + customer + método + result + attemptedValue (sanitizado).
- [x] **Frontend** `/access` con tabs `credentials`/`devices`/`logs`. Crear/rotar credencial muestra `revealedSecret` UNA SOLA VEZ con CTA copy. Devices con regenerate API key + ping. Logs con filtros + PIN enmascarado.
- [x] **Dunning gate access_block**: hook desde `DunningProcessor` cuando `action_type='access_block'` invoca `CredentialsService.suspend(customerId)`. Cerrado en Fase 8 (`DunningService.executeAction('access_block')` → `AccessIntegrationsService.suspendForDunning`).

## Fase 8 — Super Admin, facturación SaaS y despliegue ✅

- [x] Schema `super_admins`, `support_tickets`, `support_ticket_messages`, `impersonation_logs` + RLS para tickets/messages
- [x] **Panel super admin** (auth separada con JWT purpose='superadmin' + AdminGuard): `/admin/tenants` (list/suspend/reactivate/extend-trial/impersonate), `/admin/metrics`, `/admin/support/tickets` (vista global)
- [x] **Impersonation** con audit en `impersonation_logs` (super admin abre JWT con `sub` random + `tenantId` + `superAdminId` claim + TTL 1h)
- [x] **Soporte de tickets**: tenant crea/lista en `/support/tickets`, admin gestiona en `/admin/support/tickets`. State machine + mensajes con flag `isInternal` (notas privadas solo visibles para admin)
- [x] **Stripe Billing** SaaS (distinto del gateway de Fase 4): extensión schema con `stripe_customer_id`, `stripe_subscription_id @unique`, `cancel_at_period_end`, `stripe_price_id`. `BillingSaasService` con Stripe Checkout (`mode='subscription'`) + Customer Portal. Webhooks para `customer.subscription.{created,updated,deleted}` y `invoice.payment_succeeded/failed`. Stripe SDK 22 (`current_period_*` ahora en `items.data[0]`).
- [x] **Despliegue VPS**: `docker-compose.prod.yml` (postgres + redis + minio + api + web + migrate one-shot), Dockerfiles multi-stage para api (Chromium del sistema) y web (`output: 'standalone'`). `docs/DEPLOYMENT.md` paso a paso. Scripts `backup.sh` (pg_dump cifrado GPG + mc mirror MinIO a Backblaze B2) y `restore.sh`.
- [x] **Integraciones aplazadas rescatadas**:
  - Listener `domain.contract_signed` → `AccessIntegrationsService.onContractSigned` emite PIN + envía email `access_credential_issued_email`
  - Dunning gate: `DunningService.executeAction(access_block)` invoca `AccessIntegrationsService.suspendForDunning(customerId)`. Listener `domain.invoice_paid` reactiva credenciales suspendidas por dunning (`onlyIfReasonStartsWith: 'dunning:'`)
- [x] Frontend completo: `/admin/{login,metrics,tenants,tenants/[id],support,support/[id]}`, `/(app)/support/{,[id]}`, `/(app)/settings/saas-billing`

## Fase 9 — Hardening pre-MVP ✅ (cierre 2026-05-20)

Bloque de cinco bloqueantes anotados al cerrar Fase 8 (super admin sin 2FA, sesion del super admin en localStorage, Verifactu acoplado al stub, ausencia de seed CLI para el super admin, Resend sin instrucciones de produccion). Se cierran en sub-bloques 9A.1 a 9A.8 sin tocar funcionalidad de negocio: solo seguridad y separacion de responsabilidades.

- [x] **9A.1 — Seed CLI super admin** (`packages/database/prisma/seed-superadmin.ts`): CLI idempotente con flags `--email --password --name --role [superadmin|support] --reset-password`. Sin `--reset-password` preserva el password si el admin ya existe; con la flag lo rota.
- [x] **9A.2 — Schema + migracion 2FA + sessions**: nuevas tablas `super_admin_sessions` (refresh `<sessionId>.<secret>` hashed argon2id, rotacion, `revoked_at/revoked_reason/replaced_by_session_id`) y `super_admin_recovery_codes` (codigos hashed argon2id, `used_at`). En `super_admins` se anaden `two_factor_secret`, `two_factor_pending_secret`, `two_factor_enabled`, `two_factor_enrolled_at`.
- [x] **9A.3 — `SuperAdminTwoFactorService` + 9 endpoints**: `GET /admin/auth/2fa/status`, `POST /admin/auth/2fa/{setup,verify,disable,recovery-codes/regenerate,challenge}` + login en dos pasos (cuando 2FA esta activo `/admin/auth/login` devuelve `{requires2fa, pendingToken}` y NO emite cookie). Secret TOTP cifrado AES-256-GCM con `MASTER_ENCRYPTION_KEY`. `pendingToken` JWT con secret `JWT_2FA_PENDING_SECRET` y `purpose='superadmin-2fa-pending'`. Reusa `TotpService` ya existente para tenants (un solo motor TOTP en el codigo).
- [x] **9A.4 — Refresh cookie httpOnly + paranoid reuse**: `super_admin_refresh` con `httpOnly`, `secure` (segun `COOKIE_SECURE`), `sameSite=strict`, `path=/admin`. `POST /admin/auth/refresh` rota la cookie en cada llamada; el reuso de un refresh ya rotado/expirado revoca TODAS las sesiones del admin. `POST /admin/auth/logout` revoca la sesion actual; `POST /admin/auth/logout-all` todas. TTL configurable via `SUPER_ADMIN_REFRESH_TTL_SECONDS` (default 7d).
- [x] **9A.5 — `AeatClient` abstracto + Stub + Real skeleton**: `apps/api/src/modules/billing/aeat-client/` con `AeatClient` abstract + `StubAeatClient` (devuelve `{ok:true, mode:'stub'}`) + `RealAeatClient` skeleton (lanza `not_implemented` hasta certificacion AEAT). Factory en `BillingModule` selecciona implementacion segun `AEAT_MODE=stub|sandbox|production`. Cambio a sandbox/production no toca codigo de negocio.
- [x] **9A.6 — Frontend admin 2FA**: `/admin/login` con paso `requires2fa` que muestra input de codigo TOTP/recovery + envia `POST /admin/auth/2fa/challenge`. Nueva ruta `/admin/security` con QR de setup, verify, disable (pide password) y regenerate de recovery codes. Cliente admin (`lib/admin/api.ts`) usa refresh transparente cookie-based + store Zustand para el access JWT en memoria.
- [x] **9A.7 — Resend en produccion**: documentacion en `docs/DEPLOYMENT.md` para activar `EMAIL_PROVIDER=resend`, alta de dominio en Resend, registros DKIM/SPF/DMARC, generacion de API key con scope minimo.
- [x] **9A.8 — Tests e2e + docs**:
  - `apps/api/test/super-admin-2fa.e2e-spec.ts`: login (con y sin 2FA), setup + verify + challenge, recovery codes single-use, refresh cookie + paranoid reuse, disable, regenerate.
  - `packages/database/tests/seed-superadmin.test.ts` (Vitest): seed idempotente + `--reset-password` + `--role`.
  - Actualizacion de `docs/ROADMAP.md`, `CLAUDE.md`, `README.md`.

**MVP COMPLETO Y LISTO PARA VENDER.** Tras Fase 9 quedan cerrados los cinco bloqueantes operativos detectados al cierre de Fase 8.

## Fase 10 — Veri\*Factu real ✅ (cierre 2026-05-20)

Cliente AEAT real para Veri*Factu (RD 1007/2023, vigente desde 2026-07-01). Sin Veri*Factu real las facturas no son legalmente válidas a partir de esa fecha, por lo que esta fase es la última pieza bloqueante antes de cobrar a un cliente español.

- [x] **10A.1 — Schema `tenant_aeat_credentials` + cifrado cert**: tabla con `cert_p12_encrypted` (Bytes), `cert_password_encrypted`, metadata (CN, NIF, issuer, valid_from, valid_to, environment), RLS por tenant. `TenantAeatCredentialsService` parsea PKCS#12 con `node-forge`, valida NIF + vigencia, cifra con `CryptoService` (AES-256-GCM). Endpoints `POST/GET/DELETE /billing/aeat-credentials/me` con multipart (límite 50KB). 9/9 tests e2e.
- [x] **10A.2 — XML builder Veri\*Factu `RegistroAlta`**: `VerifactuXmlBuilder.buildRegistroAlta(args)` conforme al XSD oficial. SOAP envelope completo con `Cabecera/ObligadoEmision`, `RegistroAlta` (IDFactura, NIFs, Desglose con IVA, Encadenamiento con `PrimerRegistro` o `RegistroAnterior`, `SistemaInformatico` configurable via env, `TipoHuella=01` + `Huella` SHA-256 mayúsculas). Helpers `formatSpanishDate` (DD-MM-YYYY), `formatTimestampWithMadridTimezone` (CET/CEST automático), `escapeXml`. 9/9 tests unit.
- [x] **10A.3 — Cliente HTTP real con mTLS**: `RealAeatClient.sendInvoice` carga cert del tenant, extrae PEM (cert + intermedios + privateKey), construye XML, POST a `AEAT_SANDBOX_ENDPOINT`/`AEAT_PRODUCTION_ENDPOINT` con `https.Agent` mTLS. Parseo SOAP con regex tolerante a namespaces (`<EstadoRegistro>`, `<CSV>`, `<CodigoErrorRegistro>`, `<DescripcionErrorRegistro>`, `<faultstring>`). Mapeo a `SendInvoiceResult`. 7/7 tests unit con `nock`.
- [x] **10A.4 — Cola BullMQ `verifactu` + retry**: `VerifactuProcessor` (concurrency 2, job `send-to-aeat`). `InvoicesService.issue` encola con `attempts: 3, backoff: exponential 60s, removeOnFail: false`. Worker reintenta solo si `result.status='error'` (técnico); `rejected` no reintenta (decisión firme AEAT). `VerifactuService.sendToAeat` devuelve `SendInvoiceResult | null` para señalizar al worker. `POST /billing/invoices/:id/resend-aeat` resetea `aeat_*` y reencola. 8/8 tests e2e.
- [x] **10A.5 — UI tenant cert + estado factura**: `/settings/billing/verifactu` con upload de PKCS#12 + password + environment, estado del cert (CN, NIF, issuer, valid_to con banner amarillo a 30 días / rojo si vencido), revoke con motivo. `<VerifactuBadge>` en `/invoices/[id]` con color por status (gris pending, verde accepted, amarillo warnings, rojo rejected/error), tooltip con `aeatSentAt` + mensaje, botón "Reenviar a AEAT" si `aeatStatus in (null, 'error', 'rejected')`, modal "Ver respuesta AEAT" con `aeatResponse` raw para diagnóstico. Sidebar item con role-gating `owner|manager`.
- [x] **10A.6 — Config AEAT_MODE + docs producción**: env `AEAT_SANDBOX_ENDPOINT`, `AEAT_PRODUCTION_ENDPOINT`, `AEAT_TIMEOUT_MS`, `AEAT_SISTEMA_NIF`, `AEAT_SISTEMA_NOMBRE`, `AEAT_SISTEMA_VERSION`, `AEAT_SISTEMA_INSTALACION`. Sección "11. Activar Veri\*Factu en producción" en `docs/DEPLOYMENT.md` (pre-requisitos del cert, upload UI, env vars, verificación, monitoreo Grafana/Loki, reenvío manual, incidencias conocidas). Diagrama de flujo + tabla de modos en `docs/ARCHITECTURE.md`.
- [x] **10A.7 — Tests e2e + ADR + cierre**: ADR `docs/adr/008-verifactu-real-client.md` (Veri\*Factu vs SII, cert por tenant vs presentador, mTLS sin XAdES, retry policy, alternativas rechazadas). Actualización de `ROADMAP.md`, `CLAUDE.md`, `README.md`, nota en vault Obsidian.

**Resultado**: el SaaS puede emitir facturas conformes a Veri\*Factu en sandbox AEAT. Activar producción requiere cambiar `AEAT_MODE=production` (sin tocar código) y que cada tenant haya subido su cert FNMT/Camerfirma/ANCERT desde `/settings/billing/verifactu`.

## Fase 11 — Compliance + observabilidad post-MVP ✅ (cierre 2026-05-20)

Cuatro brechas detectadas al cerrar Fase 10, todas hardening (no funcionalidad nueva). Se cierran en 5 sub-bloques 11A.1 a 11A.5. Detalle en ADR-044 (`docs/adr/044-compliance-observability-post-mvp.md`).

- [x] **11A.1 — `security_events` global**: nueva tabla **sin `tenant_id`** que persiste `login_failed_tenant_not_found`, `login_failed_email_not_found`, `login_failed_wrong_password` y `refresh_token_reuse` (eventos que no se pueden meter en `audit_logs` porque su `tenant_id` es `NOT NULL`). `SecurityEventsService` invocado desde `AuthService` y `SessionsService`. Endpoint `GET /admin/security-events` con filtros (`eventType`, `email`, `fromDate`, `toDate`) + cursor pagination. Página `/admin/security-events` en el panel super admin. Cron diario `0 3 * * *` que borra eventos > 90 días. 9/9 tests e2e.
- [x] **11A.2 — `tenant_aeat_credentials` histórico**: drop del UNIQUE en `tenant_id`; ahora la credencial activa se identifica por `revoked_at IS NULL`. `TenantAeatCredentialsService.upload` reescrito como `$transaction` (UPDATE actual con `revoked_reason='rotated'` + INSERT nueva). Nuevo `listHistory(tenantId)` ordenado por `uploaded_at DESC` + endpoint `GET /billing/aeat-credentials/history` (role `owner|manager`). UI colapsable en `/settings/billing/verifactu` con la lista histórica. 3/3 tests e2e.
- [x] **11A.3 — CSP `Report-Only` en panel autenticado**: cabeceras CSP en `next.config.mjs` (modo `Content-Security-Policy-Report-Only` durante 1 mes antes de enforcement). Directivas: `default-src 'self'; script-src 'self' 'unsafe-inline' https://js.stripe.com; img-src 'self' data: blob: https:; connect-src 'self' https:; frame-src 'self' https://js.stripe.com https://hooks.stripe.com; frame-ancestors 'none'; report-uri /api/csp-report;`. Endpoint `POST /api/csp-report` que loggea violaciones a Pino. **Excepción `/widget/:path*`**: el middleware mantiene `frame-ancestors *` + `X-Frame-Options: ALLOWALL` (iframe-friendly desde sites de tenants). Documentado en `docs/ARCHITECTURE.md`.
- [x] **11A.4 — Rectificativas Veri\*Factu R1-R5**: schema con enums `InvoiceType` (F1, F2, R1-R5) + `CorrectionMethod` (I/S) + columnas `invoice_type`, `rectifies_invoice_id` (FK self), `rectification_reason`, `correction_method`. `InvoicesService.rectify(originalId, args)` crea draft con items (pueden ser negativos). `VerifactuXmlBuilder` añade `<TipoRectificativa>I</TipoRectificativa>` + bloque `<FacturasRectificadas>` cuando `invoiceType` empieza por R. `RealAeatClient` carga la original via Prisma y la pasa al builder. Endpoint `POST /invoices/:id/rectify` (role `owner|manager`). UI: botón "Rectificar" + badge "Rectificativa" en `/invoices/[id]`. Tests: unit 12/12 (incluye 3 cases de rectificativas), e2e 7/7.
- [x] **11A.5 — ADR-044 + cierre**: `docs/adr/044-compliance-observability-post-mvp.md` con contexto + 4 sub-decisiones + alternativas rechazadas + trade-offs. Actualización de `ROADMAP.md`, `CLAUDE.md`, `README.md`, vault Obsidian.

**Migraciones aplicadas**: `20260529000000_phase11a_security_events`, `20260529000100_phase11a_aeat_credentials_history`, `20260529000200_phase11a_invoice_rectifications`.

**Resultado**: el MVP cierra cuatro brechas detectadas al cierre de Fase 10. Verificación verde: `pnpm -F api typecheck && pnpm -F api lint && pnpm -F web typecheck && pnpm -F web lint && pnpm -F @storageos/database test`, e2e suites 11A.1 (9/9) + 11A.2 (3/3) + 11A.4 (7/7), unit `verifactu-xml-builder` 12/12.

## Fase 12 — Hardening operacional adicional ✅ (cierre 2026-05-20)

Bloque de cuatro brechas operacionales detectadas al planificar el despliegue al primer cliente. Todas son hardening, no funcionalidad nueva. Se cierran en 5 sub-bloques 12A.1 a 12A.5 sin tocar funcionalidad de negocio. Detalle en ADR-045 (`docs/adr/045-hardening-operacional-fase12.md`).

- [x] **12A.1 — Forzar 2FA owner/manager (flag tenant)**: nueva columna `require_two_factor_for_managers` en `tenants`. Cuando está activa, el login de un user `owner`/`manager` sin 2FA devuelve `{requires2faEnrolment, enrolmentToken}` sin emitir access; el `enrolmentToken` es un JWT corto firmado con `JWT_2FA_PENDING_SECRET` y `purpose='2fa-enrolment'` (TTL 10 min). Endpoints públicos `POST /auth/2fa/enrol-required/{setup,verify}` + endpoint admin `PATCH /settings/tenant/security` (role `owner`). Frontend: página pública `/security/enrolment/[token]` con 3 pasos (setup → verify → recovery codes) + banner persistente + `beforeunload`. Switch en `/settings/security` para que el owner active/desactive la política. 9/9 tests e2e.
- [x] **12A.2 — Alertas brute-force sobre `security_events`**: `SecurityAlertsService.scanAndAlert()` con `groupBy` sobre `security_events` filtrado por ventana + `HAVING count ≥ threshold`. Dedup in-memory por `${kind}:${identifier}`. Email vía `EmailProvider` al `SECURITY_ALERT_EMAIL`. Cron `*/5 * * * *` + endpoint manual `POST /admin/security-alerts/scan` (`AdminGuard`). Env nuevas: `SECURITY_BRUTE_FORCE_THRESHOLD=5`, `SECURITY_BRUTE_FORCE_WINDOW_MINUTES=15`, `SECURITY_ALERT_EMAIL`. 7/7 tests e2e.
- [x] **12A.3 — `super_admin_audit_logs` en BD**: tabla global nueva sin `tenant_id` y sin RLS. `SuperAdminAuditService.record()` defensivo (try/catch silencioso). Integrado en `SuperAdminAuthService.login` (success/failed), `SuperAdminTwoFactorService.{verify,disable,challenge,regenerateRecoveryCodes}` (2fa._), `SuperAdminTenantsService.{suspend,reactivate,extendTrial,impersonate}` (tenant._). Endpoint `GET /admin/audit-logs` con filtros (`action`, `superAdminId`, `targetTenantId`, `fromDate`, `toDate`) + cursor. Página `/admin/audit-logs` con tabla + filtros + item sidebar con icono `ScrollText`. 10/10 tests e2e.
- [x] **12A.4 — Smoke tests Playwright E2E**: instalado `@playwright/test` + `otpauth` en `apps/web/`. Config `apps/web/playwright.config.ts` con `fullyParallel: false, workers: 1` (BD compartida). 5 specs en `apps/web/e2e/`: `onboarding.spec.ts`, `billing.spec.ts`, `rectify.spec.ts`, `admin-2fa-impersonate.spec.ts`, `widget.spec.ts`. Helpers `apps/web/e2e/helpers/`: `mailpit.ts`, `totp.ts`. **No añadido a CI** todavía (queda pendiente).
- [x] **12A.5 — ADR-045 + cierre**: `docs/adr/045-hardening-operacional-fase12.md` con contexto + 4 sub-decisiones + alternativas rechazadas + trade-offs + lecciones aprendidas. Actualización de `ROADMAP.md`, `CLAUDE.md`, `README.md`, vault Obsidian.

**Migraciones aplicadas**: `20260529010000_phase12a_force_2fa`, `20260529010100_phase12a_super_admin_audit_logs`.

**Resultado**: el MVP cierra cuatro brechas operacionales detectadas al planificar el despliegue. Verificación verde: typecheck/lint api+web, e2e suites force-2fa (9/9) + security-alerts (7/7) + super-admin-audit-logs (10/10). Total **26 nuevos tests**.

## Fase 13 — Robustez técnica pre-venta ✅ (cierre 2026-05-20)

Bloque de cuatro brechas técnicas pre-venta detectadas al planificar el despliegue al primer cliente real. Todas son hardening / robustez, no funcionalidad de negocio nueva. Se cierran en 5 sub-bloques 13A.1 a 13A.5 sin tocar funcionalidad de negocio. Detalle en ADR-046 (`docs/adr/046-robustez-tecnica-pre-venta-fase13.md`).

- [x] **13A.1 — Worker separado `apps/worker`**: nuevo paquete en el monorepo con `package.json` (name `worker`), Dockerfile multi-stage idéntico al de api (Chromium del sistema), `tsconfig.json` con `rootDir: ".."` + `jsx: react-jsx` para importar por path relativo módulos de `apps/api`. `worker.module.ts` importa Billing, Communications, Automations, Reports, Dunning, Access, SecurityEvents + infra. `main.ts` con `NestFactory.createApplicationContext` (no abre HTTP) + graceful shutdown SIGTERM/SIGINT. `docker-compose.prod.yml` añade servicio `worker`. **Tests del worker `worker-bootstrap.spec.ts` 2/2 verdes** (cierre del grafo DI + registro de las 6 colas BullMQ; antes `describe.skip`, activados al añadir `FilesModule` — ver nota en 14A.2).
- [x] **13A.2 — OpenAPI + API versioning `/v1/`**: `@nestjs/swagger ^11` + `swagger-ui-express ^5` instalados. Swagger UI en `/api/docs` gated por env `OPENAPI_ENABLED`. `app.enableVersioning({ type: VersioningType.URI, prefix: 'v', defaultVersion: '1' })`. Legacy redirect `308 Permanent Redirect` aplicado via `app.use(legacyRedirectHandler)` ANTES de `enableVersioning` (la versión clase via `consumer.apply()` no se ejecuta antes del router con versioning activo). Excepciones `VERSION_NEUTRAL`: `/health`, `/webhooks/stripe`, `/public/widget/...`. Tests e2e existentes pasan via flag `rewriteLegacyToV1: true` en `test-app.factory.ts` (rewrite in-place; nuevos directos contra `/v1/...`). Spec nuevo `api-versioning.e2e-spec.ts` 4/4.
- [x] **13A.3 — F2 (factura simplificada) + rectificativas por sustitución**:
  - **F2** (RD 1619/2012 art. 4): `invoices.customer_id` ahora nullable. `CreateInvoiceSchema` añade `invoiceType: 'F1'|'F2'`, `customerId.optional()`, `simplifiedJustification`. Validación: F1 sin customer → 400 `customer_required`; F2 > 400€ sin justification → 400 `f2_amount_limit_exceeded`; F2 > 3000€ → 400 `f2_amount_hard_limit_exceeded`. XML AEAT: F2 sin recipient emite `<FacturaSinIdentifDestinatarioArt61d>S</...>`.
  - **Sustitución** (RD 1619/2012 art. 15): `RectifyInvoiceSchema` añade `correctionMethod: 'by_differences'|'by_substitution'`. XML emite `<TipoRectificativa>S</TipoRectificativa>` + bloque `<ImporteRectificacion>` con `BaseRectificada`/`CuotaRectificada`/`CuotaRecargoRectificado` (originales de la factura rectificada).
  - UI: dialog "Nueva factura" con F1/F2 selector + justification; modal "Rectificar" con radio "por diferencias"/"por sustitución".
  - Tests: unit `verifactu-xml-builder` 17/17 + e2e `invoice-f2.e2e-spec.ts` 8/8 + e2e `invoice-rectifications.e2e-spec.ts` 10/10 (incluye sustitución).
- [x] **13A.4 — CSP enforce + Playwright CI**:
  - CSP: header `Content-Security-Policy-Report-Only` → `Content-Security-Policy` (enforce). Directivas idénticas a Fase 11A.3. `/widget/:path*` conserva `frame-ancestors *` en middleware. Endpoint `/api/csp-report` sigue activo.
  - Workflow `.github/workflows/e2e.yml` nuevo (separado de `ci.yml` principal, **no bloquea merges**): services postgres+redis+mailpit, `pnpm db:migrate:deploy && db:seed`, `playwright install chromium --with-deps`, build API + web standalone, arranque API+web en background, `pnpm -F web test:e2e`, upload `playwright-report/` como artifact (retention 7 días). Mailpit `deleteAllMessages` al inicio de cada suite (mitigación flakiness).
- [x] **13A.5 — ADR-046 + cierre**: `docs/adr/046-robustez-tecnica-pre-venta-fase13.md` con contexto + 4 sub-decisiones + alternativas rechazadas + trade-offs + lecciones aprendidas. Actualización de `ROADMAP.md`, `CLAUDE.md`, `README.md`, vault Obsidian.

**Migraciones aplicadas**: `20260529020000_phase13a_invoice_f2`.

**Resultado**: el MVP cierra cuatro brechas técnicas pre-venta. Verificación verde: typecheck/lint api+worker+web, build worker, e2e suites api-versioning (4/4) + invoice-f2 (8/8) + invoice-rectifications (10/10) + unit verifactu-xml-builder (17/17). Total **39 nuevos tests** (4 + 8 + 17 + 10).

## Fase 14 — Hardening final pre-deploy ✅ (cierre 2026-05-20)

Bloque de tres piezas que faltaban para que el SaaS sea production-ready, no solo "MVP cerrado". Todas son hardening operacional + habilitación de integraciones externas, no funcionalidad de negocio nueva. Se cierran en 4 sub-bloques 14A.1 a 14A.4. Detalle en ADR-047 (`docs/adr/047-hardening-final-pre-deploy-fase14.md`).

- [x] **14A.1 — Flag `ENABLE_WORKERS_IN_API`**: env var nueva (default `true`). En `apps/api/src/config/workers-enabled.ts` constante leída de `process.env` (no via `ConfigService` porque se consume en `@Module()` decorator). Cada Module condiciona Processors + Crons via `...(WORKERS_ENABLED_IN_API ? [...] : [])` en el array `providers`. En `apps/worker/src/main.ts` primera línea fuerza `process.env.ENABLE_WORKERS_IN_API='true'` (defense-in-depth). **Refactor**: services que combinaban `@Cron` + `@Processor` partidos en service base (lógica + cron) + wrapper `@Processor` (`BillingJobsService` + `BillingRecurringProcessor`, `DunningService` + `DunningProcessor`, etc.). `docker-compose.prod.yml` con `ENABLE_WORKERS_IN_API: 'false'` en servicio API. `docs/DEPLOYMENT.md` §12 nueva. **Test e2e `workers-flag.e2e-spec.ts` 3/3 verde (cierre 2026-06-01)**: antes `describe.skip` por un bug DI ("Nest can't resolve dependencies of the EventSubscribersLoader"); la causa era importar `Test` de `@nestjs/testing` a nivel top-level mientras `jest.isolateModulesAsync` cargaba copias frescas de `@nestjs/core`/`@nestjs/event-emitter` — el `ModuleRef` de la copia aislada no coincidía con el del injector externo. Fix: importar `Test` dentro del bloque aislado para que todo comparta el mismo registro de módulos.
- [x] **14A.2 — Tests worker con `ioredis-mock`**: `moduleNameMapper: { '^ioredis$': 'ioredis-mock' }` en `apps/worker/jest.config.js`. `jest.mock` factory no funciona en `setupFiles` (se evalúa antes que el TestRunner monte el module registry); `moduleNameMapper` es el único que funciona a nivel resolver. **Activados (cierre 2026-06-01)**: los tests del bootstrap pasan a verde (2/2) tras añadir `FilesModule` a `WorkerModule` — la única dep DI faltante era el provider global `FilesService` que `InvoicePdfService` inyecta en `BillingModule` (en el API lo aporta `AppModule` por ser `@Global()`); no hacían falta más providers que los del TODO original. La infra de mocking `ioredis-mock` no requirió cambios.
- [x] **14A.3 — API keys + webhooks salientes con HMAC**:
  - **API keys**: schema `api_keys` `(id, tenant_id, name, prefix, secret_hash, scopes JSONB, last_used_at, created_at, revoked_at)` con RLS. Token `sk_live_<tenantId>.<secret>` revealed-once; en BD `prefix` (12 chars) + `secret_hash` argon2id. `ApiKeysService.create/verify/list/revoke` + `ApiKeyGuard` (Bearer). Endpoints `/settings/api-keys`. **Scopes persistidos pero NO enforced en MVP** (informativos hasta Fase 15+). UI tab "Integraciones / API keys" en `/settings/integrations`. 6/6 e2e verde aislado.
  - **Webhooks salientes**: schemas `webhooks` `(tenant_id, url, secret_encrypted, events[], is_active, last_delivery_at)` + `webhook_deliveries` `(webhook_id, event, payload JSONB, status, http_status, error_message, attempt, delivered_at)`. Secret cifrado AES-256-GCM con `CryptoService`. `WebhooksService.dispatch(tenantId, event, payload)` busca webhooks activos donde `event = ANY(events)` y encola en cola BullMQ `webhooks`. `WebhooksProcessor` re-serializa el payload en cada attempt (JSONB de Postgres no preserva orden de claves) → calcula HMAC SHA-256 → POST con headers `X-Storageos-Signature: t=<ts>,v1=<hmac>`, `X-Storageos-Event`, `X-Storageos-Delivery`. Retry 3× exponencial 60s (`backoff: { type: 'exponential', delay: 60_000 }`). Listeners `domain.invoice_paid/issued/overdue`, `contract_signed`, `lead_created` mapeados a eventos públicos `invoice.paid/issued/overdue`, `contract.signed`, `lead.created`. UI tab "Integraciones / Webhooks" con CRUD + tabla últimos 50 deliveries con expand. 5/5 e2e verde aislado.
- [x] **14A.4 — ADR-047 + cierre**: `docs/adr/047-hardening-final-pre-deploy-fase14.md` con contexto + 3 sub-decisiones + alternativas rechazadas + trade-offs + lecciones aprendidas. Actualización de `ROADMAP.md`, `CLAUDE.md`, `README.md`, vault Obsidian.

**Migraciones aplicadas**: `20260529030000_phase14a_api_keys_webhooks`.

**Resultado**: el MVP cierra tres piezas pendientes para deploy en producción. Verificación verde: `pnpm -F api typecheck && pnpm -F api lint && pnpm -F worker typecheck && pnpm -F web typecheck && pnpm -F web lint && pnpm -F worker build`, e2e suites api-keys (6/6) + webhooks (5/5). Total **11 nuevos tests** (6 + 5).

## Fase 15 — Cierre de TODOs y operabilidad ✅ (cierre 2026-05-21)

Bloque de tres TODOs operativos anotados al cerrar Fase 14 que bloqueaban el despliegue al primer cliente real: invoices `aeat_status='pending'` huérfanas sin polling, webhooks fallidos sin retry manual desde UI, API keys con scopes informativos pero no enforced. Todas son operabilidad / habilitación, no funcionalidad de negocio nueva. Se cierran en 4 sub-bloques 15A.1 a 15A.4. Detalle en ADR-048 (`docs/adr/048-cierre-todos-operabilidad-fase15.md`).

- [x] **15A.1 — AEAT `getStatus` polling + endpoint manual**: `RealAeatClient.getStatus(args)` implementado con XML SOAP `ConsultaFactuSistemaFacturacion` (AEAT espera filtro por NIF emisor + número + fecha, no por CSV). `VerifactuXmlBuilder.buildConsultaFactu(args)` genera el envelope con `Cabecera/ObligadoEmision` + `FiltroConsulta/PeriodoImpositivo` + `IDFactura/NumSerieFactura/FechaExpedicionFactura`. Parseo SOAP con regex tolerante a namespaces idéntico al de `sendInvoice`. `VerifactuService.refreshStatus(invoiceId, tenantId)` carga la invoice `pending`, llama `getStatus`, actualiza `aeat_status` + `aeat_csv` + `aeat_response`. `VerifactuStatusPollerCron` con `@Cron('*/15 * * * *')` busca invoices con `aeat_status='pending'` y `aeat_sent_at < now() - 5min` (skip recién enviadas), hasta 50 en batch (`take: 50`) ordenadas por `aeat_sent_at ASC`. Condicionado al spread `WORKERS_ENABLED_IN_API` (Fase 14A.1) — en producción corre en el worker. Endpoint `POST /v1/billing/invoices/:id/refresh-aeat-status` (role `owner|manager`) permite consulta manual. UI: botón "Consultar AEAT" en `<VerifactuBadge>` cuando status `pending` o `error`. Tests: `real-aeat-client.spec` ampliado a 10/10 (3 cases nuevos sobre `getStatus`) + `verifactu-xml-builder.spec` ampliado a 18/18 (1 case nuevo sobre `buildConsultaFactu`).
- [x] **15A.2 — Webhooks dashboard + retry manual**: `WebhooksService.retryDelivery(args)` resetea `attempts=0`, `status='pending'`, `error_message=null` ANTES de encolar (orden importa por race con el worker — si encolas primero, el worker puede leer `attempts=3` y dropear antes del UPDATE). Validaciones: `delivery_not_found` (404) si no existe, `delivery_not_retryable` (400) si `status !== 'failed'`. Endpoint `POST /v1/settings/webhooks/:webhookId/deliveries/:deliveryId/retry` (role `owner|manager`). Página nueva `/settings/webhooks/[id]` con tabla de deliveries paginada **cursor** (no offset — `webhook_deliveries` puede crecer a 100k+ filas) + filtros (`status`, `fromDate`, `toDate`) + dialog detalle con `payload` JSON, `signature`, `httpStatus`, `responseBody`, `errorMessage`. Botón "Reintentar" sólo cuando `status='failed'`. El tab "Webhooks" de `/settings/integrations` ahora tiene un botón "Ver deliveries" por webhook que lleva a `/settings/webhooks/[id]`. Tests `webhooks.e2e` ampliado a 10/10 (5 cases nuevos sobre dashboard + retry).
- [x] **15A.3 — API keys scopes enforced**: lista whitelist de **5 scopes** en `packages/shared/src/integrations/api-keys.schema.ts` (`invoices:read`, `invoices:write`, `contracts:read`, `customers:read`, `webhooks:trigger`). Decorador `@RequireScope(scope: string)` + metadata `REQUIRE_SCOPE_KEY`. `ApiKeyGuard` lee con `Reflector.getAllAndOverride(REQUIRE_SCOPE_KEY, [handler, class])`; si la API key no tiene el scope ni el wildcard `'*'`, lanza `ForbiddenException` con `code: 'insufficient_scope'` + `details: { requiredScope }` (HttpExceptionFilter solo propaga `code` + `details` al body — usar `details`, no top-level). `ApiKeysService.create` normaliza scopes: `[]` → `['*']` (backwards-compat con Fase 14A.3); los 5 públicos completos → `['*']` (atajo); scope desconocido → 400 `invalid_scope` con `details: { invalidScope }`. Endpoint `GET /v1/integrations/whoami` con `@RequireScope('invoices:read')` como ejemplo (primer endpoint público). UI multiselect de scopes (checkboxes) en dialog "Nueva API key" con hint "(sin selección = acceso total)". Tests `api-keys.e2e` ampliado a 12/12 (6 cases nuevos sobre scopes: create con scope inválido, create con whitelist completa → wildcard, whoami con scope correcto, whoami sin scope → 403, whoami con wildcard → ok, retrocompat con keys sin scopes).
- [x] **15A.4 — ADR-048 + cierre**: `docs/adr/048-cierre-todos-operabilidad-fase15.md` con contexto + 3 sub-decisiones + alternativas rechazadas + trade-offs + lecciones aprendidas. Actualización de `ROADMAP.md`, `CLAUDE.md`, `README.md`, vault Obsidian.

**Resultado**: el MVP cierra tres TODOs operativos. Verificación verde: `pnpm -F api typecheck && pnpm -F api lint && pnpm -F web typecheck && pnpm -F web lint`, tests unit `verifactu-xml-builder.spec` 18/18 + `real-aeat-client.spec` 10/10, e2e suites `webhooks.e2e` 10/10 + `api-keys.e2e` 12/12. **Total 32 tests verdes** (10 unit + 18 unit + 10 e2e + 12 e2e — ampliación de los existentes + nuevos cases sobre `getStatus`, retry manual y scopes enforced).

## Fase 16 — Cierre de TODOs residuales + RGPD tenant ✅ (cierre 2026-06-09)

Bloque de limpieza de los TODOs que quedaban en el código tras Fase 15: dos tests en `describe.skip`, el `email_reminder` del dunning sin conectar al outbox, un endpoint SaaS con guard incorrecto, el rate-limit sin traza en `security_events`, un comentario obsoleto y la anonimización RGPD del tenant sin implementar. Sin migraciones (los enums necesarios ya existían). No se crea ADR: son cierres de deuda, no decisiones de arquitectura nuevas.

- [x] **16A.1 — Tests del worker + flag activados**: `apps/worker/test/worker-bootstrap.spec.ts` (2/2) pasa de `describe.skip` a verde añadiendo `FilesModule` (provider global `FilesService` que `InvoicePdfService` inyecta en `BillingModule`) a `WorkerModule` — única dep DI faltante, no los `ContractsModule`/`CustomersModule` que sugería el TODO antiguo. `apps/api/test/workers-flag.e2e-spec.ts` (3/3) pasa de `describe.skip` a verde importando `Test` de `@nestjs/testing` DENTRO del bloque `jest.isolateModulesAsync` (el bug "Nest can't resolve EventSubscribersLoader" venía de mezclar el `@nestjs/core` externo con el `AppModule` reimportado en aislamiento → `ModuleRef` con identidad distinta).
- [x] **16A.2 — `email_reminder` del dunning conectado al outbox**: `DunningService.executeAction('email_reminder')` ahora encola el recordatorio vía `CommunicationsService.enqueue` (plantilla `invoice_overdue_email`, trigger `invoice_overdue` con su whitelist, `source='dunning.email_reminder'`). Carga importes + customer del invoice, calcula `amountPending` y `daysOverdue`. Si la factura no tiene customer/email (F2) loguea y marca `executed` con `emailEnqueued:false` sin romper la acción. Unit spec `dunning.service.spec.ts` 3/3.
- [x] **16A.3 — Fix de seguridad `AdminGuard` en planes SaaS**: los endpoints de gestión del catálogo de planes (`GET /subscription-plans/admin` + `POST/PATCH/DELETE`) pasan del apaño `@Roles('owner')` (cualquier owner de tenant) a `@Public() @UseGuards(AdminGuard)` (super admin). `BillingSaasModule` registra `AdminGuard` + `JwtModule.register({})` para resolver su `JwtService`. `GET /subscription-plans` público (pricing) intacto. Sin impacto en frontend (solo consumía el GET público).
- [x] **16A.4 — Rate-limit en `security_events` + comentario obsoleto**: nuevo `SecurityThrottlerGuard` (extiende `ThrottlerGuard`, registrado como primer `APP_GUARD` en vez del base) que, cuando el throttler corta un endpoint sensible de auth, mapea la ruta a `login_failed_throttled` / `register_throttled` / `password_reset_throttled` y llama `SecurityEventsService.record` antes de lanzar `ThrottlerException` (los enums ya existían). Corregido el comentario obsoleto de `RealAeatClient` que marcaba `getStatus` como "TODO post-MVP" (implementado en 15A.1).
- [x] **16A.5 — Anonimización RGPD del tenant (derecho al olvido)**: `AdminTenantsService.anonymize` (antes lanzaba `Error`) + endpoint `POST /admin/tenants/:id/anonymize` (`AdminGuard`, requiere `reason`). En una `$transaction`: anonimiza todos los customers (placeholders + soft delete, preservando invoices por obligación fiscal), borra docs/payment_methods, anonimiza el staff (`users`: email único irreversible por el `@@unique([tenantId,email])`, 2FA off, `passwordHash` = hash de secreto aleatorio, `isActive=false`), revoca sesiones y marca el tenant `cancelled`+`deletedAt`+borra `billingEmail`/`taxId`. Doble rastro en `audit_logs` + `super_admin_audit_logs`. UI: botón "Anonimizar (RGPD)" en `/admin/tenants/[id]` con dialog de confirmación fuerte (teclear el `slug` para habilitar) + motivo; redirige a `/admin/tenants` al completarse. Tipo `AnonymizeTenantResultDto` en `packages/shared`. Unit spec `admin-tenants.service.spec.ts` 2/2.

**Resultado**: el código queda sin TODOs de peso ni tests en `describe.skip`; el dunning envía de verdad los recordatorios de pago y el flujo RGPD a nivel tenant está completo de punta a punta. Verificación verde: `pnpm -F api typecheck && pnpm -F api lint && pnpm -F web typecheck && pnpm -F web lint && pnpm -F @storageos/shared build`, suite unit API 52/52 (incluye `dunning.service.spec` 3/3 + `admin-tenants.service.spec` 2/2) + worker 2/2 + e2e `workers-flag` 3/3. Pendiente residual menor: instrumentar `invitation_token_invalid` en `InvitationsService`; ampliar la anonimización RGPD a `leads`/`communications` si se requiere cobertura PII total.

## Fase 17 — Pagos SEPA + portal de cobro + hardening pre-deploy ✅ (cierre 2026-06-12)

Bloque construido tras Fase 16 al preparar el despliegue real: el medio de pago dominante en España (domiciliación SEPA), permitir que el inquilino pague desde su portal, automatizar el cobro al emitir, y blindar el flujo de pagos + la observabilidad antes de tocar dinero de verdad. Cierra también los dos opcionales que quedaban anotados en Fase 16 y un bug latente del historial de migraciones que rompía cualquier BD nueva.

- [x] **17A.1 — Webhooks Stripe idempotentes + fin del doble-conteo**: tabla global `processed_stripe_events` (sin `tenant_id`, sin RLS, PK = `event.id`). `StripeEventsService.markProcessed` inserta ANTES de procesar (duplicado → P2002 → descarte) y `release` borra si el handler falla (no comerse el retry de Stripe). Cleanup cron diario 04:00 a 30 días (gated `WORKERS_ENABLED_IN_API`). `PaymentsService.syncFromWebhook` idempotente: descarta status repetido o payment en estado terminal — antes cada cobro con éxito **doble-contaba** `amountPaid` (suma síncrona en `chargeInvoice` + suma del webhook). `charge.refunded` deja de ser log-only: `syncRefundFromWebhook` sincroniza por delta contra el `amount_refunded` acumulado de Stripe (idempotente por construcción) y propaga a la invoice capando en `total`. Unit specs `payments.service.spec` 9/9 + `stripe-events.service.spec` 4/4.
- [x] **17A.2 — SEPA Direct Debit vía Stripe (panel staff)**: cobro por domiciliación con el `StripeGateway` existente (`sepa_debit`), sin GoCardless. `ChargeParams.paymentMethodType` nuevo — el PaymentIntent declara `payment_method_types: [tipo]` (el default `['card']` hace fallar un cobro SEPA). `chargeInvoice` rechaza PMs no cobrables (`cash/bank_transfer/other` → 400 `payment_method_not_chargeable`). El registro de PMs deriva el `type` real del gateway, no del input. Los cobros SEPA quedan `processing` (liquidación 2-5 días); el webhook resuelve a `succeeded/failed`. R-transactions: `charge.dispute.created` → `syncDisputeFromWebhook` revierte el payment a `failed`, resta `amountPaid` y devuelve la invoice a `overdue/issued`. UI: pestaña **Pagos** en `/customers/[id]` con Stripe `<PaymentElement>` (tarjeta + IBAN con mandato). `DEPLOYMENT.md` §12B con IBANs de test.
- [x] **17A.3 — Self-service de IBAN + pago en el portal del inquilino**: el inquilino registra su propio PM y paga facturas desde el portal (mandato SEPA aceptado online por el pagador). Endpoints `@Public` con auth manual por JWT de portal (`requirePortalSession`): `GET /portal/me/payment-methods`, `POST .../setup-intent`, `POST .../payment-methods` (sin `customerId` ni `type` — salen del token y del gateway; PM siempre default), `POST /portal/me/invoices/:id/charge` (verifica propiedad → 404; cobra con `userId: null`). Throttle 5/min. UI: card "Método de pago" en `consume/page.tsx` con `<StripeSetupForm>` compartido + botón "Pagar" real. E2e `portal-payments.e2e-spec` 4/4.
- [x] **17A.4 — Auto-charge al emitir factura (opt-in por tenant)**: flag `tenants.auto_charge_on_issue` (default false) + `GET/PATCH /settings/tenant/billing` + card en `/settings/billing`. **`InvoicesService.issue()` ahora emite `domain.invoice_issued`** (estaba declarado con listeners — automations + webhook `invoice.issued` — pero nunca se emitía; este fix activa ambos). `AutoChargeService` (`@OnEvent`, siempre en el API) encola en la cola `payments`; `AutoChargeProcessor` (gated, corre en el worker) re-chequea flag + invoice cobrable + PM default y cobra con `userId: null`; cobro rechazado no lanza (entra el dunning). Unit `auto-charge.service.spec` 9/9 + e2e 2/2.
- [x] **17A.5 — Sentry + readiness probe**: `@sentry/nestjs` en API y worker via `instrument.ts` (primera línea de cada `main.ts`; sin `SENTRY_DSN` es no-op). API captura 5xx desde `HttpExceptionFilter`; worker captura unhandled rejections. Env `SENTRY_DSN`, `SENTRY_TRACES_SAMPLE_RATE`. Nuevo `GET /health/ready` (VERSION_NEUTRAL): `SELECT 1` a Postgres + `PING` a Redis; 503 con `details` si algo cae. Uptime Kuma debe apuntar a `/health/ready` (no a `/health`, que es solo liveness).
- [x] **17A.6 — Reparación del historial de migraciones**: las migraciones de Fases 11-14 tenían timestamps `202605200xxxxx` que ordenaban ANTES que `phase4_billing`/`phase10a` (cuyas tablas alteran), rompiendo cualquier BD nueva (shadow DB, CI, primer `migrate deploy` del VPS). Fix: 7 directorios renombrados a `202605290xxxxx` (orden relativo preservado), `migration_name` actualizado en `_prisma_migrations` dev, borradas 3 filas rolled-back. Verificado: **`migrate deploy` aplica las 40 migraciones limpias desde cero**. ⚠️ `migrate dev` siempre detectará un drift esperado que NUNCA hay que aceptar (columnas generadas `reservations.time_range` y `units.area_m2/volume_m3` que viven solo en SQL manual).
- [x] **17A.7 — Opcionales menores de Fase 16 cerrados**: (1) `invitation_token_invalid` instrumentado en `InvitationsService` (última traza de seguridad pendiente); (2) anonimización RGPD del tenant ampliada a `leads` y `communications` dentro de la misma `$transaction`; (3) **dinero sin floats**: helpers `common/money.ts` (aritmética en céntimos enteros) reemplazan los 11 epsilons `0.001` en `payments`/`invoices` — spec `money.spec`; (4) **heartbeat de workers**: `WorkersHeartbeatCron` escribe `workers:heartbeat` en Redis cada minuto (TTL 3 min); `GET /health/worker` → 503 `worker_stale` si falta; (5) **visibilidad de colas**: `GET /admin/queues` (AdminGuard) con counts + últimos 10 failed + página `/admin/queues` en el panel super admin.

**Resultado**: el SaaS cobra por SEPA (medio dominante en España) y tarjeta, deja que el inquilino pague desde su portal, puede auto-cobrar al emitir, es idempotente frente a reintentos de Stripe, reporta errores a Sentry, expone un readiness probe real y un health del worker, y arranca limpio en una BD desde cero. **Sigue sin haber TODOs ni tests skipped.** Pendiente: alerta Grafana sobre `/api/csp-report` (externo). Lo único que queda para facturar de verdad es **operativo, no código**: desplegar el VPS + dry-run AEAT sandbox con cert FNMT real.

## Despliegue en producción ✅ (2026-06-16)

Primer despliegue real sobre **VPS con Portainer + Nginx Proxy Manager** (stack de tipo Repository: Portainer clona el repo y construye las imágenes con `docker-compose.portainer.yml`). Se sanearon los Dockerfiles de producción (que nunca se habían construido end-to-end) y se añadió `apps/api/src/scripts/bootstrap.ts` (siembra de planes + super admin, idempotente). App viva sobre un dominio de prueba. Detalle en `docs/DEPLOYMENT.md` (§6B Portainer, §7 bootstrap). **Pendiente para el primer cliente real (operativo, no código):** Resend con dominio definitivo (hoy `RESEND_API_KEY` inválida), Stripe live + webhook, cert FNMT + `AEAT_MODE` sandbox→production, Uptime Kuma a `/health/ready` y `/health/worker`, y cron de backups a Backblaze B2.

## Entorno de staging y rama `develop` ✅ (2026-12-31)

Todo cambio pasa por `develop` y se prueba en staging antes de llegar a `main`
(`docs/STAGING.md`). Después se siguió con las fases 3 (accesos y automatizaciones) y
4 (estabilización funcional) de la revisión interna; el detalle, en el historial de PR.

Pendiente: probar en staging, webhooks salientes sin pérdidas ante un reinicio, las
tareas que necesitan la controladora física, actualizar BullMQ y Stripe (piden cambios
de código) y el resto de la fase 4.

## Backlog de valor añadido (post-MVP)

Análisis de funcionalidades y mejoras para diferenciar el producto, ordenado por su impacto para un operador de self-storage en España. La lente: **(a)** reducir trabajo manual del staff (local desatendido), **(b)** cobrar más y mejor (menos morosidad, mejor precio/trastero), **(c)** captar y migrar clientes.

### ⏳ Pendientes / aparcadas (retomar cuando toque)

- ✅ _(hecho 2026-10-15, #678–#681: el tenant elige tarjeta por Redsys o por su Stripe con cobro automático y comisión configurable)_ **Stripe Connect — add-on premium «cobra con tarjeta sin TPV»** _(aparcado 2026-07-31, decisión de Jota)_: hoy el cobro tenant→inquilino por **Redsys** y **GoCardless** ya está diferenciado por tenant (cada uno cobra a su banco/cuenta), pero **Stripe NO** (usa la clave única de plataforma `STRIPE_SECRET_KEY`; no hay Stripe Connect). La feature: cada tenant conecta **su propia cuenta Stripe** (Connect Express/OAuth) y los inquilinos pagan por tarjeta a la cuenta del tenant, con un **`application_fee`** que se lleva la plataforma (ingreso sobre GMV). Se vendería como **add-on premium**. **No es prioritario en España** (el alquiler es recurrente → SEPA/GoCardless por-tenant, más barato; la tarjeta puntual la cubre Redsys por-tenant). **Disparadores para retomarla**: internacionalización (Redsys es solo ES) o querer monetizar por comisión de transacción. **Alcance (grande)**: onboarding de cuentas conectadas (Express/OAuth + KYC), direct charges o `on_behalf_of`/`transfer_data` con `application_fee_amount`, webhooks por cuenta conectada, payouts, reembolsos/disputas por cuenta, `stripe_connect_settings` por tenant (patrón de `redsys_settings`/`gocardless_settings`) + gating por add-on.

- **Motor de precios — pendientes del análisis** _(aparcado 2026-10-05, decisión de Jota; las partes 1-3 y el precio comparable ya están en `main`, #622–#625)_. Todo seguirá siendo **solo sugerencia**: nada cambia precios ni crea ofertas por su cuenta.
  1. ✅ _(hecho 2026-10-06)_ **Motivo de pérdida en los contactos** (p. ej. «muy caro», «encontró otro», «ya no lo necesita») + **tamaño pedido**: los contactos que piden un tamaño sin contratar suman demanda y muchos perdidos por «muy caro» restan algo en la sugerencia de ese tamaño. Necesita el campo de motivo en el formulario de leads (hoy no existe).
  2. ✅ _(hecho 2026-10-06, se llena con las revisiones)_ **Tendencia del mercado**: con el histórico de revisiones de la competencia (`competitor_unit_observations`), mostrar si sube o baja precios en los últimos meses (p. ej. «la competencia ha subido un 6 % en 6 meses»), como información junto a la sugerencia, no como ajuste automático. **Necesita varios meses de revisiones.**
  3. ✅ _(hecho 2026-10-06, se llena con los cambios aplicados)_ **Reacción de la demanda a tus cambios de precio**: con `unit_price_history` + los alquileres, medir qué pasó tras cada cambio (p. ej. «tras subir un 8 %, ese tamaño tardó X días más en alquilarse») para afinar el cambio máximo y la ocupación objetivo. **Necesita meses de datos.**

- **Plan Administrador — fuera de la primera versión** _(2026-10-08)_: acreedor SEPA y copia en Holded por propietario. El envío de la liquidación es manual (sin cron). ✅ _(2026-12-01)_ Liquidación en PDF/Excel (con enlace al PDF en el correo) y factura de los honorarios del negocio al propietario desde la liquidación.
- **Retención de IRPF — pendiente de confirmar con la asesoría** _(2026-10-08)_: si las operaciones con retención salen del modelo 347 y cómo copiarla a Holded (hoy la factura de Holded no la lleva).

- **SEO de contenido de trasteros.pro** _(2026-10-08, de la auditoría SEO; casi todo hecho el 2026-11-12, #939)_: ✅ blog de la plataforma con 4 guías en borrador (montar un negocio, Veri\*Factu, impagos, accesos) y editor en el panel; ✅ páginas por funcionalidad (9), por tipo de cliente (3) y `/precios`; ✅ testimonios desde el panel (solo reales); ✅ calculadora de rentabilidad y «Pedir una demo» que entran en Leads. **Pendiente**: (1) **comparativas y migración** desde otros programas (decisión de Jota: de momento no); (2) marcado `Review` de los testimonios cuando haya varios reales; (3) más guías (precios del sector, contrato de trastero, guardamuebles); (4) Google Business Profile y fichas en directorios (Capterra, GetApp); (5) la vista previa de la imagen para redes en Web de TrasterOS → SEO pide `/opengraph-image` (404; la real es `/opengraph-image-<hash>`). También: aviso de consentimiento en las webs de los tenants que usan GA4 (hoy se carga sin preguntar).

- **Trasteros cedidos — aportaciones mensuales** _(propuesta 2026-12-08, sin decidir)_: anotar lo que paga cada mes quien tiene un trastero cedido, igual de informativo que la fianza (#1088): sin cobros, facturas, caja ni contabilidad.
- **Pendiente de la asesoría (2026-12-03 → 12-08)**:
  - Migración desde SpaceManager (#1078, #1079): el efectivo de los saldos anteriores en el 347 del año del cobro, el 347 solo por efectivo, los saldos en la liquidación del propietario y el recibo «Esto no es una factura» como justificante.
  - Catálogo y precios (#1081): el texto del aviso de cambio de precio (30 días). SEPA por tramos (#1083): el aviso de inicio de tramos a las cuentas actuales.
  - Factura de honorarios al propietario (#1064): darla por cobrada al descontarla de la liquidación, la retención de IRPF y el IVA del 21 %.
  - Cobros (#1071): si ya recibió algún trimestre con facturas sustituidas, el facturado y el IVA pueden cambiar (la sustituida cuenta en su fecha y la sustitutiva solo la diferencia).
- **Pendiente del dueño (2026-12-07/08)**: confirmar las tres decisiones de novedades de Comunicación (#1087, cada una en su commit); probar «Desbloquear» en Brevo con una dirección propia; preparar y publicar el caso de GUÁRDALO (#1091–#1092).
- **IA y paquetes de respuestas — pendientes** _(2026-12-11, #1101–#1103)_:
  - Cambiar en autoservicio las unidades de un paquete ya contratado (hoy lo hace soporte desde la ficha del tenant).
  - Un paquete no se da de baja solo si el negocio pierde WhatsApp Business o el asistente IA (igual que «IA ampliada»).
  - Cobro por uso de las respuestas de más: de momento no (decisión del dueño: paquetes de precio fijo).
  - Contrastar el coste calculado con la API de uso de Anthropic (exige una clave de administración).
  - Cola para la respuesta de WhatsApp: hoy una respuesta en curso se pierde si el API se reinicia.
  - Con el proveedor principal de WhatsApp caído, cada mensaje lo intenta antes de pasar al respaldo (hasta 30 s; no hay cortocircuito).
  - El tope de gasto no corta el uso propio de la plataforma ni WhatsApp, y es aproximado (se recalcula cada minuto). El margen por plan usa los tenants que hay ahora en cada plan, también en meses anteriores.
  - Modelo por defecto del asistente: sigue en `claude-sonnet-4-6`; conviene probar uno más nuevo con la clave real antes de cambiarlo.
- **Alertas al admin — pendientes** _(2026-12-10, #1101–#1102)_: unir el aviso diario por correo y por chat; que el historial anote lo omitido; avisos de «resuelto» para dispositivos de acceso y tickets; que los reintentos por chat respeten las horas de silencio; que «Probar conexión» del Asistente IA cierre el aviso de IA caída.
- **Sin probar en navegador** _(a 2026-12-11)_: las pantallas de #1094–#1103, el bot de Telegram real y el push en dispositivos reales.
- **Conocidos sin arreglar**: el Checkout de Stripe no lleva el suplemento de los tramos SEPA (lo añade la tarea diaria, #1083); una bajada al plan por trastero desde un plan sin trasteros de más cobra los «Trasteros de más» desde el primer cobro tras aplicarse (#1081).

### Quick wins (alto impacto / esfuerzo bajo-medio)

- ~~**Importador de datos (CSV/Excel)** para onboarding~~ ✅ **Implementado**: `ImportsModule` con preview (dry-run) + commit + plantilla para **inquilinos, trasteros y contratos** (`/imports/{customers,units,contracts}/...`). Parser papaparse + alias de cabeceras ES/EN + validación con los schemas existentes + dedup; resuelve referencias por nombre (local/tipo) y email/documento/código (cliente/trastero). Los contratos se importan como borradores. Wizard en `/{customers,units,contracts}/import`. **Formato `.xlsx` ✅** (2026-07-22, #382): además de CSV, el importador acepta Excel — conversión server-side con exceljs (XLSX→CSV→mismo pipeline), retrocompatible; el wizard acepta `.xlsx`/`.xls`.
- **WhatsApp Business API real** para dunning y avisos: ✅ provider `MetaWabaProvider` (Meta Cloud API, texto + plantilla) + selección por `WHATSAPP_PROVIDER=stub|meta_waba` + **envío por plantilla aprobada conectado al outbox y a `message_templates`** (Layer B: campos `whatsappTemplateName/Language/Variables` → params posicionales). Tests `meta-waba-provider.spec` 4/4 + `whatsapp-template-util.spec` 3/3 + guía `DEPLOYMENT.md §15`. **Editor de plantillas en el panel** (`/message-templates`): CRUD con campos WABA (nombre/idioma/variables) visibles cuando el canal es WhatsApp. Bloqueante real: alta + aprobación de plantillas en Meta (operativo).
- **Automations**: el motor (`EventEmitter2` + `AutomationsService` + colas) y los triggers (`invoice_paid`, `invoice_overdue`, `contract_signed`, `lead_created`, etc.) ya se configuran desde `/automations` + el editor de plantillas. ✅ **Triggers temporales**: cron `contract_ending_soon` (`ContractEndingSoonCron`, diario `0 7 * * *`, gated `WORKERS_ENABLED_IN_API`) emite `domain.contract_ending_soon` para contratos `active|ending` con `endDate` dentro de 30 días aún no avisados (idempotente vía `contracts.ending_soon_notified_at`) → dispara automations de renovación + notificación in-app. e2e `contract-ending-soon` 1/1.
- ~~**Centro de notificaciones in-app**~~ ✅ **Implementado**: tabla `notifications` (feed del tenant, RLS) + `NotificationsService` con listeners `@OnEvent` (lead.created, invoice.overdue, invoice.paid, incident.created) + endpoints list/read/read-all + `<NotificationBell>` en el header (badge de no leídas + dropdown que navega y marca leída). e2e `notifications` 3/3.
- ~~**KPIs de revenue management**~~ ✅ **Implementado**: `AnalyticsService.getRevenue` (RevPAU = MRR/trasteros, length-of-stay medio, LTV medio) + `GET /analytics/revenue` + `<RevenueKpiCard>` en el dashboard.

### Diferenciadores estratégicos (self-storage específico)

- ~~**Move-in 100% self-service online**~~ ✅ **Implementado** (Plan 3): página pública `/book/[slug]` (disponibilidad por local/tipo → datos → crea cliente + contrato draft + token de firma) → `/sign/[token]` (firma) → contrato activo → acceso emitido por `domain.contract_signed` → 1ª factura emitida best-effort + token de portal para pagar. Endpoints `POST /public/move-in/book/:slug` + `/availability`, anti-abuso (honeypot + throttle). Habilita el **local desatendido**.
- ~~**Firma electrónica del contrato**~~ ✅ **Implementado** (Plan 3): firma electrónica simple in-house. Tabla `contract_signatures` (firmante, método drawn/typed, imagen, **hash SHA-256 del documento**, IP, user-agent, canal). Flujo remoto por enlace (`POST /contracts/:id/request-signature` → email con token TTL 7d → `/sign/[token]`) y self-service. `<SignaturePad>` (canvas) o nombre tecleado. Registro probatorio en `GET /contracts/:id/signatures`. Incluye **firma asistida en el local** (el staff captura la firma en una tablet al pulsar "Firmar", canal `in_person`) y **pago inline tras firmar** (botón "Pagar con tarjeta" por Redsys en la pantalla de confirmación con el token de portal).
  - **Revisión 2026-10-23**: el texto firmado (y su huella) identifica al arrendador e incluye las condiciones económicas y unas condiciones generales por defecto; el PDF reproduce ese texto con la firma y su evidencia y se genera solo al firmar; si el borrador cambia mientras el inquilino lo lee, la firma se rechaza (`terms_changed`); pestaña «Firma» y «Editar» del borrador en la ficha; el enlace reabierto tras firmar deja pagar; el inquilino nuevo también recibe el enlace por correo.
  - **Revisión 2026-10-29**: condiciones de trastero ampliadas a 13 (prohibidos detallados, gastos por recibo devuelto, revisión por IPC, cerraduras y obras, inspección y reubicación, impago con requerimiento, traslado y bienes abandonados a las 8 semanas) y alineadas con las condiciones generales de la web. **Pendiente: revisión de la asesoría.**
- **Integración real de control de accesos**: ✅ **Acceso del inquilino por QR/PIN desde el portal/móvil** implementado — copia cifrada (AES-256-GCM) del secreto pin/qr en `access_credentials.secret_encrypted` (migración `20260618120000`) para poder volver a mostrárselo a su dueño (el hash no es reversible); endpoints `GET /portal/me/access` (lista pin/qr activas con el valor descifrado) + `POST /portal/me/access/:id/regenerate`; UI en `/portal/consume` con QR (`qrcode.react`) + PIN + botón regenerar. El inquilino presenta el código en el lector y el flujo device→`/access/verify`→abrir existente lo valida. e2e `portal-access` 3/3. ✅ **Provider HTTP genérico + apertura remota** implementado — `HttpLockProvider` (`LOCK_PROVIDER=http`): POST firmado HMAC-SHA256 (`X-StorageOS-Signature: t=,v1=`) a la `controlUrl` del device; funciona con cualquier controlador HTTP (Shelly/ESP32/Home Assistant/gateway). `access_devices.control_url` + `control_secret_encrypted` (AES-GCM, migración `20260618140000`), configurables en el panel de devices. Apertura remota staff `POST /access/devices/:id/open` (owner/manager) → registra en `access_logs` (`remote_open_by_staff`); botón "Abrir (remoto)" en `/access/devices`. Tests: unit `http-lock.provider` 4/4 + e2e `access` 10/10. **Pendiente** (menor): integraciones específicas de fabricante (PTI/Noke/Sensata) si un cliente las exige; el provider HTTP cubre el caso general.
- **Subidas de precio a clientes en cartera (ECRI)** ✅ **Implementado** (2026-06-22): `RentIncreasesModule` + tablas `rent_increases`/`rent_increase_items` (RLS). La palanca de ingresos nº1 del self-storage: revisa la cuota de los inquilinos activos con **preaviso por email** + **aplicación programada** (cron `rent-increases.apply`). `POST /rent-increases/preview` (afectados + precio nuevo % / € + **delta de MRR**), `POST /rent-increases` (programa + envía aviso), apply manual + cron (sube `priceMonthly` + evento `price_changed` → la factura recurrente sale al precio nuevo), cancel. Scope: active/ending + antigüedad mínima + local/tipo. Permiso `contracts:manage`. UI `/rent-increases` (lista + wizard con preview + detalle). e2e `rent-increases` 1/1. **Pendiente**: aplicar el pricing dinámico de `InsightsService`.
- **Recargos por mora (late fees)** ✅ **Implementado** (2026-06-22): activa el tipo `late_fee` del dunning. Config opt-in por tenant (`late_fee_enabled`/`type`/`value`/`grace_days`) en `/settings/billing`. A los N días de vencimiento el dunning emite una **factura separada** de recargo (IVA 0, indemnizatorio; % del vencido o € fijo), idempotente (índice único `invoices.late_fee_for_invoice_id`). Manual: `POST /invoices/:id/late-fee` (`invoices:manage`) + botón en la factura vencida. e2e `late-fees` 1/1.
- **Seguro / protección de contenido recurrente** ✅ **Implementado** (2026-06-22): `InsuranceModule` + tabla `insurance_plans` (RLS) + `contracts.insurance_plan_id`/`insurance_price` (snapshot). Ingreso recurrente de alto margen: el plan se asigna al contrato (en el alta vía `CreateContractSchema.insurancePlanId` o en la ficha vía `PUT /contracts/:id/insurance`) y la prima se factura como **una línea más en la factura mensual** (`billing-jobs`). CRUD `/insurance-plans` (permisos `insurance:read`/`insurance:manage`); IVA por plan (default 21%, se vende como servicio de protección, no seguro regulado). UI `/insurance-plans` + card en la ficha del contrato + selector en el wizard. e2e `insurance` 1/1. **Pendiente**: ofrecerlo en el move-in self-service público + IPS 8% si se requiere seguro regulado.
- **Move-out self-service + encuesta de salida** ✅ **Implementado** (2026-06-22): el inquilino solicita la baja desde el portal, cerrando el ciclo del local desatendido. `GET /portal/me/contracts` + `POST /portal/me/contracts/:id/request-move-out {endDate}` → valida propiedad + preaviso (`cancellationNoticeDays`) → contrato a `ending` con la fecha + evento → emite `contract_move_out_requested`. Listeners: notificación in-app al staff + **encuesta de salida NPS** (reusa Reviews). El staff hace el check-out en la fecha (no auto-finaliza). UI: card "Mis contratos" + "Solicitar baja" en `/portal/consume`. Sin migración (reusa campos del contrato). e2e `move-out` 2/2. **Pendiente**: win-back de bajas (campaña a ex-clientes) + auto-finalización opcional por cron.
- ~~**Toque de queda de acceso por local**~~ ✅ **Implementado** (2026-06-23): `facilities.access_curfew_*` (migración `20260623180000`) + `access_credentials.bypass_curfew`. El verify bloquea el acceso en la franja (en la zona horaria del local, soporta cruzar medianoche) salvo credenciales "acceso 24h" (staff). Config en Ajustes del local + checkbox en el alta de credencial. e2e `access-curfew` 1/1. **Pendiente** (control horario): ventanas horarias reales por credencial.
- ~~**Pase nocturno (single-use de pago)**~~ ✅ **Implementado** (2026-06-23): `access_credentials.max_uses/uses_count` + `tenants.night_pass_enabled/price` (migración `20260623200000`). El inquilino compra desde su portal un código de un solo uso que salta el toque de queda y caduca a la mañana siguiente; se le factura (F1 "Pase nocturno" + IVA). `NightPassService` en el portal. e2e `night-pass` 1/1.
- ~~**Hardening de autorización en backend**~~ ✅ **Implementado** (2026-06-23, follow-ups): (1) `@RequireFeature` + `FeatureGuard` → el **gating por plan** ya no es solo frontend; los 7 módulos premium devuelven 403 `feature_not_in_plan` si el plan no los incluye. (2) `@RequirePermission('analytics:read')` en el controller de analytics. e2e `feature-gate` 1/1.
- ~~**Guards `:id` del facility scope**~~ ✅ **Implementado** (2026-06-23, follow-up de #56): `assertFacilityAllowed` en el `findOrThrow` de units/reservations/access-devices/contracts → un usuario con scope no puede leer/mutar un recurso de un local fuera de su scope aunque conozca el id (403 `facility_not_in_scope`). Cierra el residual de #56.
- ~~**Ventanas horarias por credencial**~~ ✅ **Implementado** (#222): `allowedHours = { windows: [{ days: 0-6, start, end }] }` (schema estructurado en shared, `AccessWindowSchema` valida `start < end`); `checkAccessWindows` en el verify evalúa «ahora» en la TZ del local, en la cadena `evaluateCredential → checkAccessWindows → checkCurfew`. **3 niveles de control horario**: toque de queda del local · acceso 24h (`bypassCurfew`) · ventanas propias por credencial. Editor de franjas (días L-D + horas) en el alta de `/access/credentials`. e2e `access-windows` 1/1.
- ~~**Overlock + flujo de impago físico → disposición**~~ ✅ **Implementado** (#230/#231, PRs 1+2 de 3): `CollectionsModule` + `delinquency_cases` (RLS) + timeline + evidencias (MinIO privado). **Principio rector (marco legal ES)**: no hay lien law española → el software **orquesta** el expediente (plazos, avisos, evidencias, liquidación) con **compuertas manuales** en cada paso sensible; **nunca dispone solo**. Máquina de estados `open → overlocked → final_notice → resolution_pending → disposal → closed_disposed` (+ `closed_paid` auto al pagar, `closed_cancelled`). Apertura manual (exige deuda) o automática desde el paso `legal_notice` (+30) del dunning (opt-in por tenant, default OFF). El burofax es externo: el sistema registra envío/acuse + calcula el deadline; los deadlines vencidos aparecen en «Hoy». Config con plazos configurables por la asesoría del operador + descargo legal en la UI. Feature `collections` (starter+pro/override) + permisos `collections:read`/`:manage`. UI `/collections` (lista + detalle con la máquina operable + evidencias + timeline). e2e `collections` 5/5. **Liquidación fina ✅** (`feat/collections-deposit-settlement`): al cerrar por disposición se aplica la fianza retenida + lo obtenido a las facturas pendientes por antigüedad (más antigua primero) vía `markPaidManually`; sobrante documentado en el evento. **PDF del requerimiento ✅** (2026-07-22, #381): carta de requerimiento fehaciente (Puppeteer) que el operador envía por burofax, guardada como evidencia del expediente (kind `requirement`); botón «Generar requerimiento (PDF)» en `/collections/[id]`. **Badges de overlock ✅** (2026-07-22, #385): banner en la ficha del contrato (staff, con deuda + enlace) + aviso «Acceso restringido por un pago pendiente» en el portal del inquilino (`GET /collections/by-contract/:id` + `PortalContractDto.overlocked`).
- ~~**Check-in / check-out con fotos del trastero**~~ ✅ **Implementado** (2026-06-23): tabla `contract_inspection_photos` con `kind` (checkin/checkout) (migraciones `20260623210000` + `20260623220000`) + `FilesService.getPresignedGetUrl` (GET firmado, bucket privado). El staff sube fotos del estado del trastero a la **entrada y a la salida** desde la ficha del contrato (URL firmada PUT directa a MinIO) y se sirven con URL firmada GET; permisos `contracts:read/write` + scope por local. Dos cards (check-in + check-out) en `/contracts/[id]`. e2e `inspection-photos` 1/1.
- ~~**Mantenimiento recurrente + rondas de seguridad**~~ ✅ **Implementado** (2026-06-24/25): `maintenance_plans` (plantillas con frecuencia diaria/semanal/mensual + intervalo) + cron diario que genera tareas automáticamente (reusa el módulo de Tareas) y avanza la próxima fecha; página `/maintenance`. **Rondas con checklist**: `maintenance_plans.checklist_template` + `tasks.checklist` (puntos a marcar OK/incidencia + nota; abrir incidencia desde un punto). e2e `maintenance` 2/2.
- **Portal del inquilino — autoservicio ampliado** _(propuesta 2026-06-22)_: (a) **reportar incidencias** ✅ **Implementado** (2026-06-22): `IncidentsService.createFromPortal` + endpoints `GET/POST /portal/me/incidents`; la incidencia entra como `medium` con `reportedByExternal: 'Portal: <nombre>'` y notifica al staff (emite `incident_created`). Card "Incidencias" en `/portal/consume`. e2e `portal-incidents` 1/1. (c) **notificaciones push (PWA)** ✅ **Implementado** (2026-06-22): `PushModule` + tabla `push_subscriptions` (RLS) + Web Push (`web-push`, claves VAPID; no-op sin claves). `PushService.sendToCustomer` + listeners `@OnEvent` invoice_overdue/invoice_paid → push al inquilino (borra subs caducadas 404/410). Endpoints portal `GET /portal/me/push/public-key` + `POST .../subscribe|unsubscribe`; SW con handlers `push`/`notificationclick`; botón "Activar notificaciones" en `/portal/consume`. `PushModule` en API + worker. e2e `portal-push` 1/1. (b) **solicitar cambio/upgrade de trastero** ✅ **Implementado** (2026-06-22): `UnitChangesModule` + tabla `unit_change_requests` (RLS). El inquilino lo pide desde `/portal/consume` (selector de contrato + nota) → notifica al staff; el staff lo gestiona en `/unit-change-requests` (cola con filtro + Gestionar/Rechazar). Endpoints portal `GET/POST /portal/me/unit-change-requests` + staff `GET /unit-change-requests` + `PATCH /unit-change-requests/:id`. e2e `unit-change-requests` 1/1. **Bloque "Retención y portal del inquilino" COMPLETO.**
- ~~**App PWA del inquilino**~~ ✅ **Implementado** (v1): el portal del inquilino es instalable como PWA — `manifest.webmanifest` (start_url `/portal/login`, scope `/portal`, display standalone, iconos SVG `any`+`maskable`), service worker `public/sw.js` (app-shell offline con fallback `/offline.html`, cache-first de `/_next/static`, **nunca cachea `/api` ni respuestas autenticadas**), registro vía `<PwaRegister>` (solo prod) y botón "Instalar app" (`beforeinstallprompt`) en el portal. El manifest se engancha solo en `(public)/portal/layout.tsx` (no en staff/admin). Reutiliza lo ya hecho (facturas, pago, acceso QR/PIN). Pendiente opcional: iconos PNG (hoy SVG, instala en Android; iOS usa "Añadir a inicio") y cacheo offline del código de acceso. Las incidencias del inquilino siguen sin exponerse en el portal.

### Pagos y finanzas (mercado español)

- ~~**Redsys** (TPV bancario)~~ ✅ **Implementado** (Plan 4 fase 2): pasarela alojada. Config por tenant cifrada (`redsys_settings`); `redsys_orders` mapea el `Ds_Merchant_Order` → factura. Util de firma `HMAC_SHA256_V1` (3DES-CBC + HMAC) con tests; `createRedirect` genera el formulario firmado y el webhook público `/webhooks/redsys` verifica la firma y marca la factura pagada (idempotente). Pago desde el portal del inquilino y el panel + páginas OK/KO. Tests `redsys-signature` 5/5 + `redsys.e2e` 4/4. Requiere la env `API_BASE_URL` (URL de notificación).
- **Remesas SEPA (fichero bancario)** ✅ **Implementado** (2026-06-22): `SepaModule` genera el **XML pain.008.001.02** (CORE, AEB 19.14) que el operador sube a su banco — sin comisiones de pasarela. Config del acreedor (IBAN cifrado) + mandatos por cliente (IBAN cifrado + referencia + firma + FRST/RCUR) + remesa (preview de facturas domiciliables → genera XML → descargar → confirmar cobro marca las facturas pagadas + mandatos FRST→RCUR). Validación IBAN mod-97. Permisos `invoices:manage`/`payments:charge`/`billing:configure`. UI: `/sepa-remittances` + acreedor en `/settings/billing` + mandato en la ficha del cliente. e2e `sepa-remittances` 2/2. **Pendiente** (futuro): esquema B2B, conciliación N43 para devoluciones (R-transactions).
- ✅ **GoCardless — domiciliación SEPA gestionada (COMPLETO, 2026-06-29)** (alternativa a las remesas DIY; más barato que Stripe para domiciliación). Por fases, las 3 hechas: **Fase 1** — config por tenant cifrada (`gocardless_settings`) + `GoCardlessClient` (`fetch`, sin SDK) + webhook `/webhooks/gocardless/:tenantId` con verificación de firma + card en `/settings/billing`. **Fase 2** — mandato vía Billing Request Flow (staff + portal): `startFlow`/`completeFlow` → `PaymentMethod` (`gateway: gocardless`, `sepa_debit`); botón "Domiciliar con GoCardless" en la ficha del cliente y en el portal + páginas de retorno. **Fase 3** — cobro de facturas: `chargeInvoice` ramifica por `pm.gateway` → crea un Payment GoCardless (`processing`), y el webhook `payments.confirmed` marca la factura `paid` (idempotente); auto-charge incluido. Las devoluciones SEPA (`charged_back`) revierten el cobro (payment→failed + factura a `overdue`) vía `syncDisputeFromWebhook`. Multi-gateway sin ciclo vía `GoCardlessCoreModule`. Modo stub para los e2e.
- ~~**Integración contable Holded**~~ ✅ **Implementado** (Plan 4): export por tenant con API key cifrada (`holded_settings`). `HoldedSyncService` escucha `domain.invoice_issued` y empuja la factura best-effort (crea/asocia contacto + documento), guarda `invoices.holded_document_id`. Config en `/settings/billing` (guardar key + activar + probar conexión + "exportar pendientes"/backfill) + botón "Exportar a Holded" por factura + sync manual. Tests `holded-client` 5/5 + `holded.e2e` 4/4. **API v2 + copia contable completa ✅** (2026-10-01): migrado a la API v2 de Holded (las claves nuevas `pat_…` no funcionan con la v1, obsoleta); las facturas se copian en una serie elegida por el tenant y **comprobada como «No enviar a Verifactu»** (la app ya las registra en la AEAT; nada se envía hasta elegirla); número legal de TrasterOS en la descripción; además de las facturas, se copian **cobros, rectificativas (credit notes, serie propia), simplificadas (contacto genérico) y anulaciones**. unit `holded-client` 7/7 + e2e `holded-sync` (Holded simulado) + `holded` 4/4. **Datos obligatorios + exportación para la asesoría ✅** (2026-10-01): el tenant rellena razón social, NIF (validado) y domicilio fiscal para sus facturas de suscripción (Ajustes → Suscripción); el emisor no puede activar la facturación con datos incompletos; la factura lleva domicilio y periodo, y si faltan datos se marca y avisa al super admin. Exportación única para la asesoría (Excel de 2 hojas o CSV) que junta suscripciones y el negocio propio de la SL (`platform_billing_settings.own_tenant_id`). e2e `accountant-export`. **Copia en Holded de las facturas de suscripción ✅** (2026-10-01): `PlatformHoldedService` (clave cifrada en `platform_billing_settings`, serie «No enviar a Verifactu» comprobada, factura aprobada + cobro, «Enviar pendientes»), desactivada hasta contratar Holded. e2e `platform-holded`. **Rectificativas de las facturas de suscripción ✅** (2026-10-01): sustitución (corrige los datos del cliente, mismos importes) o abono parcial/total, en serie propia `SAAS-R-<año>`, R4/R1, con email al tenant y en la exportación de la asesoría (`POST /admin/platform-invoices/:id/rectify`). e2e `platform-invoice-rectify`.
- **Conciliación bancaria (Norma 43)** ✅ **Implementado** (2026-06-22, v1): `BankReconciliationModule` parsea el fichero N43 del banco (`parseN43`, registros AEB 11/22/23/33/88) → extracto + movimientos. El operador sube el fichero, la app **sugiere** la factura por importe pendiente exacto (la referencia/concepto desempata) y al **confirmar** marca la factura pagada (`markPaidManually`, bank_transfer). v1 solo abonos (los cargos se muestran informativos). UI `/bank-reconciliation` (subir + lista de extractos + detalle con conciliación). Permisos `invoices:manage`/`payments:read`. unit `n43-parser` 2/2 + e2e `bank-reconciliation` 3/3. **Devoluciones SEPA (R-transactions)** ✅ **Implementado** (2026-06-22): por cada **cargo** pendiente la app sugiere la factura pagada del mismo importe; "Marcar devolución" (`POST .../mark-return`) revierte el cobro vía `InvoicesService.revertPayment` → factura a vencida + `amountPaid` reducido (el dunning reabre solo). Status `returned`.
- **Informes fiscales** ✅ **Implementado** (2026-06-22): `FiscalModule` (solo lectura, sin IVA soportado): **libro registro de IVA emitido** (`/fiscal/vat-book`), **modelo 303** (IVA devengado por tipo, trimestral) y **modelo 347** (clientes > 3.005,06 €/año con desglose trimestral). Página `/fiscal` con 3 pestañas + export CSV. Permiso `invoices:manage`. e2e `fiscal` 1/1. **Ampliado (2026-11-13)**: libro de facturas recibidas, 303 con el IVA deducible de los gastos y el resultado, 347 con proveedores, efectivo y terceros sin NIF, retenciones (111 y 115), «Antes de presentar», cierre del trimestre (bloquea los cambios del periodo) y envío del Excel a la asesoría cada mes o trimestre.
- ~~**Export contable A3/Sage**~~ ✅ **Implementado** (2026-08-16): ni A3 (`a3ASESOR`, importador de plantillas Excel configurable) ni Sage 50 (import CSV/TXT tipo ContaPlus) exigen un formato fijo — el asesor mapea las columnas la primera vez y reutiliza la plantilla. `FiscalService.accountingExport` (mismo módulo, sin migración) genera una fila por **factura × tipo de IVA** presente en ella (una factura con alquiler 21% + fianza 0% se desglosa en 2 filas, para que el asiento contable separe bien cada cuota): fecha (`DD/MM/AAAA`), serie+número, tipo (F1/F2/R…), NIF, cliente, % IVA, base, cuota, total línea, total factura, estado. `GET /fiscal/accounting-export?from=&to=` (permiso `invoices:manage`, igual que el resto de `/fiscal`) + 4ª pestaña «Exportación A3/Sage» en `/fiscal` (rango de fechas + tabla previa + CSV con BOM+`;` para Excel español, mismo patrón que el resto de exports del módulo). Sin «forma de cobro» (exigiría cruzar con `payments`, ambiguo con cobros parciales). e2e `fiscal` 2/2.

### Crecimiento y CRM

- ~~**Landing pública con disponibilidad + "reservar ahora"** (SEO)~~ ✅ **Implementado** (v1, landing del tenant con sección por local): página SSR indexable `/s/[slug]` (`(public)/s/[slug]/page.tsx`, server component con `generateMetadata` SEO + OpenGraph + canonical + JSON-LD `SelfStorage` por local) que muestra la empresa + cada local (dirección, contacto) con sus tipos + precio "desde" + plazas disponibles y CTA **"Reservar ahora"** → flujo `/book/[slug]` existente. Endpoint público `GET /public/landing/:slug` (`LandingModule`, VERSION_NEUTRAL + @Public + throttle 60/min, exento del legacy-redirect como el widget). ✅ **Páginas SEO por local + sitemap/robots**: `Facility.publicSlug` (único por tenant, autogenerado del nombre con dedupe, migración `20260618170000` + backfill SQL); página por local `/s/[slug]/[facility]` (SSR + metadata + JSON-LD + breadcrumb), endpoints `GET /public/landing/:slug/:facilitySlug` y `GET /public/landing/sitemap`; `app/sitemap.ts` (lista tenants activos + locales, usa `NEXT_PUBLIC_SITE_URL`) y `app/robots.ts` (allow `/`,`/s/`; disallow panel/portal/api/widget/book). e2e `landing` 4/4. ✅ **Editar slug + imágenes de local desde el panel**: pestaña "Ajustes" en `/facilities/[id]` (gated `facilities:manage`) con edición del `publicSlug` (el backend ya lo aceptaba) + gestión de imágenes — `facilities.images String[]` (keys MinIO), `POST /facilities/:id/images/upload-url` (presigned PUT) + `PUT /facilities/:id/images` (set de la lista, valida que cada key pertenece al local) → se muestran en la landing pública. Bucket **público dedicado** `storageos-public` (anonymous download; `uploads`/`invoices`/`plans` siguen privados). e2e `facility-images` 2/2. ✅ **Mejoras de SEO/producto (2026-08-19, #429)**: OG dinámica por tenant (`opengraph-image.tsx` vía `next/og`, logo/color/nombre propios); JSON-LD ampliado a `@graph` (`Organization`+`AggregateRating`/`Review` reales de los testimonios NPS, `WebSite`, `SelfStorage` por local, `FAQPage`); tipos de trastero sin stock se muestran con badge "Agotado" en vez de ocultarse (contenido estable para SEO); calculadora de espacio añadida a la plantilla Escaparate; `next/image` en vez de `<img>` crudo en las 5 plantillas (modo `unoptimized`, sin `remotePatterns` — `MINIO_PUBLIC_URL` varía por despliegue). ✅ **i18n ES/EN completo (2026-08-19/21, #430–#432)**: selector de idioma vía segmento reservado `/s/[slug]/l/[locale]` (evita colisión con `[facility]`), sistema aislado del `next-intl` global del panel (panel/portal/admin siguen solo en español); las 5 plantillas, la ficha de local y el flujo de reserva/firma (`/book/[slug]`, `/sign/[token]`) están íntegramente traducidos, con `hreflang` alternates y un `LanguageSwitcher` que se queda en la misma página al cambiar de idioma. ✅ **7 mejoras de conversión (2026-08-24/25, #438–#441)**: horario de apertura (cierra un campo que se guardaba en BD desde hacía meses sin ninguna UI) + botón de WhatsApp; mensajes de urgencia ("¡Solo queda 1!") + banner de la promoción activa del tenant; mapa embebido (Google Maps sin API key) + vídeo del local (YouTube/Vimeo, validado antes de embeber); insignia de reseñas de Google (enlace estático, sin Places API). ✅ **Blog del tenant, feature `web_premium` (2026-08-25, 3 fases)**: cierra el hueco de contenido SEO que faltaba tras las mejoras anteriores. Fase 1 (#443): modelo `blog_posts` (RLS, slug único con dedupe, Markdown, portada MinIO, `publishedAt` estable — no se pisa al despublicar/republicar) + CRUD del panel `/settings/blog` (vista previa en vivo reutilizando `MarkdownView`, ya usado en las páginas legales). Fase 2 (#444): endpoints públicos `GET /public/landing/:slug/blog(/:postSlug)` (solo publicadas, 404 sin la feature) + páginas `/s/[slug]/blog(/[postSlug])` + variantes de idioma, metadata SEO (canonical+hreflang) + JSON-LD `BlogPosting`+`BreadcrumbList` + sitemap. Fase 3 (#445): `hasBlog` en el DTO de la landing controla el enlace "Blog" en las 5 plantillas; regla de 2 segmentos añadida a `resolveCustomDomainRoute` para que la entrada funcione bajo dominio propio verificado. Detalle por fase en `CLAUDE.md`.
- ~~**Reviews / NPS** post-contratación automatizado~~ ✅ **Implementado**: `ReviewsModule` con tabla `reviews` (RLS) + token público. Staff solicita la valoración (`POST /reviews/request`) o la pide el **cron `reviews.auto-request`** N días tras firmar (opt-in por tenant: `reviews_auto_request` + `review_request_delay_days`, gated `WORKERS_ENABLED_IN_API`). El inquilino la rellena en `/review/[token]` (NPS 0-10 + estrellas 1-5 + comentario); `POST /public/reviews/:token` la guarda y emite `domain.review_submitted` (nuevo trigger de automations). Panel `/reviews` con NPS (= %promotores − %detractores), media de estrellas, tasa de respuesta + historial. Email por plantilla `review_request_email` (con fallback inline para tenants antiguos). e2e `reviews` 4/4. ✅ **Reseñas en Google Business Profile (2026-06-22)**: `tenants.google_review_url` (config en `/settings/tenant/reviews`); tras una valoración de promotor (NPS≥9), `submitByToken` devuelve el link de Google y la página pública muestra un CTA "Reseñar en Google" (sube el ranking local). Detractores reciben `null`. e2e `google-reviews` 1/1.
- **Campañas segmentadas** ✅ **Implementado** (v1, email): `CampaignsModule` + tabla `campaigns` (RLS). Segmenta **clientes** (con/sin contrato activo, morosos, por tag) o **leads** (por estado/origen); `POST /campaigns/preview` cuenta la audiencia, `POST /campaigns` crea (borrador), `POST /campaigns/:id/send` encola una `communications` por destinatario en el outbox (`source=campaign:<id>`, cuerpo Handlebars renderizado con la whitelist `manual`, `scheduledFor` opcional). Permisos `communications:read`/`communications:send`. UI: página `/campaigns` (lista + wizard con audiencia/filtros/cuerpo + "Calcular audiencia" + enviar). e2e `campaigns` 1/1. **Pendiente**: WhatsApp (requiere plantilla WABA aprobada) + métricas de apertura.
- **Promociones** ✅ **Implementado** (gestión + aplicación): `PromotionsModule` expone la tabla `promotions` (que existía sin CRUD): `GET/POST/PATCH/DELETE /promotions` (permisos `promotions:read`/`promotions:manage`) + `POST /promotions/validate` (previsualiza el descuento). **Aplicación en el alta de contrato**: `CreateContractSchema.promotionCode` → el backend valida (activa/vigente/usos) y fija `discountAmount` recurrente + `discountReason` + incrementa `usedCount` (atómico, en la transacción del contrato); `percentage`/`fixed` y **`free_months` ✅** (`feat/free-months`: el contrato guarda `promotionId`/`freeMonthsRemaining`; la recurrente saca el alquiler a 0 € las primeras N facturas y decrementa el contador). UI: página `/promotions` (CRUD) + campo "Código promocional" en el wizard de contrato (con validación en vivo). e2e `promotions` 3/3.
- **Programa de referidos** ✅ **Implementado** (encima de promociones): `ReferralsModule` + tabla `referrals` (RLS) + `customers.referral_code` (único por tenant, autogenerado) + flags de tenant `referral_enabled`/`referral_reward_type`/`referral_reward_value` (opt-in). Cada inquilino comparte su código; el nuevo cliente lo introduce en el **alta de staff** (`CreateCustomerSchema.referralCode`) o en el **self-service** (`/book/[slug]`), creando un `referral` `pending` (best-effort, nunca bloquea el alta). Al firmar el **primer contrato del referido**, un listener de `domain.contract_signed` lo marca `converted` y **genera una promoción de un solo uso** (`REF-XXXX`, `maxUses=1`) para el referidor con la recompensa configurada. El inquilino ve su código + referidos + recompensas en el **portal** (`GET /portal/me/referrals`); staff ve la lista + stats (`/referrals`) y la config (`/settings/tenant/referrals`). e2e `referrals` 2/2.
- ~~**Reserva online con pago**~~ ✅ **Implementado** (2026-06-23): el booking ya cobraba la 1ª factura por Redsys; añadido **(1) fianza por tipo** (`unit_types.default_deposit_amount`, migración `20260623140000` → línea IVA 0 en la 1ª factura), **(2) pago con tarjeta Stripe** en la página de firma (reusa el flujo del portal con el portalToken) y **(3) pago obligatorio**: el acceso (PIN) se difiere hasta pagar la 1ª factura (`ContractsService.sign({deferAccessUntilPaid})` → el listener de acceso salta la emisión; se emite al pagar). e2e `booking-deposit` 1/1.
- **Win-back de bajas** ✅ **Implementado** (2026-06-22): nuevo valor `former` en `contractStatus` del segmento de clientes de `CampaignsModule` → ex-clientes (tuvieron un contrato `ended`/`cancelled` y ninguno activo). Permite lanzar una campaña de recuperación desde `/campaigns` ("Ex-clientes (win-back)"). e2e `campaigns-winback` 1/1. **Automático ✅** (2026-07-22, #384): win-back por cron — N días tras la baja (sin contrato activo) se envía la oferta de vuelta por email, una vez por ex-cliente (tabla `winback_sends`, idempotente); config en `/campaigns` (activar/días/asunto/mensaje) + «Enviar ahora». Migración `20260722140000` + `WinbackCron` (`claimDailyCronRun`).
- ~~**Tracking de campañas (UTM) en leads**~~ ✅ **Implementado** (2026-06-23): `leads.utm_source/medium/campaign` (migración `20260623120000`); el widget público captura los `utm_*` de la URL → `LeadsService`. Reporte `GET /analytics/leads-utm` (leads por origen/campaña + ganados + conversión) → card "Campañas (UTM)" en la pestaña Leads de `/analytics`. e2e `leads-utm` 2/2.
- ~~**Control de canales de marketing**~~ ✅ **Implementado** (2026-08-13/16): `MarketingModule` — catálogo de canales (portal inmobiliario, Google/Meta Ads, físico, referidos…) con coste vinculado a un `Expense` (categoría `marketing`); **informe de rendimiento** por canal (coste/lead, CAC, MRR generado, payback en meses, cruzando `expenses`↔`leads`↔contratos ganados); **enlace corto/QR** de campaña (`/g/<code>`) con contador de clics para publicidad física, que redirige al booking con los UTM ya puestos (esto reveló y cerró un hueco: el booking self-service no creaba/marcaba `leads` ni capturaba UTM en ningún sitio del frontend); **avisos de renovación** (canal que renueva en 7 días) en «Hoy» + notificación in-app. Página `/marketing/channels` (CRUD + selector de canal en el formulario de gastos) + `/marketing/performance` (dashboard). e2e `marketing-channels` 5/5. **Sincronización automática de gasto (Google Ads/Meta Ads) ✅** (2026-08-16): el tenant pega sus propias credenciales (client id/secret + refresh token de Google generado vía OAuth Playground; token de larga duración de Meta Business Manager — sin flujo OAuth gestionado por la plataforma, ninguna de las dos lo exige) en `/marketing/channels`; un canal se vincula a una campaña externa (`marketing_channels.external_campaign_id`) y `AdSpendSyncService` trae el gasto diario (GAQL para Google Ads, Graph API insights para Meta) y lo escribe como `Expense` idempotente (`expenses.external_ref = <plataforma>:<campaña>:<fecha>`, único). Sincronización manual (`POST /marketing/channels/:id/sync-ad-spend`) + cron diario (ventana de 3 días solapados, gated `WORKERS_ENABLED_IN_API`, corre en el worker). unit `google-ads.client`/`meta-ads.client`/`ad-spend-sync.service` 12/12 + e2e `ad-spend-sync` 4/4 (config/guardas; sin llamada real a las APIs externas, como Holded/Redsys/GoCardless).

### Analítica e IA

- ~~**Predicción de churn** + **precio dinámico** por ocupación (yield management)~~ ✅ **Implementado** (heurístico, sin ML): `InsightsService` en `AnalyticsModule`. **Churn risk** (`GET /analytics/churn-risk`): puntúa 0-100 cada contrato `active|ending` por señales (facturas vencidas, deuda > 1 mensualidad, cobros fallidos, dunning ejecutado, vencimiento ≤60d sin auto-renovación, sin método de pago) → niveles high/medium/low + factores legibles; el detalle omite `low` y ordena por riesgo. **Precio dinámico** (`GET /analytics/pricing-suggestions`): yield management por ocupación de cada tipo de trastero (≥90% +10%, ≥80% +5%, ≤60% -5%, ≤40% -10%, resto mantener) — recomendaciones read-only, no muta pricing rules. UI: pestañas "Riesgo de baja" + "Precio dinámico" en `/analytics`. Tests: unit `insights.service` 4/4 + e2e `insights` 3/3.
- ~~**Forecasting** de ocupación e ingresos~~ ✅ **Implementado** (heurístico): `InsightsService.getRevenueForecast` + `GET /analytics/forecast?months=` (1-24, default 6). Proyecta MRR + contratos activos + ocupación mes a mes a partir de la tendencia reciente (tasa media de baja + altas medias de los últimos N meses cerrados + valor medio por contrato). Devuelve `current`, `assumptions` (transparenta el modelo) y `points`. UI: pestaña "Previsión" en `/analytics` con `AreaChart` doble eje (MRR + ocupación). Tests: unit `insights.service` 6/6 + e2e `insights` 4/4.
- ~~**Ingresos por mes (histórico)**~~ ✅ **Implementado** (2026-06-23): el Resumen solo mostraba el mes actual. `AnalyticsService.getMonthlyRevenue` + `GET /analytics/monthly-revenue?months=` (1-24, default 12) devuelve por mes lo **facturado** (emitido por `issueDate`) y lo **cobrado** (pagos succeeded por `paidAt`). UI: pestaña "Ingresos" en `/analytics` (BarChart facturado vs cobrado, 12 meses, + KPIs + tabla mensual). e2e `analytics-monthly-revenue` 1/1.
- **Asistente IA para staff** ✅ **Implementado** (2026-06-22, v1): `AiModule` — chat con **acceso a datos** (tool-use read-only: ocupación, facturas vencidas, métricas, búsqueda/resumen de cliente, todo aislado por tenant vía RLS) y **conversaciones persistidas** por usuario. Provider abstracto (`AI_PROVIDER=stub|anthropic`): stub determinista para dev/test/CI sin coste; Anthropic real (Claude) vía fetch sin SDK. `AiService.chat` corre el loop agéntico (máx 5 iter) y guarda las herramientas usadas (transparencia). Permiso nuevo `ai:use` (owner/manager/staff). UI `/assistant` (chat + lista + sugerencias). e2e `ai-assistant` 2/2. **Pendiente** (futuro): streaming de respuesta, más herramientas (crear borradores de comunicación/tareas). ~~asistente para el inquilino~~ ✅ **Implementado** (2026-07-12, `PortalAiChatCard` — ver «Chatbot de autoservicio del inquilino» en el bloque del portal).
  - ✅ **Todo el negocio y chat de la web** (2026-10-29): el asistente del panel consulta cualquier dato del tenant que el usuario pueda ver (buscar, fichas, listados con filtros, cobros del mes, deudores, agenda, configuración y evolución), sabe el día y la zona del negocio y dice qué no puede ver el usuario por su rol. **Chat con IA en la web pública** de los tenants con el asistente: solo información pública, solo sobre el negocio, 15 preguntas al día por visitante y 300 respuestas al mes por tenant aparte del panel, modelo barato, contacto como lead `web_chat` y Marketing → Chat de la web con lo más preguntado.
  - ✅ **Chat de la web y WhatsApp: mejoras** (2026-10-29): reservas y lista de espera desde el chat de la web, paso a una persona con respuesta del equipo desde el panel (y datos de contacto si nadie responde en 5 min), preguntas sugeridas, 👍/👎, preguntas sin respuesta, «reservaron tras chatear», seguir por WhatsApp, streaming y ayuda proactiva en la reserva; caché de prompts en los tres asistentes; indicaciones comunes; chats que esperan a una persona en Mensajes. WhatsApp: horario del asistente, intenciones con aviso, resumen al pasar a una persona, sugerir respuesta y seguimiento a las 24 h.
  - ✅ **Clave desde el panel admin y límite de consultas** (2026-10-29): la clave y el modelo se cambian en panel admin → Asistente IA sin volver a desplegar (las variables de Portainer quedan de respaldo); 300 consultas al mes por tenant y 50 al día por persona, aviso al 80 % y al llegar, extra «IA ampliada» (+500 por 15 €/mes) y límite propio por tenant. Revisión (#867): la consulta se reserva antes de llamar, tope diario por inquilino en el área de clientes y día en la zona del tenant. ✅ **Clave propia del tenant** (#868): sigue con ella al gastar el límite o siempre (modo que decide el super admin); correo al propietario al 100 %; «IA ampliada» en Oportunidades a quien llega al límite dos meses seguidos; consultas e ingresos de la IA en «Uso por tenant» y Finanzas. **Pendiente**: prueba gratis con pocas consultas para quien no tiene la función.
  - ✅ **Apartado Tenants del panel admin revisado y ampliado** (2026-10-29, #870 + PR de mejoras): alta manual de tenants, reactivar perdonando el periodo, anonimizar con vista previa, dominios con estado del DNS, trials con uso y acciones, lista con fila clicable, NIF, salud primero, «sin acceso en N días» y vistas en el servidor, seguimientos asignados y pospuestos, «ignorar» en En riesgo + salud baja, hitos en el historial, AEAT desde Problemas de facturación y sesiones de cada usuario. **Pendiente**: crear el Proxy Host de NPM por API al activar un dominio propio.
  - ✅ **Vaciar los datos de prueba de un tenant** (2026-10-29, #865, #867, #868): panel admin → ficha → «⋮». Quita antes los accesos de los terminales; bloquea con facturas en la AEAT o Holded; vista previa con los ficheros por tipo y resumen al super admin.
- ~~**Pricing dinámico aplicado**~~ ✅ **Implementado** (2026-06-25): la pestaña "Precio dinámico" de `/analytics` gana un botón **Aplicar** por tipo de trastero que fija el precio sugerido en `unit_types.default_price_monthly` (catálogo para nuevos contratos; los activos no cambian — para eso está ECRI). `POST /analytics/pricing-suggestions/apply` (`units:manage`, audit `pricing.suggestion_applied`). e2e `insights` (aplicar 76 → 50% ocupación → sugerencia recalculada muestra el precio nuevo). **Pendiente** (mejora futura): aplicación automática por reglas/umbral (hoy es un clic manual).

### Plataforma y robustez técnica

- ~~**Panel super admin enriquecido**~~ ✅ **Implementado** (2026-06-26, tanda de mejoras operativas del super admin; detalle por feature en `CLAUDE.md`): **detalle del tenant** en pestañas (General/Pagos/Conversaciones) + card «Uso» **navegable** (clic en usuarios → listado; locales → drill-down a trasteros con m²/precio/estado; inquilinos → listado; contratos → **facturación del negocio del tenant**, totales + serie 12 meses); **conversaciones** con el tenant (`tenant_interactions`, autor = super admin); **pago manual de la suscripción SaaS** con origen (stripe/paypal/cash/bank_transfer/other) + descuento + **acumulador permanente** `tenant_subscriptions.manual_extension_days` (suma al cobro de Stripe en vez de pisarlo); **modo oscuro** (oscuro por defecto). **Métricas** (`/admin/metrics`) con MRR real + ARPU + alertas + totales de plataforma + gráficos Recharts (2 tartas + 2 barras). **4 herramientas operativas**: (1) **soporte** — editar datos del tenant + acciones sobre un usuario (reenviar verificación, reset de contraseña, cerrar sesiones, quitar 2FA, activar/desactivar con guard `last_owner`); (2) **salud del sistema** (`/admin/queues` «Sistema y colas») — estado en vivo de Postgres/Redis/MinIO/worker + reintentar/limpiar jobs fallidos; (3) **tenants en riesgo** (`/admin/at-risk`) — trials por expirar, `past_due`, inactivos; (4) **comunicación** — email directo a un tenant + anuncios/broadcast (`/admin/announcements`) **encolados en BullMQ** (cola `email` con `EmailSendProcessor` nuevo). Todo cross-tenant vía `AdminGuard` + `PrismaAdminService`, auditado en `super_admin_audit_logs`, sin migraciones salvo `tenant_interactions` + columnas `discount`/`manual_extension_days`. e2e por feature.
- ~~**Multi-idioma (web pública del tenant)**~~ ✅ **Implementado en ES/EN** (2026-08-19/21, ver arriba en "Crecimiento y CRM") para `/s/[slug]`, `/book/[slug]` y `/sign/[token]`. ~~**Multi-idioma (portal del inquilino)**~~ ✅ **Implementado en ES/EN** (2026-08-22/24, #434–#436): tercer sistema de i18n, aislado del panel/admin (`es-ES` fijo) y de la web pública (locale por segmento de URL) — el portal no tiene rutas por idioma (área autenticada), así que el locale se guarda como **preferencia**: `localStorage` antes de iniciar sesión (como el tema claro/oscuro) y **`customers.locale`** una vez autenticado (persiste entre dispositivos, editable en «Mis datos»). Cubre login/reset, las 8 pestañas de `consume/page.tsx` y las 11 cards sueltas del portal (chat, tienda, seguro, documentos, etc.). Detalle por fase en `CLAUDE.md`. **Pendiente**: el panel del tenant (staff) y el panel super admin siguen fijos en `es-ES` (usan el `next-intl` global de la app, sin locale seleccionable — el panel del tenant es mucho más grande, ~130 ficheros, y queda como proyecto aparte); CA/FR para la web pública tampoco están.
- ~~**Permisos más finos**~~ ✅ **Implementado** (capa de permisos discretos): catálogo `Permission` (`recurso:acción`) + `ROLE_PERMISSIONS` (mapa rol→permisos en código) + helpers en `packages/shared/src/auth/permissions.ts`. Backend: decorador `@RequirePermission(...)` + `PermissionsGuard` (APP_GUARD); `/auth/me` devuelve los permisos efectivos del usuario. Primera regla más fina real: `invoices:refund` solo `owner` (aunque `manager` pueda emitir). **RBAC v2 completado** (2026-06): todos los controllers de tenant migrados a `@RequirePermission`; el `RolesGuard`/`@Roles` se retiró como código muerto (cadena de guards `Throttler → JwtAuth → Permissions`). Frontend: hook `useHasPermission` + componente `<Can permission="…">` que gatea los botones de acción de las páginas principales contra el permiso del backend (cosmético). Tests: unit `permissions.guard` 11/11 + e2e `permissions` 18/18.
- ~~**Roles personalizados por tenant (RBAC en BD)**~~ ✅ **Implementado** (v1, capa de roles custom): tabla `tenant_roles` `(tenant_id, name, description, permissions[], base_role)` con RLS + `users.tenant_role_id` (FK, ON DELETE SET NULL). Permisos efectivos = los del rol custom si está asignado, si no los del rol enum; se resuelven al emitir el access JWT (claim `permissions`) y en `/auth/me`. `PermissionsGuard` lee los permisos del token (fallback al mapa enum para tokens antiguos). CRUD `TenantRolesController` (`/settings/roles`, owner-only) + asignación `PATCH /settings/users/:id/tenant-role`. UI: página `/settings/roles` con matriz de permisos por recurso + selector de rol custom en el dialog de edición de usuario. Tests: e2e `tenant-roles` 3/3. (La migración v2 de todos los endpoints a `@RequirePermission` ya está hecha; el `base_role` se mantiene solo como semilla de permisos del rol custom.) ✅ _(2026-12-01, #1061)_ 2FA obligatoria configurable: a nadie, a propietarios y gestores (incluye roles a medida con esa base), a todo el equipo y, además, a roles a medida concretos.
- ~~**Observabilidad**: dashboards Grafana/Loki sobre `security_events`/colas + alerta sobre `/api/csp-report`~~ ✅ **Implementado** (autohospedado, perfil `observability`): stack Loki + Promtail + Grafana en `observability/` + servicios en ambos composes (apagados por defecto). Promtail descubre contenedores por el socket Docker y etiqueta logs por servicio; Grafana provisiona datasources (Loki + Postgres), el dashboard **TrasterOS — Overview** (volumen de logs, errores API/worker, violaciones CSP, login fallidos desde `security_events`, top emails/IP) y **alertas por email** (pico CSP > 50/5m, pico errores > 20/5m). El endpoint `/api/csp-report` emite ahora JSON estructurado (`evt=csp_violation`) con dedup TTL para que Loki lo grafique/alerte. Detalle en `docs/DEPLOYMENT.md §13.1` + `observability/README.md`. (El brute-force ya lo alertaba `SecurityAlertsService`.)
- ~~**Playwright en CI bloqueante**~~ ✅ **Implementado y verde 5/5** (run `e2e.yml`): el gate era rojo permanente por varias causas que se han corregido — (1) `e2e.yml` no compilaba `@storageos/database` antes de `nest build` → ~709 errores TS en cascada (`Cannot find module '@storageos/database'`); (2) no sembraba el super admin que necesita el test 04; (3) la API arrancaba con `NODE_ENV=production` y el rate-limit (3/h) de `/auth/register` devolvía 429 a los tests; (4) con `NODE_ENV=test`, `main.ts` montaba Swagger y `patchNestJsSwagger` de nestjs-zod petaba el arranque; (5) selectores desfasados (`CardTitle` es `<div>` no heading; navegación admin por `page.goto` perdía la sesión en memoria; aserción del popup de impersonación demasiado estricta). Además: arranque de servidores con logs + **esperas fail-fast**, `retries: 2` + `forbidOnly` en CI. **`main` protegida** (branch protection): solo avanza vía PR con los **4 checks required** verdes (`Smoke E2E (Playwright)`, `Lint, typecheck & build`, `Tests database (Vitest)`, `Tests API e2e (Jest + Supertest)`) + 0 approvals + `enforce_admins`. De paso se arregló `ci.yml`, que estaba rojo de antes (build web sin `NEXT_PUBLIC_API_URL`, `test-database` sin seed, `test-api-e2e` con arg `-- --runInBand` sobrante + sin compilar `@storageos/database` + sin MinIO real). Flujo documentado en `README.md` → "Flujo de contribución". Pendiente: más cobertura e2e de los flujos de dinero.
- **Apps separadas** portal e admin (hoy rutas en `apps/web`).
- **Marketplace público de trasteros**.
- Más endpoints públicos `/v1/integrations/*` según el primer integrador.
- ~~**White-label por tenant**~~ ✅ **Implementado** _(tier de pricing superior del SaaS)_: logo, colores y **dominio propio** por tenant.
  - ~~Portal del inquilino~~ ✅ (#122): `tenants.portal_brand_color`/`portal_logo_url` + config en `/settings/branding`; el header del portal muestra logo + color del operador.
  - ~~Landing pública `/s/[slug]`~~ ✅: la landing y las páginas por local aplican logo + color de marca (header con logo, acento en los CTA).
  - ~~Dominio propio por tenant~~ ✅ (#227/#228, PR 1+2): feature `custom_domain` (plan `pro` o override); `tenants.custom_domain` (único) + `custom_domain_verified_at`. El tenant lo configura en `/settings/branding` (gated), el super admin lo activa en `/admin/custom-domains` tras crear el Proxy Host + SSL en NPM. Middleware de Next por `Host` (resuelve el slug con caché → reescribe `midominio.com/` a la landing) + canonical al dominio propio + CORS dinámico. Función pura `resolveCustomDomainRoute` con unit tests. Guía en `DEPLOYMENT.md §18`.
  - **Pendiente (v2)**: automatizar NPM (Proxy Host + cert vía su API) + verificación DNS por TXT; upload del logo al bucket público (hoy es una URL que pega el operador); email saliente con dominio propio (SPF/DKIM por tenant) — **hecho (2026-09-30)**: envío por Brevo o Resend elegible desde el panel admin con respaldo automático; los correos a inquilinos salen con el nombre del tenant y, con dominio propio de correo verificado en la cuenta Brevo de la plataforma (feature `custom_domain`), desde su dominio.
- ~~**Motor de add-ons facturables del SaaS**~~ ✅ **Implementado** (#233/#234): extras recurrentes (dominio propio, usuarios/locales extra, IA…) que se suman a la suscripción del tenant. Catálogo global `subscription_addons` (super admin) + `tenant_subscription_addons` por tenant (precio congelado). **v1 desacoplado de Stripe**: el importe efectivo (plan + add-ons) alimenta el MRR/ARPU y el pago manual; asignar un add-on con `feature` **activa el override de esa feature** (vender «Dominio propio» activa `custom_domain`). UI `/admin/addons` (catálogo) + card en el detalle del tenant (desglose plan + add-ons + total efectivo). e2e `saas-addons` 5/5. **v2 ✅** (#343, `feat/addon-stripe-billing`): cobro automático por Stripe (subscription items con proración + modo de cobro por add-on manual↔Stripe + líneas de add-on en la `platform_invoice`).
- ~~**Suite de monetización — ciclo de vida completo del add-on manual**~~ ✅ **Implementado** (#235–#243), sobre el motor anterior:
  - **Catálogo del grupo 1** (#236): las 9 features premium sembradas como add-ons vendibles (seed + bootstrap idempotente); vender un módulo ya construido a un plan inferior es cero código, solo precio.
  - **Enforcement de límites + add-ons de capacidad** (#237): `maxUnits/maxFacilities/maxUsers` del plan ahora se **aplican** (403 al superar); add-ons de capacidad (`grants_*`) los amplían → pricing que escala con el cliente. El enforcement solo actúa al **crear** (no oculta lo existente).
  - **Catálogo self-service** (#238): el propio tenant contrata/cancela extras desde `/settings/saas-billing`.
  - **Fix del pago manual** (#239): cobro «sin extender periodo» (`extendsPeriod:false`) para add-ons de tenants que pagan el plan por Stripe + sugerencia de duración por importe efectivo (plan + add-ons).
  - **«Hoy» del super admin** (#240, `/admin/today`): recordatorio de **cobros de add-ons pendientes** (con `next_charge_at` que avanza por cobro) + trials + past_due + seguimientos; badge de urgentes en el nav.
  - **Suspender/reactivar por impago** (#241): reversible y no destructivo (desactiva feature + no cuenta MRR/capacidad + sale del «Hoy»; no borra datos; no corta la operación física ya configurada).
  - **Aviso de pago pendiente al tenant** (#242): banner en el panel + mensaje específico en el `FeatureGate` cuando la feature está suspendida por impago.
  - **Regularización por caso** (#243): plan → portal de Stripe (online); add-on manual → botón «He realizado el pago» que abre un ticket de soporte al super admin.
  - **v2 ✅ (#343)**: cobro automático de add-ons por Stripe (subscription items con proración), modo de cobro por add-on (manual ↔ Stripe) y líneas de add-on en la `platform_invoice`.
- ~~**Permisos por local (multi-local real)**~~ ✅ **Implementado** (2026-06-23, v1): tabla `user_facilities` (migración `20260623160000`); el scope se resuelve en el JWT (`facilityScope`) + `/auth/me`. Asignación en el diálogo de editar usuario (`PATCH /settings/users/:id/facilities`). Enforcement: lists filtradas por scope (facilities, units, contracts, reservations, ocupación, access-devices) + guards de escritura (crear unit/contract/device fuera de scope → 403). Sin filas = ve todo. Inquilinos/facturas a nivel tenant; guards `:id` de mutación en units/contracts/reservas/devices = follow-up. e2e `facility-scope` 1/1.
- ~~**Adaptación total a móvil + PWA**~~ ✅ **Implementado** (2026-07-10, campaña de ~10 PRs #325–#336; solo frontend). Auditoría en 3 frentes (PWA, portal/públicas, paneles) y cierre de todos los hallazgos:
  - **Tablas responsive genéricas**: el `DataTable` renderiza cada fila como **tarjeta clave/valor en móvil** (reusa `flexRender` de cada columna + comparte búsqueda/orden/paginación) → arregla **todas** las listas del panel de una vez, y las futuras nacen bien. `ColumnMeta` gana `mobileLabel`/`mobileHidden`. Las tablas `<table>` a mano (historial de pagos, accesos…) usan el mismo patrón tabla-en-`md+`/tarjetas-en-`<md`.
  - **PWA**: iconos **PNG reales** (192/512 + maskable + `apple-touch-icon` 180 + favicon) rasterizados del SVG (antes solo SVG → icono roto en iOS al «Añadir a inicio»); `viewport-fit=cover` + utilidades de safe-area (`env(safe-area-inset-*)`) para el notch/home indicator; `themeColor` light/dark; service worker cache v2 + precache completo; **aviso de instalación iOS** (`IosInstallHint`, Safari no ofrece el botón nativo) en el login del portal; el portal deja de heredar el header/footer de marketing + banner de cookies (`PublicChrome`).
  - **Portal/públicas**: fin del **auto-zoom de iOS** (inputs crudos con fuente <16px → `text-base` en móvil), botones de factura con `flex-wrap`, escala NPS alineada, cards a `w-full`.
  - **Paneles**: **kanban de leads** con selector de fase por tarjeta (el drag&drop nativo no va en táctil), **calendario** con vista agenda en móvil, stepper del wizard compacto, cabeceras (inquilino/contrato) apiladas, ficha de inquilino con `Select` de pestañas, botones de zoom del editor de planos a 44px.
  - **Fix**: la ráfaga de **401 al cargar** (el `AuthBootstrap` montaba la app antes de rehidratar la sesión → todas las queries daban 401) → ahora gatea el render con un loader.
- ~~**Recordatorio de pago en lote**~~ ✅ **Implementado** (2026-07-10, #325): `POST /invoices/bulk/remind` (`communications:send`) reusa la plantilla `invoice_overdue_email`; botón «Recordatorio» en la barra de selección múltiple de `/invoices`. Cierra el follow-up de la facturación en lote.
- ~~**Fix doble-estado trial en el admin**~~ ✅ **Implementado** (2026-07-10, #326): cambiar el plan de un tenant en trial (`changePlan`) ahora **acaba el trial** (`active` + limpia `trialEndsAt` + `subscription.status='active'`); antes se quedaba en `trial` pese a estar en un plan de pago (salía en «trials por expirar»/nurturing). + labels de estado de suscripción corregidos.
- ~~**Auditoría y endurecimiento del control de accesos + integración de hardware por API**~~ ✅ **Implementado** (2026-07-10, #338–#341). Auditoría exhaustiva del módulo + investigación de hardware:
  - **Seguridad (#338)**: las credenciales auto-emitidas se acotan al local/trastero del inquilino (antes daban acceso a todo el tenant); `resume` reactiva solo lo suspendido por impago (no lo suspendido por seguridad); pases single-use con reserva atómica (no se usan dos veces ni se gastan si la cerradura no abre).
  - **Anti-fuerza-bruta (#340)**: lockout temporal (Redis, fail-open) por **dispositivo** (frena el tecleo masivo de PINs; por dispositivo, no por IP) y por **credencial**, además del throttle por IP. Umbrales por env `ACCESS_BRUTEFORCE_*`.
  - **Unicidad de PIN (#341)**: alta con un PIN ya en uso → 409 (evita que dos PINs iguales abran con la credencial equivocada).
  - **Hardware por API (#339)**: `GET /access/verify` (URL con placeholders) para integrar terminales comerciales sin firmware propio + guía `docs/HARDWARE_AKUVOX.md` (Akuvox ⭐ Patrón A / 2N / ESP32 piloto / ZKTeco Patrón B; Dahua-QR, C3, PTI/Noke ✗).
  - **Roadmap (necesita hardware)**: modo offline (Patrón B: `SyncLockProvider` + sync de credenciales al terminal para operar sin red) y ACK físico de apertura en el log.

- 🚧 **Integración de hardware físico Dahua (accesos + cámaras + alarma)** — software construido y en verde con stubs; **falta el kit físico** (2026-07-14→16, #360–#363). Doc canónico: [`docs/HARDWARE_DAHUA.md`](HARDWARE_DAHUA.md); decisión en ADR-049 (ports & adapters in-process, provider **por device**, Patrón B nativo, cámaras = eventos+snapshots con vídeo en vivo → DMSS, alarma **AirShield** sobre Ajax).
  - **Fase 1 (#360)**: auth Digest (sin dependencia nueva) + `DahuaLockProvider` (apertura remota) + resolución del provider por device (`access_devices.provider` + registry, multi-tenant con hardware mixto).
  - **Cámaras/alarma (#361)**: ingesta de eventos + snapshots (webhook con token por device → MinIO privado → feed `/cameras`), agnóstica del origen; la alarma reutiliza el webhook (`kind:'alarm'`). Pestaña «Cámaras» en la ficha del local (#363).
  - **Fase 2A (#362)**: sync Patrón B — `CredentialSyncProvider` + `StubSyncProvider` (inspeccionable en tests) + `DahuaSyncProvider` + `DahuaSyncService` + cron de reconciliación → `access_logs`.
  - **API oficial conseguida y aplicada (2026-07-17, #368)**: la «Integration Instruction v1.0» resultó **pública** (files.dahua.support → guardada en [`docs/vendor/`](vendor/DAHUA-ACCESS-CONTROL-INTEGRATION-V1.0.pdf)) → `VERIFY` rellenados: PIN en `Password`, CardNo de RFID/QR = UID/token real, update/remove por `recno`, parser real de `recordFinder`; **caducidad + single-use al terminal** (`ValidDateEnd` en hora local + `UseTimes`) → el pase nocturno funciona offline. Bonus: suscripción push `attachFileProc` (evento + JPEG) para el futuro agente on-site.
  - **Pendiente (con el kit)**: smoke real contra un ASI (`recno`, modo solo-PIN, QR en campo), perfiles horarios (curfew/ventanas → time profiles), armar/desarmar contra NVR, agente on-site del NAT. Antes de comprar: confirmar NVR compatible con AirShield.
  - **Cámaras = feature premium propia (2026-07-17, #370)**: la videovigilancia + alarma se separa de `access_control` en la feature `cameras`, incluida solo en el plan `pro` + add-on `addon-cameras` (24€/mes). Control de accesos y cámaras son features independientes.
  - **Selector de marca por device en cámaras (2026-07-17, #371)**: `camera_devices.provider` (default `dahua`) + `CameraProviderEnum` + selector en el alta → preparado para multi-marca sin migración (la ingesta ya es agnóstica; el registry de acciones salientes llega con los verbos).
  - **Cross-link alarma/cámara ↔ incidencias (2026-07-18, #375)**: un evento de alarma se convierte en incidencia (o se vincula a una existente) — `camera_events.incident_id`, botón «Crear incidencia» en el feed + sección «Eventos de cámara» en el detalle de la incidencia. 100% software.
  - **Acciones salientes de cámaras (2026-07-18, #376)**: puerto `CameraControlProvider` (snapshot/armar/desarmar) + registry por device + adapter Dahua **scaffold** + stub testeable; `camera_devices.control_url`+secreto cifrado; endpoints + UI (Captura/Armar/Desarmar). Sin hardware responden `dispatched:false` limpio; con el kit se rellenan los CGI. Deja la alarma lista para enchufar.
  - **Pendiente (con el kit)**: rellenar los CGI reales del `DahuaCameraControlProvider` (snapshot binario, armar/desarmar contra NVR), mapeo de perfiles horarios del Patrón B (curfew/ventanas → time profiles), agente on-site del NAT.

- ✅ **Precios de suscripción revisados (2026-07-18, #372)** tras benchmark (Storeganise/Stora ~1€/trastero; **Atenea 77-107€/mes + 3.333€ de setup**): Free 10 trasteros · Starter **79€**/mes (790 anual) · Pro 149€ (1490) · add-on cámaras 24€ · trial **30 días**. Landing con sección de **precios** + **oferta fundador** (−40% de por vida a los 15 primeros + puesta en marcha 490€→gratis). ⚠️ En la instancia viva editar en `/admin/plans` el precio de Starter y el `maxUnits` de Free (el bootstrap no pisa precios manuales); descuento fundador vía cupones de plataforma + Stripe.

- ✅ **Rebranding «TrasterOS» + dominio `trasteros.pro` + frontpage/SEO** (2026-07-16→17, #365–#367): kit de marca del diseñador integrado (iconos PWA/favicon/`public/brand/`, SW cache v3), rename total `StorageOS`→`TrasterOS` (78 ficheros; identificadores técnicos internos intactos deliberadamente), landing reescrita con las 12 features + FAQ y **SEO completo** (metadata/canonical/robots, imagen OG server-side, JSON-LD `SoftwareApplication`+`FAQPage`, sitemap). Desplegado en `trasteros.pro`/`api.trasteros.pro` (gotchas de despliegue en `DEPLOYMENT.md §19`). Acciones externas pendientes: Search Console + sitemap, Google Business Profile.

- ✅ **Cuarta auditoría de seguridad (2026-09-25, #512–#529)**: `trust proxy` (el rate limiting era global tras NPM), SSRF con lectura en webhooks salientes, web externa del tenant aislada del portal (`CSP: sandbox`), secretos fuera de logs/Sentry, Next 15.5.26, cerraduras sin redirects, sesiones del portal revocables, bloqueo del teclado que ya no deja fuera a los inquilinos + PIN de 6-8, emails entrantes sin DMARC marcados, anti-enumeración por tiempo, rol del super admin desde BD, 2FA con tope por usuario + anti-replay, `REVOKE` del rol de la app sobre las tablas globales y subidas ≤ 20 MB. Bugs encontrados por el camino: sesión expulsada de todos los dispositivos al recargar (#518, causa del smoke intermitente) y facturas recurrentes saltadas en silencio (#519). Detalle en `docs/AUDITORIA.md`; riesgos aceptados: CSP `'unsafe-inline'` y DNS rebinding en cerraduras.

### Tanda de mejoras 2026-09-26/28 (#533–#542)

- ~~**Cambiar la contraseña del portal cierra las otras sesiones**~~ ✅ (#533) — incrementa `portal_session_version`; el dispositivo actual recibe sesión nueva.
- ~~**Lista de espera desde el portal**~~ ✅ (#534) — el inquilino se apunta a tipos agotados de sus locales; el aviso automático al liberarse ya existía.
- ~~**Comunicaciones enlazadas a factura/contrato**~~ ✅ (#535) — `communications.contract_id`/`invoice_id`, filtro en el API y enlaces en `/communications`.
- ~~**Panel admin: tickets en la ficha, webhooks fallidos en «Hoy», paginación de soporte, caché de agregaciones**~~ ✅ (#536).
- ~~**Pase nocturno por local + cierre de caja por local**~~ ✅ (#537) — `invoices.facility_id`.
- ~~**Abono de los meses no consumidos al dar de baja un prepago**~~ ✅ (#538) — rectificativa R1 en borrador; reembolso manual.
- ~~**«Sugerencias de hoy» priorizadas y redactadas con IA**~~ ✅ (#540) — solo con `ai_assistant`; nunca añade acciones ni cambia enlaces; timeout 8 s y caché 1 h.
- ~~**Lista de espera desde la web pública**~~ ✅ (#541) — «Avísame» en los tipos agotados → lista de espera de `/book` preseleccionada (el alta pública existía desde #323) + fix de la preselección de `/book`.
- ~~**Bizum en la reserva/firma**~~ ✅ (#542) — «Pagar con Bizum» en `/sign` si el TPV lo tiene activo.
- ~~**Revertir el descuento de retención tras N meses**~~ ✅ ya estaba implementado (`RetentionDiscountExpiryCron`).

**Correo saliente y notificaciones (2026-09-28 → 2026-10-01, #550–#570):**

- ~~**Brevo + Resend a la vez**~~ ✅ (#550/#551) — principal y respaldo elegibles desde el panel admin.
- ~~**Dominio propio de correo del tenant**~~ ✅ (#552–#558) — en la cuenta Brevo de la plataforma, con TXT de propiedad por tenant y registros DNS relativos.
- ~~**Acceso al portal por email al dar de alta un inquilino**~~ ✅ (#561).
- ~~**Cobros por pasarela emiten `invoice_paid`**~~ ✅ (#562) — reactivación del acceso, PIN de la reserva con tarjeta, cierre de expedientes; PIN automático solo con contrato vivo.
- ~~**Marca del tenant en sus correos + automatizaciones con datos completos + outbox atómico**~~ ✅ (#563).
- ~~**Correos automáticos al inquilino activados por defecto**~~ ✅ (#564) — factura emitida, pago recibido, cobro rechazado, contrato firmado, fin de contrato, baja.
- ~~**Preaviso SEPA + avisos al equipo por email + estado del dominio de la plataforma**~~ ✅ (#565); aviso del plazo de preaviso al crear la remesa (#569).
- ~~**Editor de automatizaciones**~~ ✅ (#566) — la página era solo de lectura.
- ~~**Avisos de entrega de Brevo/Resend**~~ ✅ (#567) — rebotes y rechazos visibles en Comunicaciones; lista de espera y retención en el historial.
- ~~**Remitente de la plataforma configurable por tipo de correo, con dirección de respuesta**~~ ✅ (#568).
- Pendiente (menor): adjuntar el PDF del contrato firmado al correo (hoy va un enlace al área de clientes).

### Prioridad recomendada

| #        | Iniciativa                                   | Por qué                                                                       |
| -------- | -------------------------------------------- | ----------------------------------------------------------------------------- |
| 1        | Importador CSV/Excel                         | Sin esto migrar un cliente desde otro software es un muro. Permite vender ya. |
| 2        | WhatsApp real (dunning + avisos)             | Mayor ROI inmediato: cobra más con lo ya construido a medias.                 |
| ~~3~~ ✅ | Move-in self-service + firma electrónica     | Hecho (Plan 3): `/book/[slug]` + `/sign/[token]` + firma simple con rastro.   |
| 4 ✅     | Redsys + Holded                              | Hecho: Holded (export contable) + Redsys (TPV bancario, pasarela alojada).    |
| 5        | Control de accesos real + PWA inquilino      | Completa la experiencia desatendida.                                          |
| 6        | Revenue management (KPIs + pricing dinámico) | Aumenta ingresos del cliente → justifica el precio del SaaS.                  |

> **Antes que cualquier feature**: terminar la configuración operativa del despliegue (Resend, Stripe live, AEAT producción) — sin eso el producto no opera de verdad con un cliente.

> Nota: **API pública + webhooks** ya NO es backlog (Fases 14-15: API keys + webhooks HMAC + scopes + retry + dashboard). La limpieza de `webhook_deliveries` ya es un cron (`WebhooksCleanupService`). El **KPI de inquilinos** se implementó (`GET /analytics/customers` + `<CustomersKpiCard>`).

### Vencimientos y avisos ✅ (2026-10-29)

Apuntar lo que no se puede pasar (dominio, hosting, alquiler del local, seguros, revisiones, licencias, impuestos…) y recibir avisos antes: días a elegir, correo, campana y móvil, a propietarios y gestores, a personas concretas o a correos de fuera (asesoría). Repeticiones, marcar hecho con importe, gasto y justificante, posponer, historial, plantillas (calendario fiscal de la AEAT, revisándolo con la asesoría, y las típicas del negocio), plazos que el sistema ya conoce (certificado de la AEAT, documentos de los locales, suscripción), «Hoy», calendario, resumen semanal y enlace ICS para Google o Apple Calendar. Solo en los planes de pago. Los avisos por Telegram para los tenants llegaron el 2026-12-10 (ver «Avisos al equipo»).

### Revisión de Contratos (#907 y PR B, 2026-11-05)

Arreglos: prórroga por el plazo original, reservas que se convierten por el alta normal, trasteros retenidos por otro inquilino, fianza sin cobrar, condiciones editables tras firmar, historial legible. Mejoras: pestaña Facturas, asistente con primer pago y condiciones, lista con deuda, filtros, CSV y firma en lote, fianza aplicada a facturas con justificante, acceso desde la fecha de inicio, cuota y traslado programados, pantalla de salida, nueva reserva, contrato desde la lista de espera con trastero guardado 48 h, y renovar desde la lista con cuota propuesta.

### Revisión de Inquilinos del panel del tenant (2026-11-05)

- ✅ **PR A (arreglos)**: editar datos, abrir documentos, buscador completo, mandatos sin firmar, avisos de error, borrado con reservas o deuda, alcance por local, deuda y próximo cargo coherentes, envío masivo, duplicados y validación de documentos.
- ✅ **PR B (mejoras)**: fusionar duplicados, cronología, resumen con riesgos, caducidad y petición de documentos, acciones en lote, CSV, vistas del equipo, escribir desde la ficha, borrados recuperables, campañas con la selección, contactos y email de facturación de empresas.

### Avisos al equipo: elegir cuáles y recibirlos por Telegram (2026-12-10, PR pendientes de fusionar)

- ✅ **PR 1**: cada usuario elige por temas qué avisos recibe en el móvil; aviso nuevo de contrato firmado; pagos y problemas de facturación opcionales.
- ✅ **PR 2**: Telegram con un bot de la plataforma, chat personal y grupo del equipo, interruptor por negocio y mensajes con o sin detalle. Pro y Administrador, o extra.
- **Fuera por ahora**: avisos al equipo por WhatsApp (coste por mensaje y plantillas aprobadas); el resumen del día por Telegram.

## Criterio de "MVP listo para vender"

Fases 0 a 4 completas + un subset esencial de la 5 (al menos email transaccional y recordatorios de pago) + Fase 8 mínima para poder cobrar suscripciones.

### Mensajería: revisión (2026-11-06)

- ✅ **PR A**: avisos y bandeja según el alcance por local, un aviso por conversación cada 15 minutos y recordatorio a las 24 h, correo al inquilino medido desde el último correo, hilo por páginas, adjuntos sin volver a descargarse, leído por persona en tickets y mensajes de TrasterOS.
- ✅ **PR B** (12 mejoras): estado y responsable por conversación, notas internas, respuestas guardadas, visto y entrega, responder por correo dentro del hilo, bandeja completa y única, tiempos de respuesta, horario de atención, de mensaje a incidencia o tarea, varios adjuntos, cierre y valoración de tickets y tiempo real.
- **Pendiente**: montar el buzón de entrada real para responder por correo (`DEPLOYMENT §100`).

### Reservas, lista de espera y peticiones de trastero: revisión (2026-11-05)

- ✅ **PR A (arreglos)**: un trastero guardado para otra persona ya no se reserva ni vuelve a la venta (`unitHeldByOther` + `releaseReservedUnit`); dos trasteros liberados a la vez no van a la misma persona; repaso horario de la cola con trastero libre; correo al inquilino al responder sus peticiones; transiciones atómicas y validaciones.
- ✅ **PR B (mejoras)**: quién retiene cada trastero, reservas editables con correos, política de señal, cola manejable (posición, cuenta atrás, avisar, ceder turno, volver), aviso por WhatsApp, limpieza de la cola, demanda, preasignar trasteros con baja, alternativas al cambiar, pasar una solicitud a la cola, bandeja única con responsable, CSV y cifras.

### Segundo análisis de correos y notificaciones (2026-10-01/02, #580–#595) ✅

PIN fuera del historial, baja y consentimiento en comunicaciones comerciales (LSSI), lista de supresión por rebotes y quejas de spam, WhatsApp simulado que ya no finge en producción, segundo recordatorio de impago con enlace de pago y formato legible, avisos al equipo por local y leído por usuario, campañas en segundo plano reanudables, automatizaciones que comprueban si siguen aplicando, correo de factura con la forma de pago, recordatorio de reservas sin firmar o sin pagar, constancia del preaviso SEPA, correos con la marca y el idioma del inquilino, responder a un lead, Comunicaciones paginadas, preferencias de aviso por usuario e historial de correos de la plataforma. CI del API en 5 trozos (#596).

### Plantilla «OnePageMovil» para la web pública (2026-10-02, #597) ✅

Sexta plantilla de Web Premium pensada para móvil (estructura y estilo inspirados en una web del sector, con textos e imágenes propios).

### Auditoría de facturación (2026-10-02/03, #598–#607) ✅

Bloqueos en todo lo que mueve dinero, Holded sin duplicados, remesas SEPA sin doble cobro, anular una factura emitida con rectificativa, Veri\*Factu conforme (huella oficial y cadena por emisor), fianza en un justificante aparte, abono automático al reembolsar con límites, casos límite de la recurrente, fecha de emisión local y Holded de la plataforma sin duplicados.

### Segunda auditoría de facturación (2026-10-03/04, #608–#614) ✅

Serie propia de rectificativas, redondeo simétrico, abonos que compensan, tarjeta de los inquilinos desactivada, el tenant elige dónde emite (app o Holded, por año), precios de suscripción con IVA incluido o +IVA, NIF único, suscripciones emitidas por el negocio propio, reembolsos y contracargos de suscripción con su abono y exportación para la asesoría del tenant (facturas, cobros y fianzas).

### Fianza: sin fianza y en efectivo (2026-10-04, #615) ✅

Inquilinos marcados sin fianza y fianza cobrada en efectivo en el local (el acceso llega al pagar la 1ª factura; la fianza queda en «Hoy» hasta registrar su cobro).

**Pendiente antes de activar Veri\*Factu en producción**: marcar el negocio propio (mismo NIF que la SL) y subir su certificado; decidir qué hacer con las facturas emitidas con la huella antigua; en Stripe, TaxRate si se cobra «+IVA» y el evento `charge.dispute.closed` en el webhook.

### Configuración reorganizada (2026-10-04) ✅

Las 16 pestañas en fila pasan a un menú lateral agrupado por tema (Tu cuenta, Empresa, Facturación y cobros, Web pública y portal, Comunicación, Suscripción, Integraciones) con página de inicio que enlaza también los ajustes de cada módulo. «Facturación a inquilinos» se divide en Facturación, Cobros y Contabilidad; el dominio propio sale de Marca; la verificación en dos pasos personal pasa a Perfil y el informe mensual a Correo.

### Nuevo motor de precios (2026-10-04/06, #622–#629) ✅

Todo es **sugerencia**: el sistema nunca cambia un precio ni crea una oferta por su cuenta (decisión de Jota).

- **Datos de la competencia** (#622): contacto y cómo se consultó, distancia, inventario completo o total conocido, promoción, fianza/alta/seguro obligatorio, características, histórico de cada trastero (`competitor_unit_observations`) y botón «Revisar». La ocupación de un competidor solo cuenta si su inventario está completo.
- **Motor único** (#623, `analytics/pricing-engine.ts`): precio de mercado del tamaño exacto (curva precio/m² ponderada por antigüedad y cercanía) × posicionamiento del local × demanda (ocupación frente a la objetivo, lista de espera, ocupación de la competencia), con límites (cambio máximo, mínimo/máximo del tipo, espera entre cambios) y confianza. El tiempo vacío ya no baja el precio: sugiere una oferta. Botón «Estrategia de precios».
- **Ofertas por trastero** (#624): meses gratis para un trastero concreto, de un solo uso y con caducidad, que el asistente de contrato y el portal proponen. Factor «ritmo de alquiler de la competencia».
- **Precio comparable** (#625): lo que paga un cliente el primer año (seguro y alta incluidos, promoción descontada), ajustado por las características del local; factor «tu ritmo de alquiler».
- **Motivo de pérdida de los contactos** (#628) y su efecto en la sugerencia; **tendencia del mercado** y **efecto de tus cambios de precio** (#629), informativos.

### Reserva online más sencilla (2026-10-05, #627) ✅

Con un solo local no se pide elegirlo; todos los datos son obligatorios (salvo el código de referido) y se marca en rojo lo que falta.

### Revisión del panel de administración (2026-10-07, #630–#636) ✅

- **Vigilancia operativa** (#630): tareas programadas vigiladas (`cron_heartbeats`, avisa de las atrasadas), aviso al tenant cuando caduca su certificado de la AEAT (30/15/7 días), página «Facturación de los tenants» (rechazos y esperas de la AEAT, Holded para revisar) y «Hoy» del admin ampliado.
- **Configuración y adopción del tenant** (#631): pestaña «Configuración» en la ficha (solo lectura, sin secretos), checklist de puesta a punto de 11 puntos y señales de adopción de expedientes, dominio propio y Web Premium.
- **Uso por tenant** (#632): reputación de correo (rebotes y quejas), tokens y coste de IA y espacio en MinIO por tenant.
- **Novedades dentro de la app** (#633): el super admin publica novedades (Markdown) y el tenant las ve con contador de no leídas.
- **Soporte más ágil** (#634): tiempo de primera respuesta, indicadores y respuestas guardadas.
- **Exportar los datos del tenant** (#636): Excel con 13 hojas, desde Configuración (propietario) o desde la ficha del tenant (super admin).

### Gestores de cartera y viviendas (2026-10-07/08, #635–#653) ✅

A raíz de un administrador que gestiona ~200 trasteros y 3 viviendas por cuenta de una propietaria. Una PR por punto, en este orden: A1 → A6, B1–B4, A7 y C1–C5.

**A. Mejoras para todos**

- ✅ **A1 — Facturas exentas bien declaradas**: tipo fiscal por línea (con IVA / exenta E1–E6 / no sujeta N1–N2). Veri\*Factu declara las exentas como `OperacionExenta` (antes toda línea al 0 % salía como no sujeta), el PDF lleva la mención legal y el libro de IVA, el 303 y las exportaciones las separan.
- ✅ **A2 — Activar en bloque los contratos importados**: al terminar la importación, «Activar los N contratos»: activos con su fecha de alta original, trastero ocupado, fianza retenida si ya estaba cobrada, sin firma ni avisos al inquilino, y la factura mensual empieza el día indicado.
- ✅ **A3 — Importar mandatos SEPA** (CSV/Excel): Remesas SEPA → «Importar mandatos». Inquilino por email o documento, IBAN validado, BIC, fecha de firma; conserva la referencia original y, si ya se cobró algún recibo, el mandato queda recurrente (RCUR). Quien ya tiene mandato activo se omite salvo «crear igualmente» (lo sustituye).
- ✅ **A4 — Certificado de un administrador o gestoría apoderada**: si el NIF del certificado (o la entidad que lo emite) no es el del tenant, los envíos a Veri*Factu llevan `<Representante>` en la cabecera, y las consultas `IndicadorRepresentante`. El nombre del representante se puede corregir en Ajustes → Veri*Factu. De paso se corrigió la consulta de estado a la AEAT, que no seguía el esquema.
- ✅ **A5 — Recibos devueltos**: Facturación → Cobros por banco → «Recibos devueltos». Devoluciones bancarias (N43 o a mano), contracargos, domiciliaciones devueltas y fallos tardíos de GoCardless, más los adeudos rechazados al confirmar una remesa; lo que sigue sin cobrar de cada factura; filtros por periodo, tipo y local y exportación a Excel.
- ✅ **A6 — Conciliación N43 automática** (opcional por tenant, desactivada por defecto): al importar, un abono con el importe pendiente exacto de UNA factura y su número en el concepto se concilia solo; queda marcado «Automática» y se puede deshacer. Las devoluciones siguen siendo a mano.
- ✅ **A7 — Retención de IRPF por contrato**: el total y el IVA de la factura no cambian (es lo que va a Veri\*Factu); se cobra el total menos la retención. PDF con «Total a pagar», columna en la exportación para la asesoría.

**B. Add-on «Viviendas» (15 €/mes, sin límite)**: tipo de inmueble vivienda con facturación exenta, plantilla de contrato de vivienda, registro del depósito de la fianza en la comunidad autónoma y subida por aniversario con el índice que indique el tenant.

- ✅ **B1 — Extra «Viviendas»** (`housing`, 15 €/mes, fuera de los planes): un tipo de unidad puede ser vivienda; su alquiler se factura exento de IVA (E1, art. 20.1.23.º LIVA).
- ✅ **B2 — Contrato de vivienda**: plantilla propia (base LAU de la aplicación o la del tenant), separada de la de trasteros.
- ✅ **B3 — Depósito de la fianza** en el organismo autonómico: organismo, fecha, resguardo, justificante y devolución; aviso en «Hoy».
- ✅ **B4 — Actualización anual de la renta** en el aniversario con el % del tenant (solo viviendas o todo); el sistema propone y el gestor aplica o descarta.

**C. Plan «Administrador» (349 €/mes)**: todo Pro más varios propietarios en una cuenta, con emisor por propietario (serie, cadena Veri\*Factu y certificado propios), liquidación mensual al propietario por correo e informes fiscales por propietario. Fuera de la primera versión: acreedor SEPA y Holded por propietario, liquidación en PDF/Excel y la factura de honorarios del administrador.

- ✅ **C1 — Propietarios y plan Administrador (349 €)**: cada local pertenece a un propietario (NIF, cuenta, honorarios); el contrato guarda el propietario al crearse.
- ✅ **C2 — Facturas a nombre de cada propietario**: serie propia, cadena Veri\*Factu propia y sus datos en el registro y en el PDF; se envían con el certificado del administrador como representante.
- ✅ **C2b — Certificado propio del propietario**: si lo sube, sus facturas se envían con el suyo; si no, con el del administrador.
- ✅ **C3 — Liquidación mensual al propietario por email**: lo cobrado de sus contratos menos tus honorarios con IVA y los gastos de sus locales.
- ✅ **C4 — Informes fiscales por propietario**: libro de IVA, 303, 347 y exportaciones separados por emisor.
- ✅ **C5 — Plan Administrador a la venta**: cuarta tarjeta en precios (349 €/mes o 3.490 €/año).

### Web de TrasterOS (2026-10-08, #649, #654–#656) ✅

Todo se gestiona desde panel admin → Comunicación → **Web de TrasterOS**.

- **Oferta fundador configurable** (#649): textos y activar/desactivar (desactivada por defecto).
- **Portada renovada** (#654): sección «Hecho para cómo trabajas» (operadores, administradores de cartera, viviendas), funcionalidades y preguntas nuevas, header azul y logo configurable.
- **Formulario de contacto** (#655): email de destino y campos configurables; los mensajes llegan por correo (responder contesta al visitante) y quedan en una bandeja del panel.
- **Menú desplegable, tarjetas con hover y pie gestionable** (#656): menú Producto/Soluciones/Precios/Recursos (nuevas secciones en `apps/web/src/components/public/site-nav.ts`), tarjetas de funcionalidades en azul al pasar el ratón y pie amplio con columnas de enlaces, contacto y redes editables.

**Tras desplegar**: poner el email del formulario, revisar el pie y el logo, y el precio del plan Administrador en `/admin/plans`.

### WhatsApp Business en la web del tenant (2026-10-14, en curso)

Extra que solo se vende aparte (`whatsapp_business`). Decisiones de Jota: el tenant conserva su número en la app del móvil (**coexistencia** → TrasterOS tiene que ser **Tech Provider** de Meta; el trámite está en marcha y mientras tanto se desarrolla con WhatsApp simulado), la IA del asistente de WhatsApp es **propia** (configurada en el admin; por tenant, «IA de TrasterOS» con límite mensual por respuesta o «su propia clave»; al pasarse, cambio automático a su clave si la tiene; proveedores Anthropic, OpenAI, MiniMax y compatible con OpenAI) y las reservas por chat terminan con el enlace de firma y pago de la web.

- ✅ **PR 1 — número, bandeja y botón en la web**: credenciales del número por tenant (cifradas), webhook único que asigna cada mensaje al tenant por su número, contactos nuevos como leads de origen «whatsapp», bandeja en el panel con respuesta del equipo (ventana de 24 h) y avisos de entrega, botón flotante en la web pública.
- ✅ **PR 2 — asistente de IA**: IA de WhatsApp de la plataforma (admin) y modo por tenant, límite mensual por respuesta con cambio automático a la clave propia, proveedores Anthropic/OpenAI/MiniMax/compatible con OpenAI, respuestas con los datos públicos del negocio (locales, horarios, tamaños, precios con IVA, disponibilidad, promoción, preguntas frecuentes e indicaciones del tenant) y enlace de reserva, paso a una persona y pausa cuando responde el equipo.
- ✅ **PR 3 — reservas por chat + plantillas**: el asistente pide los datos, los confirma y crea la reserva online (trastero retenido 72 h) enviando el enlace de firma y pago; plantillas aprobadas desde la bandeja pasadas 24 h; recordatorio por WhatsApp de las reservas sin terminar (texto o plantilla; si no se puede, el correo de siempre).
- ✅ **RGPD de las conversaciones**: anonimización (inquilino y tenant), exportación y borrado a los 365 días sin movimiento.
- ✅ **Lo que pide Meta para aprobar la plataforma**: apartado de WhatsApp e IA en la política de privacidad, página pública de eliminación de datos (`/eliminar-datos`) y aviso de asistente automático en su primera respuesta.
- ✅ **Mejoras**: fotos, audios, vídeos, documentos y ubicaciones en la bandeja (y enviar fotos o PDF), plantillas aprobadas elegidas de una lista, textos fijos en el idioma del cliente (español o inglés) y resumen del WhatsApp (asistente frente a equipo, reservas, primera respuesta).
- ⏳ **PR 4 — alta integrada de Meta con coexistencia** (cuando Meta apruebe la plataforma).

### Cobro con tarjeta: Redsys o Stripe del tenant, ambos automáticos (2026-10-15, #678–#682) ✅

Decisiones de Jota: el tenant elige cobrar la tarjeta con **Redsys** o con **su propia cuenta de Stripe** (Connect Express, cobros directos en su cuenta) y en los dos el cobro es automático cada mes. Comisión de la plataforma **2 % por defecto**, configurable en el panel admin («Cobros de los tenants»), solo sobre la factura (no sobre la fianza).

- ✅ **PR 1** — cuenta de Stripe del tenant (registro, estado, panel de Stripe, desconectar) y elección del proveedor de tarjeta.
- ✅ **PR 2** — cobros, tarjetas y reembolsos en la cuenta del tenant con la comisión; con la tarjeta por Stripe, Redsys queda para Bizum.
- ✅ **PR 3** — webhook de las cuentas conectadas (`/webhooks/stripe-connect`): cobros, reembolsos, disputas, estado de la cuenta y desautorización.
- ✅ **PR 4** — Redsys con **pago por referencia**: el inquilino guarda la tarjeta al pagar y las siguientes facturas se cobran solas.
- ✅ **Revisión** (#682): cobro recuperado si se corta la respuesta de Stripe, tarjetas no cobrables saltadas, sin doble Checkout con un pago pendiente, Redsys sin respuesta resuelto por la notificación y días en hora de España.

### Cupones sobre el pago al contratar (2026-10-16, #683–#687) ✅

A diferencia de las promociones (que descuentan todas las cuotas), el **cupón descuenta el pago que se hace al contratar**: %, € fijo o **meses gratis** («contrata 3 y paga 2»). Condiciones: tipos de trastero, locales, meses mínimos, importe mínimo, solo clientes nuevos, un uso por cliente, fechas y usos. Nunca la fianza ni el seguro.

- ✅ **PR 1** — cupones y su cálculo (página `/coupons`).
- ✅ **PR 2** — primer pago por adelantado de 1, 3, 6 o 12 meses con el cupón; después la facturación vuelve a ser mensual. Con prepago semestral/anual con descuento se aplica el mejor.
- ✅ **PR 3** — cupón y meses en la reserva online, la firma, el portal (trastero adicional) y el alta de contrato del panel, con resumen del primer pago.
- ✅ **Revisión** (#687): un cupón que deja el alquiler a 0 € ya no bloquea la reserva (la factura queda pagada y se da el acceso), opción «un solo uso por cliente», cupón y descuento manual no se combinan, el resumen público no revela si un email es cliente.

### sitemap.xml válido (2026-10-20) ✅

El de la plataforma y el del dominio propio de cada tenant se generan con `renderSitemap` (shared): `loc`, `lastmod`, `changefreq`, `priority` y después los enlaces de idioma con `x-default` (Next.js los escribía antes de `lastmod` y el documento no validaba contra el esquema de sitemaps.org). `app/sitemap.ts` pasa a `app/sitemap.xml/route.ts`. Las páginas de ciudad llevan también su versión en inglés.

### Apps móviles (2026-10-22, decisión de Jota)

Sin app nativa por ahora: el portal del inquilino y el panel del equipo siguen como **PWA** instalables (el panel del super admin, solo escritorio). Se pasará a una app de tienda **solo** si un cliente exige estar en la App Store o cuando la apertura con el móvil pase a NFC/Bluetooth; entonces, **Capacitor** (envolver la web, no reescribirla), llegando con funciones nativas (push, cámara, NFC) para pasar la revisión de Apple. Como mucho dos apps: inquilino (la que aporta en la tienda; una única app con la marca del tenant dentro) y equipo; nunca la del super admin. Descartado: app nativa en Swift o React Native.

- **Push para el equipo (este)**: las notificaciones de la campana que piden actuar llegan también al móvil u ordenador de cada usuario que lo active (Configuración → Perfil → Avisos), solo de sus locales.

### Puesta en marcha del tenant nuevo (2026-10-22, decisiones de Jota) ✅

Análisis del onboarding: el tenant nuevo no veía lo que bloquea operar (serie de facturación, datos fiscales, cómo le pagan los inquilinos) y el checklist del Resumen era corto. Decisiones: checklist mejorado (no un asistente paso a paso) y el NIF no se pide en el registro (va en el checklist).

- ✅ **#788** — sin bloqueos: el registro crea la serie de facturación por defecto (el bootstrap la añade a quien no tenga), el login recuerda la empresa en el navegador (o la toma de `?tenant=`), «Subdominio» pasa a «Identificador de tu empresa» con su uso explicado, el identificador sale tras registrarse y en los correos de verificación y bienvenida (que ahora lleva a los primeros pasos y a la web pública) y «Reenviar email» funciona tras registrarse.
- ✅ **#789** — **Puesta en marcha** en dos bloques, deducida de lo configurado. Imprescindible: local, tipos con precios (a la pestaña Tipos del primer local), trasteros, datos de la empresa, serie (solo si falta), cómo te pagan, inquilinos y primer contrato, con «Importar» donde se puede. Recomendado: logo y color, cláusulas del contrato, equipo y Veri*Factu (no en modo Holded). Tarjeta en el Resumen y en el inicio del móvil (se oculta al completar lo imprescindible) y página Configuración → Empresa → Puesta en marcha; página nueva **Datos de tu empresa**. Las facturas a inquilinos llevan como emisor la razón social y el domicilio fiscal (antes, el nombre comercial y sin domicilio), y Veri*Factu envía la razón social.
- ✅ **#790** — Resumen compacto hasta el primer contrato (sin gráficos a cero, con un aviso de cuándo salen), página **Cómo funciona** (`/help`, en el pie del menú: alquilar, cobrar cada mes, impagos, bajas y fianzas, web y nuevos clientes, área de clientes) y fin de la prueba más claro: el banner avisa en la última semana de que pasará al plan Gratis y enlaza a elegir plan, y los correos de fin de prueba dicen cuántos trasteros, locales o usuarios tiene frente a lo que permite el plan Gratis (lo conserva todo, pero no puede crear más).

### Analítica de la web y del marketing del tenant (2026-10-21, decisiones de Jota) — en curso

Saber de dónde vienen los clientes de la web del tenant (Instagram, Facebook, Google Ads, un portal, una promoción) y juntar en el panel los datos de Google Analytics, los anuncios, las redes y la ficha de Google. Principio: lo que medimos nosotros es completo y llega hasta el dinero (contrato firmado y pagado); lo de fuera se importa como resúmenes diarios y se enseña al lado.

- ✅ **#782** — origen guardado en el navegador (30 días, sin datos personales): utm del enlace, clics de anuncios (`gclid`/`fbclid`/`msclkid`/`ttclid`) o la web de la que viene. La reserva, el contacto de la web y las landings lo usan aunque el visitante entrara por la portada.
- ✅ **#783** — analítica propia de toda la web: páginas vistas y clics de contacto (llamar, WhatsApp, email, cómo llegar) con su origen, sin cookies de terceros; página **Marketing → Visitas de la web** (visitantes, contactos, reservas con comparación, visitantes por día, embudo por origen hasta ingresos con el gasto del canal, páginas más vistas, clics de contacto, dispositivo).
- ✅ **#785** — Google Analytics 4 por la cuenta de servicio de la plataforma (la de Search Console; activar Google Analytics Data API): el tenant la añade como «Lector» en su propiedad y pega el ID; sesiones, interacción, páginas vistas y eventos clave por origen, junto a lo nuestro en Marketing → Visitas de la web. Web Premium.
- ✅ **#786** — rendimiento de los anuncios: la sincronización guarda impresiones, clics y conversiones de Google Ads y Meta Ads por día (`ad_metrics_daily`); tarjeta «Anuncios» en Marketing → Rendimiento con CTR, coste por clic y el coste por reserva real (contactos y reservas con el origen de la campaña).
- ✅ **#787** — **Marketing → Resumen**: el mes (el pasado por defecto) frente al anterior — visitantes, llamadas/WhatsApp, contactos, reservas, firmadas, cobrado, gasto, clics de anuncios, sesiones de GA4 y clics desde Google —, el embudo por origen y hasta 5 consejos de qué hacer (gasto sin reservas, reservas sin firmar o sin pagar, visitas sin contactos, caída o subida de visitas, canal más rentable, lo que falta conectar). Correo «Tu marketing en <mes>» a los propietarios el día 4 (activado por defecto, solo si hubo actividad; se apaga en la página).
- **PR 6** — Google Business Profile (visitas de la ficha, llamadas, cómo llegar, reseñas). Requiere OAuth y que Google apruebe el acceso del proyecto a sus APIs (gestión de Jota, pedir ya).
- **PR 7** — Instagram y Facebook orgánico (Web Premium; decisiones de Jota: dentro de Web Premium y también en el Resumen de marketing), con el token que pega el tenant (usuario del sistema de su Business Manager, no caduca); revisión de la app por Meta cuando haya uso. **7a (#791)**: conexión (página y su Instagram; con varias páginas se elige), descarga diaria de seguidores, nuevos seguidores, alcance, visualizaciones, visitas al perfil, clics a la web e interacciones por red y día, y publicaciones de 90 días con sus cifras; cada métrica se pide aparte para que una que Meta retire salga vacía sin romper el resto (Meta cambió `impressions` → `views` en Instagram y `page_fans`/`page_impressions` → `page_follows`/`page_media_view` en Facebook en 2025). **7b (este)**: Marketing → Redes sociales con 7/30/90 días: seguidores y su cambio, alcance, visualizaciones, interacciones, visitas al perfil y clics a la web por red frente al periodo anterior (las que Meta no da en esa red no salen), alcance por día, «De las redes a tu web» (visitantes, contactos y reservas con origen Instagram/Facebook) y las 6 mejores publicaciones por alcance. En el Resumen de marketing y su correo: alcance y seguidores en redes, y consejos (≥500 de alcance sin visitas a la web desde redes; alcance +30 %; conectar si tiene Web Premium y no lo ha hecho).
- ✅ **Revisión de Marketing en 3 PR (2026-11-16)**: #966 seguridad y atribución sin dobles, #967 fallos medios y menores, y la PR 3 con las mejoras: canal guardado en el contacto, enlace de seguimiento, cupón y presupuesto por canal, orígenes sin canal, primer o último contacto y embudo completo en Rendimiento, el año pasado en el Resumen, embudo de la reserva, horas de contacto, demanda y notas en Visitas, «Conectar con Facebook», avisos de conexión rota, y en el chat de la web reserva por formulario, visitas, presupuestos, responsable y «Probar el asistente» (DEPLOYMENT §148–§150).
- ✅ Conversiones a Google Ads y Meta **desde el servidor** (PR 3): los contratos firmados de quien llegó por un anuncio, con el clic guardado solo si acepta todas las cookies; sin scripts de terceros en la web del tenant.
- Pendiente: enlaces por canal a cualquier página (hoy, la portada con `trackingUrl`, la reserva y las landings); el botón de WhatsApp aún no lleva el origen.
- Fuera por ahora: Looker Studio incrustado y scraping de redes.

### Extra «SEO local» (2026-10-21, decisiones de Jota) — en curso

Extra de pago aparte (`local_seo`, 12 €/mes) para quien quiere salir en Google en su ciudad y alrededores. Lo básico de SEO (sitemap, robots, datos estructurados, canónicas, Search Console y GA4) sigue para todos, y el título/descripción de portada, precios y contacto y el blog siguen en Web Premium.

1. ✅ **Extra y bloqueo**: páginas de zona (texto propio + zonas cercanas) y revisión de SEO; cortesía para quien ya las usaba.
2. ✅ **Textos con IA**: botón «Redactar con IA» en cada página de zona con los datos reales del local (dirección, tamaños, precios, horario); el tenant revisa y publica.
3. ✅ **Seguimiento de posiciones con Search Console**: el tenant añade nuestra cuenta de servicio como usuario de su propiedad; búsquedas por las que sale, posición media, clics e impresiones, evolución por página de zona y avisos si una página cae.
4. ✅ **Informe mensual**: posiciones y su cambio, clics, páginas que más traen y qué mejorar; en el panel y por correo el día 3 (Google publica los datos con 2-3 días de retraso).

### Páginas de zona para Google (2026-10-20) ✅

`/trasteros-en-<zona>` con texto propio (Web Premium): introducción, zonas a las que da servicio, preguntas propias y título/descripción para Google por ciudad; zonas cercanas sin local (máx. 10, se indexan con ≥120 palabras y dicen cuál es el local más cercano). Sin páginas duplicadas: con un solo local la ciudad lleva a la portada (y la ficha apunta a ella como canónica); con un solo local en una ciudad, la ciudad lleva a la ficha, que muestra el texto. Datos estructurados de cada local con coordenadas, horario, zonas servidas y preguntas; enlaces a las páginas de zona en el pie de las 9 plantillas. Panel: Configuración → Web pública → Páginas de zona (estado de cada página y avisos de texto corto). **Pendiente**: que el perfil de Google Business de cada local enlace su página de ciudad (lo hace el tenant).

### Landings de promoción (2026-10-16, #689–#691) ✅

Incluidas en **Web Premium**. Páginas propias por promoción con el estilo de la plantilla del tenant, en `/promo/<nombre>` del dominio propio (`/s/<slug>/promo/<nombre>` en la plataforma). Cupón opcional; apagada o caducada lleva a la portada.

- ✅ **PR 1** — landings y editor (textos, foto, ventajas, condiciones, cupón, locales y tamaños, secciones, fechas, SEO; duplicar para la siguiente promoción). «Reservar» lleva el cupón y los meses a la reserva.
- ✅ **PR 2** — de dónde vienen: un enlace por origen (flyer, QR, Instagram/Facebook, Google Ads, portal…) como canal de marketing con su enlace corto y QR descargable; visitas por origen y variables de seguimiento hasta la reserva.
- ✅ **PR 3** — resultados por landing: visitas, visitantes, reservas, firmadas, pagadas, ingresos del primer pago y usos del cupón, por origen.

### Análisis de la web pública (2026-10-17, #696–#699) ✅

Revisión a fondo de las webs de los tenants, la reserva, la firma y las landings.

- ✅ **#696 (grave)** — reservar con el email de un inquilino existente ya no da acceso a su área de clientes: el enlace de firma se envía a su email (también en el asistente de WhatsApp); emails sin mayúsculas.
- ✅ **#697** — las páginas públicas llaman al API por la red interna con `INTERNAL_API_TOKEN` y no comparten un único límite por IP; caché de dominios acotada; el banner de promoción no anuncia recompensas de referidos ni ofertas de un trastero.
- ✅ **#698** — inglés en el dominio propio (`/l/<idioma>`), viviendas sin IVA en la web, cada local solo con sus tamaños, precio anunciado = trastero más barato disponible (el que se cobra), reserva sin locales inactivos.
- ✅ **#699** — fecha de entrada en hora de España (máx. un año vista), robots.txt y sitemap.xml del dominio propio, `/l/es` dentro del dominio propio y precios con céntimos.
- Riesgos aceptados: reservas falsas a nombre de otro inquilino (sin acceso, retienen el trastero 72 h), fechas de entrada pasadas por el API e inflar las visitas de las landings.

### Revisión de pagos y facturación (2026-10-17, #701–#704) ✅

Revisión de Stripe, Stripe Connect, Redsys, GoCardless, remesas SEPA, N43, dunning, recurrente y facturación del SaaS. No se encontró ningún camino que contabilice dos veces una factura; sí cobros que podían repetirse y estados que se quedaban colgados.

- ✅ **#701 (alto)** — cobros sin respuesta de la pasarela: Stripe (red o 5xx) y Redsys con tarjeta guardada quedan **en curso** (no fallidos) y no se vuelven a cobrar; un `requires_action` sin el cliente se cancela; repaso cada 15 min (`payments.stale-charges`) que busca el cobro en Stripe por el `paymentId` y caduca las órdenes de Redsys sin noticias en 24 h.
- ✅ **#702** — confirmar una remesa SEPA (del tenant y de la plataforma) se puede reanudar si se corta a medias sin cobrar dos veces; la de la plataforma ya no se confirma dos veces con un doble clic; un tenant domiciliado con el adeudo en remesa ya no sale como moroso.
- ✅ **#703** — el dunning no reclama facturas anuladas con rectificativa o reembolsadas ni justificantes de fianza; los reintentos de cobro no se gastan en rechazos previos a la pasarela.
- ✅ **#704** — aviso al equipo si no se pudo emitir la rectificativa de un reembolso (y un borrador anterior se sustituye); una orden de Redsys pendiente se rehace si cambió lo pendiente; la conciliación N43 automática no toca facturas en remesa o con cobro en curso.
- Pendiente (no bloqueante): un cobro de GoCardless sin respuesta de su API sigue contando como fallido (sus avisos no traen nuestro id de pago para recuperarlo).

### Revisión de la web pública del tenant (2026-10-17, #705–#712) ✅

Segunda pasada a las webs de los tenants (plantillas, landings, reserva, firma, SEO).

- ✅ **#705** — smoke Playwright que abre las 9 plantillas (portada, ficha, inglés, blog y landing).
- ✅ **#706** — aviso legal, privacidad y cookies del tenant (generados con sus datos de facturación, editables en Configuración → Textos legales) y GA4 del tenant solo con consentimiento.
- ✅ **#707** — la valoración y la vuelta del pago con Redsys con la marca del negocio.
- ✅ **#708** — selector de idioma en todas las plantillas, `lang="en-GB"` y `/l/en/precios|contacto`.
- ✅ **#709** — las subpáginas (local, blog, landing, reserva, firma) con el aspecto de su plantilla.
- ✅ **#710** — interruptor de preguntas frecuentes, sitemap con inglés/landings/`lastmod` por entrada y 5xx (no 404) si el API cae.
- ✅ **#711** — fotos redimensionadas y en AVIF/WebP (`MINIO_PUBLIC_URL` como argumento de build del web).
- ✅ **#712** — páginas por ciudad `/trasteros-en-<ciudad>` para negocios con varios locales.

### Revisión del portal del inquilino (2026-10-17, #714) ✅

- ✅ La web descartaba el `code` de los errores del API (`apiFetch` y el cliente admin): ninguna comprobación por código funcionaba (avisos de método de pago, trastero repetido, 2FA…).
- ✅ Portal: lo pendiente con retención de IRPF, fecha local al contratar un trastero adicional, aviso al equipo al anular la baja o aceptar una oferta de retención, vuelta de GoCardless sin el token en la URL, sesión que deja de valer con el negocio suspendido, cambiar la contraseña pide la actual, IVA real (vivienda 0 %) en «Contratar trastero» y lista de espera.

### Revisión del panel del tenant (2026-10-18, #715–#716) ✅

- ✅ La lista de trasteros se cortaba en 50 (trasteros, local, editor y visor de planos, alta de contrato, traslado).
- ✅ Alcance por local en búsqueda, calendario, «Hoy», impagos, tareas, incidencias, gastos, mantenimiento y solicitudes; el selector de local de la cabecera filtra ya facturas, pagos, caja, tareas, incidencias, gastos, accesos, impagos, lista de espera, solicitudes, renovaciones, mantenimiento, calendario y «Hoy».
- ✅ Fianza prerrellenada desde el tipo de trastero, fechas locales y botones de la ficha de factura según el caso.

### Listas paginadas del panel (2026-10-18, #717) ✅

- ✅ Inquilinos, contratos, facturas, pagos, contactos, tareas, incidencias y gastos con «Cargar más» y búsqueda en el servidor; los desplegables de inquilino buscan en el servidor (antes solo ofrecían los 50-100 primeros).

### Portal del inquilino: su cuenta, facturas, accesos, ofertas y uso (2026-10-20, #761–#766) ✅

- ✅ **#761** — «Mi cuenta» en el inicio del portal: cuota con IVA, cómo paga, próximo cargo, cobro en curso y deuda con los pasos del escalado; un enlace nuevo ya no queda tapado por una sesión guardada.
- ✅ **#762** — Facturas con concepto, trastero, periodo y desglose, motivo del rechazo, reintentar y «Pagar todo».
- ✅ **#763** — Accesos suspendidos con su motivo y el código oculto hasta pulsar; «Pagar y recuperar el acceso».
- ✅ **#764** — Las propuestas de Oportunidades llegan al portal como ofertas («Me interesa» avisa al equipo, nada se contrata solo) y «Mis extras».
- ✅ **#765** — Quién usa el área de clientes (columna, filtro y vista «con deuda y sin portal»), envío del acceso en bloque y cifra en Hoy.
- ✅ **#766** — Avisos enviados en el portal, borrar o elegir el método de pago por defecto y arreglos menores.

### Panel del tenant: cuenta del inquilino, cobros del mes y venta (2026-10-19, #754–#759) ✅

- ✅ **#754** — Inquilinos en tabla con cuota, cómo paga, deuda, próximo cargo, último pago y último contacto; filtros, columnas y vistas guardadas. Estado de cuenta en la ficha (deuda y escalado, próximo cargo desglosado, historial único).
- ✅ **#755** — «Cobros del mes» (lo que se espera cobrar, cobrado y pendiente por forma de pago), «Deudores» (deuda por inquilino con antigüedad) y planes de pago (cuotas; mientras se cumplen, no se reclama, no se reintenta el cobro ni entra en remesa).
- ✅ **#756** — Señales del portal (el inquilino mira el seguro, otro trastero o el pase nocturno y no contrata) y «Oportunidades» por tipo con el motivo; proponer por correo o WhatsApp en un clic (nunca se aplica solo).
- ✅ **#757** — «Hoy» con cifras del mes y pestañas Cobros / Operación / Comercial / Actividad (lo ocurrido en 48 h).
- ✅ **#758** — Presupuesto a un contacto (tamaño, meses, cupón y seguro, con IVA) con el enlace a la reserva online ya rellenada.
- ✅ **#759** — Extras por inquilino («a quién le falta» el seguro, el cobro automático…) y, en la ficha, llamar, WhatsApp y nota rápida.

### Panel admin: visión de los tenants, pagos y venta de extras (2026-10-19, #747–#752) ✅

- ✅ **#747** — Tenants en tabla con columnas de negocio (aporta/mes, extras, modo de cobro, próximo cobro o deuda, salud, último acceso, seguimiento, uso, propietario), orden, columnas elegibles, filtros, vistas rápidas y guardadas, CSV; búsqueda global ⌘K.
- ✅ **#748** — Estado de cuenta en la ficha (deuda y escalado, próximo cargo desglosado, extras aparte, historial único), «Cobros pendientes» y «Calendario de cobros».
- ✅ **#749** — Cortesías con fecha de fin y prueba gratis de un extra (7/14/30 días; al contratarlo se queda sin fecha; avisos al tenant y al super admin; salen en «Hoy»).
- ✅ **#750** — Señales de interés (el tenant entra en una función que no tiene), «Oportunidades» por extra (interés + reglas de uso) y «Proponer» en un clic (correo, prueba gratis, conversación y seguimiento).
- ✅ **#751** — «Hoy» con cifras (MRR, cobrado 7 días, pendiente, pruebas, suspendidos, altas) y pestañas Negocio / Operación / Actividad; avisos comerciales por Telegram/Slack cada hora.
- ✅ **#752** — Simulador de cuota (plan + extras + ciclo + cupón, con IVA) que se envía como propuesta; ayuda para arrancar en la prueba según el uso (días 3, 7 y 12).
- Otros de la sesión: #745 (m² al editar un trastero y precios «sin IVA» en el panel) y #746 (cabecera de la web pública con el color de la marca).

### Análisis completo de la aplicación (2026-10-18, #735–#744) ✅

- ✅ **#735** — un cobro en marcha (adeudo SEPA que liquida en días o remesa sin confirmar) ya no es un impago: no vence la factura, ni se reclama, ni se recarga, ni se corta el acceso, ni caduca la reserva online. Pagar una factura solo devuelve el acceso si no queda otra impagada por la que se cortó. Recargo por mora sobre lo pendiente. Aviso al equipo si falta la serie y no se puede emitir la 1.ª factura.
- ✅ **#736** — el cron que retira los descuentos de retención no corría en producción (faltaba en el worker); test que lo impide en adelante. Los ficheros de informes y exportaciones caducados se borran de MinIO.
- ✅ **#737** — un tenant suspendido queda en **solo lectura** (puede pagar, pedir ayuda y gestionar su cuenta); su web no acepta reservas y sus inquilinos no entran al área de clientes. El pago lo reactiva solo. _Decisión de Jota._
- ✅ **#738** — la supresión RGPD del inquilino borra todo lo que lleva sus datos (accesos revocados, mensajes, notas, correos, su contacto previo, solicitudes, lista de espera, valoraciones, fotos de inspección); se conservan facturas, firma, preavisos SEPA y el mandato (dado de baja) como prueba.
- ✅ **#739** — la baja desde el panel lleva fecha (hoy + preaviso por defecto) y el contrato se finaliza solo al día siguiente (desactivable en Plantilla de contrato). La lista de espera da 48 h a cada aviso y luego pasa al siguiente.
- ✅ **#740** — borrar un trastero con historia o un local con contratos en vigor da 409 claro (no 500); el asistente IA cotiza las viviendas sin IVA; la web cierra la sesión de una empresa dada de baja.
- ✅ **#741** — diálogos propios en todo el panel del tenant (52 confirmaciones y 4 textos).
- ✅ **#743** — tenant suspendido: no se cobra a sus inquilinos (cobro automático y reintentos retenidos), el reloj de sus impagos se para, las facturas se siguen emitiendo y los correos a inquilinos quedan en espera (los de más de 30 días se omiten); al pagar, todo sale solo en menos de una hora. El banner muestra lo retenido. _Decisión de Jota: incentivar el pago sin cortar el acceso físico._
- ✅ **#744** — escalado: correos al propietario los días 0, 7 y 14; desde el día 15 su web pública muestra «temporalmente no disponible»; la reserva online y el área de clientes avisan desde el primer día con el contacto del negocio.
- **Pendiente (propuesto, no hecho)**: remesa SEPA automática, portal del propietario, API pública con lecturas reales y más eventos de webhook, «descargar mis datos» desde el portal, Sentry en el web, e2e Playwright de la reserva con pago por adeudo. Decidido: el acceso físico de los inquilinos de un tenant suspendido no se corta nunca (#743–#744 presionan por otras vías).

### Revisión de pagos y suscripciones del SaaS (2026-10-18, #727–#732) ✅

- ✅ **#727** — un cambio de plan ya no se deshace con el siguiente aviso de Stripe.
- ✅ **#728** — pasar a pago manual o SEPA ya no se deshace con el aviso de la cancelación en Stripe.
- ✅ **#729** — un adeudo SEPA de plataforma devuelto se vuelve a cobrar (el periodo que pagaba se retira) y el cobro de morosos espera mientras el reintento está en el banco.
- ✅ **#730** — la prueba gratuita vence sola y pasa al plan Free (correo al propietario).
- ✅ **PR 5** — una suscripción de Stripe cancelada en el portal o perdida tras los reintentos pasa al plan Free; un tenant en Free puede volver a suscribirse.
- ✅ **#731** — el cobro recuperado tras un fallo lleva factura; los extras de un tenant en SEPA no se cobran aparte ni se suspenden solos.
- ✅ **#732** — el pago manual no confunde dos extras del mismo precio; «Ampliar prueba» no toca a quien ya paga.

### Revisión y mejoras del panel super admin (2026-10-18, #718–#725) ✅

- ✅ **#718** — el rol soporte ya no toca cobros ni configuración global; los cambios del admin quedan auditados (solo nombres de campos).
- ✅ **#719** — la impersonación entra de verdad en el panel del tenant (antes no funcionaba), en **solo lectura** por defecto, con banner y «Salir de la sesión de soporte».
- ✅ **#720** — diálogos propios en vez de los del navegador; «Hoy» con los seguimientos de hoy o vencidos y la espera de los tickets desde la última respuesta del cliente; botones prohibidos ocultos para soporte.
- ✅ **#721** — página de notificaciones, resumen del tenant en la cabecera de su ficha y exportar CSV en Tenants, Salud y Adopción.
- ✅ **#722** — pestaña «Historial» del tenant (conversaciones, acciones del admin, impersonaciones, pagos, facturas, tickets, correos y seguimientos en una línea de tiempo).
- ✅ **#723** — selección múltiple en Tenants: etiquetar, ampliar la prueba y enviar un correo a los seleccionados.
- ✅ **#724** — avisos por Telegram y Slack: lo urgente de «Hoy» cada mañana y el resumen semanal.
- ✅ **#725** — cola de aprobación: soporte pide la acción con su motivo y el super admin la aprueba en «Hoy» (se aplica tal cual) o la rechaza.

### Primer pago al entrar a final de mes (2026-10-28, #850) ✅

Desde el día 20 del mes (configurable por negocio en Configuración → Facturación; vacío = no) el primer pago mensual cubre los días que quedan del mes **y** el mes siguiente completo, en un solo cobro; la recurrente empieza el mes después. El resumen de la reserva, el portal y la firma enseñan exactamente lo que se cobra (`firstMonth`). Antes, quien entraba el 28 pagaba unos días y a la semana la cuota entera.

### Reservas antes de la apertura del local (2026-10-28, #852–#854) ✅

Decisiones de Jota: un local en «próxima apertura» (fecha opcional, cambiable; plazo máximo 6 meses) admite reservas con la **primera mensualidad completa** + fianza; el trastero queda reservado y el alquiler, el acceso y la facturación empiezan el día que abre (cron `contracts.pre-opening`, aviso 3 días antes). Cancelación: 14 días de desistimiento → todo; plazo vencido sin abrir → todo; si no, se devuelve la mensualidad y la fianza queda como arras (art. 1454 CC). Cambio de trastero solo a otro del mismo local y precio, **sin avisar al inquilino** (le da igual mientras no esté listo). Revisión (#853): arranque reintentable, borrador al abrir → alta normal, fianza devuelta por la pasarela, aviso de plazo vencido, baja/renovación/precio bloqueados hasta abrir. Extras (#854): cupón de preapertura, «Locales por abrir» en Hoy, preventa en Analítica → Ocupación, correo de resumen al equipo el día de apertura y reasignación si el trastero está en mantenimiento. **Pendiente**: revisar el texto de las condiciones con la asesoría.

### Otras formas de pago para el inquilino (2026-10-28, #855) ✅

Decisiones de Jota: al reservar online (tras firmar) o al pagar una factura desde el área de clientes, el inquilino puede elegir **transferencia** (el IBAN le llega **por correo**, no se enseña en pantalla), **pagar en el local** o **domiciliar** con la remesa SEPA propia del negocio (pone su IBAN y firma el mandato). Cada una **solo aparece si el tenant la activa** en Configuración → Cobros. Con transferencia o en el local la reserva se guarda **24 h más** (72 → 96 h, una vez) y el equipo recibe un aviso; con el mandato firmado la reserva no caduca y se cobra en la próxima remesa. En el panel, «Marcar pagada» propone lo que eligió el inquilino y admite efectivo, transferencia, domiciliación SEPA, tarjeta u otro. **Posible siguiente paso**: dar el acceso al firmar el mandato (hoy llega al confirmar la remesa, que con 14 días de preaviso puede tardar).

### Área de clientes del inquilino: revisión y mejoras (2026-10-28, #857 + PR B) ✅

Arreglos (#857): accesos adicionales y pases nocturnos solo con un trastero en uso (antes abrían todos los locales), próximo cargo con lo ya pagado por adelantado, la fecha de fin vuelve al cancelar la baja, contratar otro trastero lleva a leer y firmar el contrato, email repetido, NIF validado y cerrar sesión de verdad (también en todos los dispositivos).

Mejoras (PR B): cambio de trastero eligiendo uno libre de su local con la diferencia de precio y la fecha; personas autorizadas y pases de visita de un uso para hoy (máx. 3 al día); ver el contrato firmado; «Tu local» con fotos, mapa, cómo llegar, WhatsApp, horario y su trastero en el plano; facturas del año en un ZIP (resumen CSV + PDF); cambiar el email de acceso con confirmación; borrar un documento propio; preferencias de comunicación (ofertas y WhatsApp) y desactivar los avisos en el móvil; cambiar la fecha de una baja ya pedida; pagar varias facturas en un solo cobro con tarjeta o Bizum.

Pendiente (menor): que el equipo vea en la ficha del inquilino quién tiene pases de visita activos; plano también en el móvil con zoom.

### «Negocio» del panel admin: revisión y mejoras (2026-10-29, PR A + PR B)

Arreglos (PR A): el MRR ya no cuenta a los tenants suspendidos a mano y lleva los extras también en los snapshots; ingresos netos de reembolsos y contracargos; una sola definición de baja (cancelados o suspendidos, también anonimizados) en el KPI, la serie, «por razón», cohortes y LTV; facturado sin las sustituidas; coste de IA sin las claves propias; adopción con lo que paga cada tenant (plan + extras) y sus límites ampliados; recuperación de cobros con SEPA y Redsys; Finanzas por forma de cobro; cohortes vacías sin porcentaje; conversión de pruebas del mes (fecha de salida de la prueba guardada por un disparador).

Funcionalidades (PR B): embudo de pruebas (alta → primer contrato → pagan / Free / baja, conversión y días hasta pagar); periodo común de 3, 6, 12 o 24 meses con comparación con los meses anteriores en Métricas y Finanzas; previsión de cobros a 30/60/90 días por forma de cobro con lo vencido y lo que va en remesa; objetivos de MRR, altas y conversión con su progreso en Métricas y en «Hoy»; avisos de negocio en el resumen semanal (correo y Telegram/Slack); pestaña «Negocio» en la ficha del tenant; informe mensual en PDF y CSV; salud con el área de clientes de sus inquilinos, tickets sin responder, facturación parada y tendencia del mes.

Pendiente (menor): avisar cuando un tenant baja de nivel de salud de un mes a otro (hoy solo los grandes en riesgo) y enviar el informe mensual por correo solo.

### Condiciones generales de contratación en la web del tenant (2026-10-29)

Cuarto texto legal, editable como los demás, con un texto por defecto rellenado con los datos de cada negocio y enlazado en el pie y en la reserva online. Casilla obligatoria antes de pagar (firma online y en el local) y versión exacta aceptada guardada por contrato, visible en la ficha y con el historial de versiones en Configuración.

### Blog del tenant: herramientas de SEO (2026-11-02) ✅

Texto alternativo y nombre de fichero de la portada; enlaces a secciones de la web (`web:…`, válidos en trasteros.pro y en el dominio propio) y a webs externas; botones de llamada a la acción y widgets (calculadora, tamaños y precios, locales) dentro del post; «Te puede interesar» con hasta 3 entradas elegidas o las últimas; blog con la cabecera y el pie de la portada; «Nueva entrada» ya no sale con los datos de la última abierta. Después, también las fichas de local, las páginas de ciudad y zona, los textos legales y las landings de promoción llevan la cabecera y el pie de la portada (`TenantSiteChrome`), y la ficha del local ya no repite el logo.

### Comunicación del panel admin: revisión (2026-11-02)

PR A (arreglos) ✅: los correos del admin no falsean el soporte y se cierran solos sin respuesta, nada se guarda si no llega, formato y marca de TrasterOS, anuncios comerciales con baja, sin dados de baja en la selección, banner con fin y cerrable, novedades con su fecha, filtros validados y «Mensajes de TrasterOS» con leídos y paginados. PR B (mejoras) ✅: historial y programación de anuncios, editor con vista previa, variables y botón, segmentos guardados (plan, extras, salud, inactividad, locales), novedades programadas con captura, destacadas y cuántos la vieron, varios banners por público con fechas y enlace, ver, reenviar, CSV, gráfica semanal y direcciones con problemas en «Correos enviados», mensajes sin respuesta y con adjuntos, textos editables de los correos automáticos y encuesta NPS a los tenants. Descartado: la versión en inglés de las novedades (el panel solo está en español).

### Plataforma del panel admin: revisión (2026-11-02)

PR A (arreglos) ✅: aviso diario escapado, sin cuentas exentas ni suspendidas y con enlaces; avisos al admin por el servicio común (historial, bloqueos, marca); crons en hora de España; logo e imagen para redes con bytes comprobados y sin ficheros huérfanos; soporte en solo lectura; formulario de contacto auditado, paginado, con buscador, borrado y retención; editor de legales sin perder cambios, con fecha y huecos por rellenar; estado de los dominios en caché; auditoría completa de la IA. PR B (mejoras) ✅: responder a los mensajes de contacto desde el panel con nota, responsable, CSV y aviso por chat; textos de la portada editables y enlaces de SEO; versiones de los legales con comparación, relleno con los datos fiscales y aceptación de los tenants; consumo de correo por proveedor, créditos de Brevo y registros DNS; uso y coste de la IA con aviso de gasto, límites por plan y prueba con una pregunta; uso de la IA de WhatsApp y conversación simulada; alertas con varios emails, hora del aviso diario, resumen de canales e historial.

### Seguridad y sistema del panel admin: revisión (2026-11-04)

PR A con 17 arreglos: fallos de entrada al panel como eventos de seguridad, alertas por todos los canales, cierre de sesión real, recuperar y cambiar la contraseña, roles, 2FA obligatoria, retención, CSV completos y colas sin tope. La PR B añade sesiones, bloqueos de IP y email, alertas ampliadas, actividad exacta del soporte, pausar colas y avisos si el worker o una tarea fallan.

### «Hoy» del panel admin: revisión (2026-11-04)

PR A con 12 arreglos y PR B con acciones desde la bandeja, apartar avisos, «Esta semana», «Lo mío», avisos nuevos, pruebas sin arrancar, KPI con variación, avisos al momento y «Hecho hoy».

### «Hoy» del panel del tenant: revisión (2026-11-05)

PR A con 16 arreglos (urgentes, permisos, cifras, fianzas, cobros en curso, resumen por correo) y PR B con las mejoras: mostrador, avisos nuevos, apartar, esta semana, mañana, hecho hoy, deuda por inquilino y resumen a medida.

### Alta de un tenant: revisión (2026-11-05, #899–#901)

Arreglos: la web y la reserva no se abren sin lo imprescindible, cuentas sin activar y constancia de los términos. Después, asistente de primer acceso, checklist según el punto de partida, inquilino de prueba, menú corto, «Siguiente paso» y guías.

### Resumen del panel del tenant: revisión (2026-11-05, #902–#903)

PR A con una definición única por cifra y una sola petición (`GET /dashboard/overview`), y errores que avisan en vez de decir «todo en orden». PR B con periodo y comparación, caja del mes, trasteros libres, movimiento, por local, resultado, pendiente de cerrar, cifras en el móvil y tarjetas a medida. **Pendiente**: «De dónde sale lo facturado» (Analítica) aún cuenta original y sustitutiva.

### Accesos del panel del tenant: revisión (2026-11-05, #904–#905)

PR A con todos los fallos: diálogo de credencial, corte por impago que se podía sortear, ex-inquilinos con acceso, «ping» que abría la puerta, regenerar clave, PIN reutilizado, propagación a terminales, alcance por defecto y cerraduras ajenas. PR B con las mejoras: accesos por inquilino, avisos de seguridad, conexión real, sincronización a la vista, alta guiada, accesos temporales, registro con CSV y foto de cámara, filtro «Vigentes» y política de corte. **Falta**: probar con los equipos físicos y la foto de cámara; el análisis de cámaras queda para más adelante.

### Trasteros del panel del tenant: revisión (2026-11-06, #915 + PR B)

Arreglos (PR A): un trastero con contrato no cambia de estado a mano, lo guardado para alguien no vuelve a la venta, descuadres sin falsos huérfanos, apilados que se editan y no se rompen, borrar con lo pendiente a la vista e historial real por trastero (`unit_tenancies`).

Mejoras (PR B): lista con inquilino, cuota, deuda y días libre, columnas a elegir, filtros, CSV y vistas del equipo; plano con búsqueda, filtros y color por días libre; lote de precios con vista previa y redondeo; duplicar y copiar al dar de alta; fotos y características; motivo, días y dinero de los parados; precio en contexto; etiquetas de puerta con QR.

**Pendiente**: enseñar fotos y características en la web y el área de clientes.

### Facturas del panel del tenant: revisión (2026-11-07)

Arreglos (PR A): emitir exige los datos fiscales del emisor; el doble clic ya no cobra ni devuelve dos veces; una rectificativa ya no se bloquea con la cadena Veri\*Factu; anular devuelve el mes gratis, la señal y la recompensa de referido y anula el recargo sin cobrar; el recargo solo sobre vencidas; una factura a 0 € queda pagada; plazo de pago por negocio (15 días desde la emisión, antes desde el fin del mes); cambiar el vencimiento con motivo; alcance por local y por inquilino al crear y al consultar la AEAT; PDF sin estado de cobro y generado al emitir; devoluciones con constancia (`invoice_refunds`) y las del TPV registradas a mano; recordatorio «vence pronto» y uno al día como mucho; ficha y lista con errores visibles, «Borrador» en vez del número provisional, botones según el caso, cobrado real y rectificar con líneas.

Mejoras (PR B): PDF con logo, forma de pago y sello «PAGADA», y enlace de descarga sin sesión en los correos; ficha con la actividad de la factura (cobros, devoluciones, avisos, escalado e historial); deshacer o corregir un cobro registrado a mano; editar el borrador y duplicar; nueva factura con contrato, periodo, vencimiento, notas y catálogo; lista con fechas, tipo, forma de pago, orden, totales, CSV y vistas del equipo; estado real del cobro a la vista; enviar la factura por correo y ver si llegó; cierre del mes guiado; anular y rectificar diciendo lo que pasará; devoluciones según cómo se cobró y como saldo a favor; prórroga rápida, plazo de pago por inquilino y un solo recordatorio por inquilino. **Pendiente**: deshacer un cierre de caja (hoy un cobro en efectivo de un día cerrado no se puede tocar) y una página amable cuando el enlace de descarga ya no vale.

### Veri\*Factu por negocio (2026-11-08)

Cada negocio activa el envío de sus facturas a la AEAT cuando le toque (Configuración → Veri\*Factu). Apagado (por defecto), la factura sale sin huella, sin QR y sin envío; antes el panel decía «Aceptada» con un CSV simulado. Activado, su primera factura abre la cadena; con facturas enviadas en un año sigue hasta el 31 de diciembre de ese año (art. 17 de la Orden HAC/1177/2024). La migración quita el registro simulado de las facturas ya emitidas.

#### Veri\*Factu: antes del envío real

Pendiente antes de poner `AEAT_MODE=production` y de firmar la declaración responsable como fabricantes:

- ~~**Declaración responsable**~~ — hecha (2026-11-11): en trasteros.pro/declaracion-responsable, en Configuración → Veri\*Factu y en PDF, una por versión. Sin las letras e) («solo VERI\*FACTU») y g) (tipos de firma) del art. 15.1: decisión de Jota mientras el interruptor esté pendiente de la asesoría; añadirlas cuando se resuelva.
- ~~**XML conforme al esquema**~~ — hecho (2026-11-08): `RegistroAlta` iba en el espacio de nombres equivocado (la AEAT habría rechazado cualquier envío) y las rectificativas tenían bloques fuera de orden; una prueba valida ahora el XML con xmllint contra los XSD oficiales.
- ~~**Datos del productor en cada registro**~~ — hecho (2026-11-08): Urbanbox Soluciones SL (B05691886), TrasterOS, código `01`, versión `1.0` (`VERIFACTU_SYSTEM`), número de instalación por facturación e `IndicadorMultiplesOT` según el negocio tenga propietarios.
- ~~**Control de flujo**~~ — hecho (2026-11-08): las facturas de cada emisor salen juntas (hasta 1.000 por envío, en el orden de la cadena), se espera entre envíos lo que pide la AEAT (60 s al principio) y un envío sin respuesta se repite con espera creciente, como mucho cada hora. Cada envío queda registrado con su CSV (Configuración → Veri\*Factu → «Ver los envíos»).
- ~~**QR al principio de la factura**~~ — hecho (2026-11-08): arriba y centrado, con «QR tributario:» encima y la frase debajo, del tamaño del resto de datos.
- ~~**Registro de anulación** y **subsanación**~~ — hecho (2026-11-08): cada registro se guarda aparte con su XML; lo rechazado o aceptado con avisos se corrige con un registro de subsanación (`Subsanacion`, `RechazoPrevio`) y una factura emitida por error, sin cobros ni rectificativas, se anula con su registro de anulación (Factura → Más). El panel recomienda rectificar cuando el error está en algo que se ve en la factura.
- ~~**Incidencias**~~ — hecho (2026-11-08): tras un envío sin respuesta, lo pendiente se marca como incidencia, sale aparte con `Incidencia=S` y el panel avisa de cuántas facturas faltan por llegar a la AEAT.
- ~~**Renuncia**~~ — hecho (2026-11-08): con facturas enviadas en el año, desactivar programa la baja para el 31 de diciembre y los envíos hasta entonces llevan `FechaFinVeriFactu`; el 1 de enero se apaga si llegó a la AEAT y, si no, sigue activado y se avisa.
- ~~**Un envío que la AEAT rechaza entero**~~ — hecho (2026-12-28): tras un «SoapFault» por el contenido, se parte por la mitad hasta encontrar el registro que lo provoca, se aparta y el resto sigue en lotes.

Por decidir con la asesoría:

- ~~**Reservas online caducadas**~~ — resuelto (2026-11-16): desde #942 la factura se emite al cobrar, así que una reserva caducada no deja factura que anular; la asesoría confirma el criterio.
- **Colaboración social**: firmar el convenio con la AEAT (n.º 17 de las preguntas frecuentes) para que Urbanbox envíe los registros con su propio certificado y cada negocio lo autorice en la aplicación, en vez de que cada uno suba el suyo.
- **Apagado por defecto**: las preguntas frecuentes dicen que desde el 29-7-2025 solo se pueden comercializar sistemas adaptados y que no cabe pasar de un modo a otro a voluntad. Revisar si el interruptor vale y si desde las fechas obligatorias debe quedar forzado (sociedades desde el 1-1-2027, el resto desde el 1-7-2027).

### Contrato del trastero v2 (2026-11-11)

Revisado con un análisis externo del contrato. Condiciones generales nuevas (baja a final de mes, autorización de cobros, recargos solo los del contrato, prohibidos objetivos con baterías de litio, carga máxima y pasillos libres, sin asegurar los bienes salvo la protección de contenido, averías, normas del local, apertura con aviso y acta, impago por pasos sin dar los bienes por abandonados, fianza con plazo, promociones, videovigilancia y datos, contratación electrónica), con las Condiciones Generales de la web y la privacidad alineadas. Ficha con contactos, IVA incluido, total al mes, horario de acceso y recargos. Baja a final de mes (ajustable) y abono de lo pagado por adelantado cobrando lo usado a la cuota mensual. Capturas de cámara borradas al mes.

**Desistimiento** (segunda PR): al firmar por enlace, el particular cuyo trastero empieza dentro de los 14 días tiene que pedir empezar ya (art. 98.8 TRLGDCU); se guardan el plazo y la petición (pestaña Firma y PDF). Desiste desde el área de clientes o el equipo lo registra con la fecha en que lo comunicó: se devuelve lo cobrado menos los días usados (solo si pidió empezar ya), la fianza entera, por la pasarela o con aviso para devolverlo a mano, y el contrato se cancela con acuse por correo. Condición 19 y modelo de formulario en el contrato y en las Condiciones Generales.

Pendiente:

- **Revisión del abogado** de las condiciones 6 (seguro y responsabilidad), 12 (impago) y 19 (desistimiento), del formulario, y del preaviso de un mes cuando termina el arrendador.
- **Desistimiento**: una factura con un cobro parcial se deja para revisarla a mano; los días usados no se cobran si la factura que los cubre no estaba pagada (se anula entera).
- **Gastos por recibo devuelto**: hoy figuran en el contrato y se cobran a mano; cargarlos solos al marcar una devolución.

### Cobros del panel del tenant: revisión (2026-11-11, PR A)

Revisión de Cobros del mes, Deudores, Cierre de caja, Impagos, Recibos devueltos, Remesas SEPA y Conciliación. Decisiones de Jota: Conciliación y Remesas SEPA solo para quien ve todos los locales (los planes de pago se filtran por sus locales); con la caja cerrada no entran ni salen movimientos en efectivo y el cierre se reabre con motivo; Impagos sigue la condición 12 del contrato con los pasos «Contrato resuelto» y «Traslado y custodia» y sin vender ni destruir por cuenta propia; las cuotas de un plan se pagan también por transferencia o Bizum y desde el área de clientes.

Arreglos (PR A, cuatro partes): parser N43 con el trazado oficial, extractos y movimientos sin duplicar, sobrante como saldo a favor, deshacer y borrar; remesas solo con facturas, resultado del banco desde el día del cargo, cobrados sin aplicar y devoluciones por adeudo; caja en la zona del negocio con devoluciones por forma de pago, fianza aplicada fuera y Bizum aparte; disputa ganada que vuelve a contar; cobros del mes netos de devoluciones; deudores con cobro en curso, antigüedad por factura y el contrato con la deuda; planes con alcance, bloqueo y cuotas pagables desde el portal; impagos con la deuda solo vencida, sus compuertas, el trastero bloqueado mientras los bienes siguen dentro, requerimiento conforme a la condición 12 y el escalado con el día del aviso legal configurable, lotes ordenados y la factura vencida desde el día siguiente.

### Cobros del panel del tenant: mejoras (2026-11-11, PR B)

Todas las mejoras propuestas en el análisis, en seis partes: **Deudores** con filtros por estado del cobro, acciones rápidas (llamar, WhatsApp, apartar, pago recibido repartido entre sus facturas) y CSV, y **Cobros del mes** comparado con el anterior y con la tasa de cobro; **Caja** con fondo y movimientos, recuento por billetes, cierre en PDF, historial por mes y aviso en «Hoy»; **Recibos devueltos** con devolución a mano, código R, reincidentes, volver a cobrar y gastos de devolución; **Impagos** con plan de pagos que pausa, cita de retirada desde el área de clientes, gastos del expediente, acta, dossier y monitorio en PDF, avisos y el escalado en una pantalla; **Remesas SEPA** con remesa automática, ficha, respuesta del banco (pain.002), aviso de mandatos que caducan y un preaviso por inquilino; **Conciliación** con el CSV de la banca, sugerencias por ordenante y por suma, reglas aprendidas, el abono de una remesa de una vez y cargos como gastos.

Pendiente:

- **Revisión del abogado** del requerimiento, el procedimiento de traslado y custodia (gastos, lugar, plazo de 8 semanas antes del abandono), el acta del traslado, el borrador de monitorio y la cita de retirada.

### Reservas online: factura con el pago y aviso al caducar (2026-11-08)

La primera factura de una reserva online llega con el pago («Pago recibido» con el PDF), no al firmar. Si la reserva caduca sin pagar, el inquilino recibe un aviso con un botón para volver a reservar.

### Corte de acceso por impago (2026-11-07)

El escalado nunca cortaba el acceso (inyección `@Optional() … | null`) aunque lo daba por hecho. Se aplica de verdad, con resultado real por acción (`accessBlocked`), reintento si falla, vuelta del acceso al anular o sustituir la factura y lista en Deudores para decidir con quienes ya constaban como cortados.

### Locales del panel del tenant: revisión (2026-11-06)

Arreglos (PR A): borrar un local dice qué falta (borradores, reservas, traslados, lista de espera), avisa de lo que se apaga y de quién se queda sin locales, y un local borrado deja de generar tareas y gastos y de abrir puertas. Quien solo ve unos locales ve el que crea, al momento. Las cifras de cada local son las del Resumen y el dinero se oculta sin permiso. El plano ya no mezcla plantas ni pierde cambios en silencio. Dirección pública sin cambios ocultos, nombres sin repetir, errores que dicen qué campo falla y botones según permiso.

Mejoras (PR B): resumen de cada local como pestaña inicial, comparar locales en tabla con filtros y CSV, papelera con 30 días para restaurar, horario partido con 24 horas y festivos, cómo llegar en la web, el área de clientes y el correo, características en la web, fotos que se arrastran y con descripción, ficha completa, direcciones antiguas que redirigen, cartel con QR, cifras y precio del tipo por local, equipo del local, aviso a sus inquilinos, duplicar e historial.

### trasteros.pro para Google y para captar ✅ (2026-11-12, #939)

Decisiones de Jota: todo en una PR, sin comparativa con competidores, testimonios solo reales (desde el panel) y sin presentarse como «creado por operadores de self-storage».

Hecho: portada con el titular que se busca («Software de gestión de trasteros y self-storage»), captura del panel, tarjetas que enlazan a 9 páginas de funcionalidad, 3 páginas de solución (operadores, administradores de cartera, trasteros y viviendas), `/precios` con cambio mensual/anual y comparativa sacada del catálogo, blog con editor en el panel admin (`/admin/blog`, 4 guías en borrador), calculadora de rentabilidad con informe por correo, «Pedir una demo» en todas las páginas, botón fijo en el móvil y mapa del sitio con todo. La demo y la calculadora entran en Leads con su origen (`demo`, `calculator`). Capturas del producto con un negocio de ejemplo en `apps/web/public/screens/`.

Tras desplegar (DEPLOYMENT §123): publicar las guías juntas, añadir testimonios reales, reenviar el sitemap en Search Console y Bing, redirigir `www.trasteros.pro` en Nginx Proxy Manager y revisar los precios anuales en `/admin/plans`.

### Imágenes compiladas en GitHub (GHCR) ✅ (2026-11-12, #941)

El despliegue del 12-11 tumbó la web: el servidor (4 GB) compilaba cinco imágenes a la vez. Ahora las compila GitHub (`images.yml`) y Portainer solo las descarga (`image:` + `pull_policy: always`, `IMAGE_TAG` para volver atrás). El webhook de Portainer se dispara cuando las imágenes terminan bien. DEPLOYMENT §124. **Cambio (2026-11-29, #1041)**: se quitó `deploy.yml` (sin el secreto no hacía nada y terminaba en verde); el redespliegue se hace a mano desde Portainer.

### Reserva online: la primera factura se emite al cobrarse ✅ (2026-11-12, #942)

Antes, una reserva abandonada dejaba factura y rectificativa. Ahora el contrato entra en vigor con el primer pago y la factura se emite al cobrarlo (`invoices.issue_on_payment`). Si caduca sin pagar, el borrador se anula sin número. **Asesoría (2026-11-16)**: conforme con facturar cuando la reserva se confirma con el pago (antes, el resumen del primer pago hace de presupuesto); la fianza va sin IVA ni factura, con su justificante; si se usa para un servicio (limpiar, vaciar) se factura con IVA; el depósito de la fianza depende de cada comunidad autónoma. Ver «Fianzas tras la asesoría». DEPLOYMENT §125.

### Fianzas tras la asesoría ✅ (2026-11-16, #961)

- **Servicio pagado con la fianza**: al liquidarla, la parte retenida que paga un servicio (limpieza, vaciado, retirada de enseres) se factura con IVA (21 %, incluido en el importe) y se paga con la fianza. La deuda se aplica a sus facturas y los daños se retienen sin factura (indemnización). **Por confirmar con la asesoría**: que los daños no llevan IVA (art. 78.Tres.1.º de la Ley del IVA).
- **Depósito de las fianzas de trasteros**: ajuste por negocio en Configuración → Plantilla de contrato, apagado por defecto (las de vivienda se depositan siempre). Cada operador lo activa si su comunidad lo pide. **Pendiente de Jota**: preguntar en la Generalitat Valenciana si un trastero alquilado está obligado. DEPLOYMENT §143.

### Gastos y Fiscalidad: revisión y mejoras ✅ (2026-11-13, #943–#945)

- **Arreglos (#943)**: la cuenta de resultados cuadra con el Resumen; alcance por local en gastos; la fiscalidad, solo para quien ve todos los locales; libros con los datos del cliente congelados al emitir; exportación con anuladas a 0.
- **Gastos (#944)**: proveedores, desglose de IVA y retención, justificantes leídos con IA, forma de pago (en efectivo, apunte en la caja), categorías y presupuestos propios, recurrentes trimestrales y anuales.
- **Fiscalidad (#945)**: libro de recibidas, 303 completo con el IVA deducible, 347 con proveedores y efectivo, retenciones 111/115, «Antes de presentar», cierre del trimestre y envío a la asesoría.

DEPLOYMENT §126–§128.

### Documentos que no se llegan a cobrar ✅ (2026-11-13, #946)

El justificante de fianza sin cobrar se anula sin rectificativa. Cancelar un contrato anula sus borradores y su fianza sin cobrar. El contrato del panel firmado por enlace funciona como la reserva online (72 h para pagar). La señal, la tienda y el pase nocturno se emiten al cobrarse. En la lista de facturas, «Ocultar canceladas» viene marcado. DEPLOYMENT §129.

### Emails mal escritos y rebotes temporales ✅ (2026-11-13, #947–#948)

- **Al escribirlo**: «¿Querías decir …@gmail.com?» en todos los formularios con email.
- **Cuando rebota**: el rebote temporal de Brevo o Resend queda a la vista en Comunicaciones, con un aviso al equipo.
- **En la ficha del inquilino**: «Problema con su email» con «Cambiar el email».
- **En Correo saliente**: cuándo llegó el último aviso de cada proveedor.
- **#947**: la cabecera de Inquilinos dice «cuotas en vigor (sin IVA)» y «cobrado en 12 meses».

DEPLOYMENT §130 (pasos a mano: `EMAIL_WEBHOOK_TOKEN` y el webhook de Brevo con «Soft bounce»).

### Contratos pendientes de firmar, condiciones específicas y anexos ✅ (2026-11-13/14, #949–#951)

- **#949**: el área de clientes enseña «Pendiente de firmar» (contratos enviados a firmar y reservas sin firmar). «Firmar» abre la firma con un enlace nuevo.
- **#950**: cada contrato puede llevar sus condiciones, escritas en el borrador. Van en el texto que se firma y no se cambian tras la firma.
- **#951**: lo que se acuerde después va en un **anexo** que el inquilino firma desde el correo o su área de clientes, con la misma evidencia que el contrato y en PDF.

DEPLOYMENT §131–§133.

**Por aclarar**: qué error dio la firma de un contrato en producción (2026-11-13). En local, la del inquilino existente con el enlace del correo funciona.

### Subidas de precio y Renovaciones: revisión (2026-11-14, PR A)

Decisiones de Jota: 30 días de preaviso configurables (con aviso si es la segunda del año), subidas siempre un día 1 y aplicadas antes de facturar, fuera las viviendas y los contratos con baja pedida, y los de prepago con su fecha real.

Arreglado:

- **Fecha**: la subida se cobraba un mes tarde; ahora las cuotas cambian a las 00:05 y 00:10 de Madrid y la factura usa la cuota del día.
- **Cuota equivocada**: dos subidas, o un cambio a mano entre medias, acababan bajando la cuota.
- **Validación**: no había control de fecha ni de importe.
- **Aviso al inquilino**: sin IVA, sin idioma, sin constancia y sin el derecho a la baja sin preaviso.
- **Actualización anual**: se aplicaba hoy, sin aviso, se perdía a los 60 días y se repetía.
- **Renovar**: daba error a medias, renovaba dos veces y ponía fecha de fin a los contratos indefinidos.
- **Política**: tope por subida y no por año; sin rastro en el registro de actividad.
- **Pantallas**:
  - el alcance por local de los ajustes de toda la empresa;
  - los vencidos fuera de Renovaciones;
  - errores pintados como vacío;
  - el móvil y la jerga.

### Subidas de precio y Renovaciones: mejoras (2026-11-14, PR B)

- **Subidas**:
  - asistente en cuatro pasos: a quién, cuánto, repasar la lista quitando contratos y ver el correo antes de enviarlo;
  - subir «hasta el precio de tarifa» a quien paga menos, con un máximo de %;
  - «no subir hasta…» por contrato (también para la actualización anual);
  - resultado de cada subida: lo que se cobra de más, lo facturado y quién se fue tras el aviso;
  - quitar a un contrato de una subida o reenviarle el aviso.
- **Aviso**: texto propio en español e inglés con variables, con la baja sin preaviso siempre; constancia de entregado o rebotado por inquilino.
- **Renovaciones**:
  - bandeja de 30, 60, 90 días o vencidos con cuota, antigüedad, deuda, teléfono y riesgo de baja, y CSV;
  - aviso de la prórroga automática 30 días antes;
  - oferta de renovación que el inquilino firma como anexo y se aplica sola.
- **Actualización anual**: % propio por contrato.
- **Visión de conjunto**: pantalla «Cuotas previstas» e historial de la cuota en la ficha del contrato.

Sin hacer: la plantilla del aviso no admite HTML; el resultado de una subida mide las bajas pedidas tras el aviso, no si se van por la subida.

### Operaciones diarias: revisión (2026-11-14, PR A)

Calendario, tareas, mantenimiento, vencimientos e incidencias. Arreglado:

- **Tareas**: hecha sin pasar por «En curso» (el botón ya estaba y el servidor la rechazaba), reabrir, editar y borrar desde la ficha, quitar la fecha, responsable activo y trastero del local; la ronda no pierde puntos marcados a la vez.
- **Tareas automáticas**: solo para quien ve todos los locales; «llamar para renovar» en cada vencimiento.
- **Incidencias**: el inquilino ya no ve las notas internas del equipo sobre él (decisión de Jota: solo las suyas y las marcadas «visible para el inquilino»), ve la respuesta al cerrarse; validación de local, trastero, inquilino y contrato; una sola incidencia por punto de una ronda; contador del menú por local; el aviso abre la ficha.
- **Mantenimiento**: empieza desde hoy (decisión de Jota), editar no mueve la próxima fecha ni crea tareas de más, reactivar sin atrasos, «Generar ahora» crea la siguiente, responsable con aviso, fecha del negocio.
- **Calendario**: cada tipo con su permiso (decisión de Jota), «Se prorroga» para la renovación automática, todas las repeticiones del mantenimiento, sin tareas borradas, «+N más» que se abre, colores distintos.
- **Vencimientos**: un solo gasto con doble clic, día 31 tras febrero, pospuesto que no se pierde al editar, plantilla una vez, reabrir y registro de actividad.

### Operaciones diarias: mejoras (2026-11-14, PR B)

- **Tareas**: vistas de pendientes, fotos y documentos, apuntar el gasto con el coste y el proveedor del plan, número de «mis tareas» en el menú.
- **Mantenimiento**: cada N semanas, último día del mes, antelación, coste y proveedor, historial con «a tiempo» y copiar a otros locales.
- **Calendario**: filtros por tipo, alta de tarea en un día, facturas que vencen y documentos que caducan, y el ICS con tareas y entradas.
- **Vencimientos**: deshacer, documentos, convertir en tarea, previsión de 12 meses, filtros y número en el menú.
- **Incidencias**: tipos, plazo de respuesta por gravedad, resolución obligatoria, fotos (también del inquilino, que elige su trastero), responder al inquilino, tarea de reparación, coste y gasto, parte al seguro e informe.

Sin hacer: varios locales en un mismo plan (se copia uno por local) y el plazo de respuesta por tipo de incidencia (va por gravedad).

### Leads, Seguimientos y Oportunidades: revisión (2026-11-15, PR A)

Arreglado:

- **Reserva online**: el contacto se gana al firmar y vuelve a abierto si caduca; no se duplica y conserva su primer origen.
- **Alcance por local** en contactos, seguimientos, «Hoy» y Duplicados.
- **Bajas comerciales** que se perdían al convertir y al fusionar.
- **Conversión**: doble conversión, datos de otra empresa y 500 por filtros y fechas.
- **Contactos repetidos** por teléfono, con aviso.
- **Responsable** editable, «Solo los míos» y avisos solo a quien toca.
- **Tiempos de respuesta** fieles.
- **Ficha**: vaciar campos y borrar datos (con anonimizado automático de los perdidos a los 12 meses).
- **Seguimientos huérfanos**.
- **Oportunidades**: motivo de impago, inquilino de prueba, propuestas dobles, WhatsApp registrado, «Trastero más grande» y «Me interesa» con seguimiento.

Decisiones de Jota: las siete recomendaciones del análisis (alcance como Analítica, ganado al firmar, primer origen, aviso al volver a escribir, WhatsApp de una persona cuenta, borrar datos y retención de 12 meses, seguimientos cancelados al cerrar).

### Leads, Seguimientos y Oportunidades: mejoras (2026-11-15, PR B)

- **Leads**: filtros (origen, local, responsable, fecha), totales y valor por columna, vista de lista, CSV, informe del embudo e importación desde CSV o Excel.
- **Ficha del contacto**: cronología completa, visitas al local (calendario, recordatorio y seguimiento al venir), historial de presupuestos, presupuesto por WhatsApp con seguimiento y recordatorio automático, «Hacerle el contrato» y «Lista de espera».
- **Respuestas por correo** de los contactos a su ficha.
- **Correos automáticos** opcionales a los contactos de la web (precios, a los 2 y a los 7 días) y plazo de «sin atender» en horario de atención.
- **Seguimientos**: bandeja única con pestañas, «Solo los míos», responsable, posponer, editar, resultado al hacerlo y el siguiente, y número en el menú.
- **Oportunidades**: seis tipos nuevos (renovar, pago anual, completar datos, reseña en Google, recomendar, trastero más pequeño), posponer o descartar, «Me interesa» primero con número en el menú, envío en bloque, resultados, filtro por local, buscador y CSV.

Fuera de esta PR: la secuencia automática por WhatsApp (necesita plantillas aprobadas por Meta) y que el inquilino contrate el pago anual desde su área de clientes (hoy lo prepara el equipo).

### Ampliar el plazo para firmar y pagar ✅ (2026-11-15, #958)

«Ampliar plazo» en la pestaña Firma de un contrato con el trastero reservado: +1, +3, +7 días o hasta una fecha, como mucho 30 días desde la reserva o la firma, con motivo y, si se quiere, correo al inquilino con el enlace para firmar o pagar.

### Campañas y Comunicaciones: revisión y mejoras ✅ (2026-11-16, #959–#960)

- **Arreglos (#959)**: textos comprobados al guardar (una variable mal escrita dejaba la campaña «Enviada · 0»), alcance por local en Comunicaciones y campañas, enlaces con acceso tapados en el historial, programar en un paso, baja de las comunicaciones comerciales por email, win-back nunca a quien se fue debiendo, envíos atascados que se reencolan y un aviso al día por campaña con rebotes.
- **Mejoras (#960)**: formato en los correos, «Enviarme una prueba», versión en inglés, cupón en la campaña, audiencia decidida al salir, filtros finos y segmentos guardados, resultados con dinero, campañas por WhatsApp, campañas automáticas (aniversario y contactos que no avanzan) y en Comunicaciones filtros, cifras, CSV, recorrido del envío y «Direcciones con problemas».

Decisiones de Jota: campañas de quien solo ve unos locales solo a sus inquilinos; win-back solo propietario y gestor; nunca a quien se fue debiendo; la baja va por email.

### Fidelización: revisión y mejoras ✅ (2026-11-16, #962–#963)

- **Arreglos (#962)**: la recompensa del referido se gana cuando el recomendado paga (antes al firmar, con fraude posible); la web anuncia solo la promoción marcada y la reserva acepta su código; recompensas fijas repartidas; meses gratis sin pago adelantado; promociones y cupones solo para quien ve todos los locales; valoraciones publicadas solo con permiso del autor.
- **Mejoras (#963)**: promociones con duración y condiciones, cupones en la web y personales, cupón para reservas sin terminar, premio al recomendado, tope anual y enlace para compartir; recordatorio y valoración anual, motivo de la baja y tarea automática con notas bajas.

### Primer pago pendiente ✅ (2026-11-16, #964–#965)

- Al firmar por enlace llega un correo con lo que hay que pagar (desglose, total, plazo y «Pagar ahora») y el primer pago sale en la ficha del inquilino.
- El primer pago tiene PDF sin número (al pagarse, el mismo enlace descarga la factura) y se puede reenviar desde el panel con un enlace nuevo.

Decisión de Jota: la factura sigue sin número hasta el pago, pero con un documento que se puede pagar.

### Marketing del tenant: seguridad, revisión y mejoras ✅ (2026-11-16, #966–#968)

- **Seguridad (#966)**: un negocio ya no puede conectar la propiedad de Google Analytics o el sitio de Search Console de otro; los enlaces de firma no llegan a Google Analytics; topes del chat por IP; Google Ads v26 y Meta v25.0; un contacto cuenta en un solo canal.
- **Revisión (#967)**: dinero y alcance de Marketing según permisos, rendimiento corregido, gasto de anuncios sin huecos y con aviso si falla, QR que no cuentan robots, chat con horario del equipo y vuelta a la IA, política de cookies con la medición propia.
- **Mejoras (#968)**: canales con local, enlace de seguimiento, cupón y presupuesto; rendimiento con modelo de atribución y embudo completo; visitas con embudo de la reserva, demanda y notas; «Conectar con Facebook»; conversiones a Google Ads y Meta; chat con reserva por formulario, visitas al local, presupuestos, responsable y «Probar el asistente».

Pendiente de Jota: activar la Google Analytics Admin API, crear la app de Meta para «Conectar con Facebook», probar con cuentas reales de Google Ads y Meta y revisar con la asesoría los textos de cookies y privacidad.

### Equipo comercial ✅ (2026-11-16, 1 PR)

Perfil **Comercial** en el panel de administración para los comerciales en plantilla (decisiones de Jota: una sola PR con las 8 partes del plan, comisiones definidas por comercial y extras de después de la venta solo con su aprobación).

- **Acceso**: menú propio (Hoy, Prospectos, Clientes, Propuestas, Qué ofrecer, Peticiones, Mis comisiones, Materiales, Mi enlace y QR) y nada más del panel; verificación en dos pasos obligatoria desde el primer día; nunca ve inquilinos ni facturación de sus clientes ni entra en sus cuentas.
- **Código, enlace y QR**: la cuenta es suya solo si llega por su enlace o su QR, si el cliente escribe su código o si la crea él. Sin código no se asigna a nadie. Días de prueba de más opcionales con el código. Prospectos sin actividad que se liberan a los N días.
- **Cartera y ficha de llamada**: nota fija, estado, temperatura, quién decide, mejor momento, resultado de cada llamada con el siguiente seguimiento, resumen para preparar la llamada (con IA), cadencias, plantillas de correo y WhatsApp con sus datos, importar prospectos desde CSV.
- **Vender**: propuestas que caducan a los 15 días con aviso al abrirlas, cupones marcados para comerciales, ampliar pruebas y probar un extra con topes, peticiones a la dirección para lo demás, crear la cuenta del cliente.
- **Comisiones**: % de lo cobrado (sin IVA, durante los meses que se fijen), fijo por venta, fijo por extra aprobado y trabajos extra; movimientos, liquidaciones mensuales y objetivos.
- **Dirección**: equipo con cifras, ficha de cada comercial (condiciones, objetivos, comisiones, liquidaciones y cartera), «Por decidir», materiales y plantillas, reglas del equipo, cuenta de demostración que se pone a cero cada noche y comercial de cada cuenta en la ficha del tenant.
- **Cliente**: «Tu comercial» en Suscripción y en Soporte; los correos automáticos de la plataforma pueden salir con el nombre de su comercial.

Fuera de esta PR: el pago de las comisiones (las liquidaciones solo dejan constancia; se paga por nómina), un jefe de ventas intermedio (decidido no tenerlo) y WhatsApp desde el número de la plataforma (el comercial escribe desde su móvil).

**Ajustes (2026-11-17)**: la dirección puede quitarle a un comercial la verificación en dos pasos; el enlace usa `?team=`; las liquidaciones se pagan en efectivo (quedan pagadas al liquidar y no se avisa al comercial); fuera la frase de «Clientes» sobre inquilinos y facturación.

**Revisión (2026-11-18)**: arreglos tras un análisis completo. Graves: las devoluciones de la suscripción no descontaban comisión (el cálculo solo leía los cobros `paid`) y un extra contratado después rebajaba la comisión de cobros anteriores (el reparto se congela ahora al cobrarse). Además: duplicados al editar un lead, topes de prueba sin carreras, importación y altas de una en una, liberación que respeta los seguimientos y no admite notas futuras, recordatorios de propuesta y avisos de impago solo cuando tienen sentido, propuestas caducadas que ya no se aceptan solas, cambio de decisión de un extra con descuento o reintegro, objetivos con lo que aportaba el cliente al pagar, demo repetible y un reinicio a la vez, y en las pantallas: carga y errores en todas las listas, la ficha no pierde lo escrito, «Ninguno» se respeta, el resumen con IA no se vuelve a pedir solo, importes con punto de miles, avisos que llevan a su pestaña y código del comercial editable en el registro.

**Funcionalidades (2026-11-18)**: «Recibido» de cada liquidación en efectivo con justificante en PDF; garantía de la venta (si el cliente se va antes de N meses, el fijo se descuenta y vuelve si se reactiva); tramos del fijo por venta y bonus por cumplir el objetivo al cerrar el mes; previsión del % a 6 meses para el comercial y para la dirección; comparativa del equipo por periodo. Fuera: los tramos no se recalculan si una venta del mes se anula después de cerrarlo.

### Nuevos planes: Basic por trastero y Pro hasta 1.000 (2026-11-18, 2 PR)

Tras revisar los precios de la competencia (decisiones de Jota: prueba sin método de pago, Basic por trastero exacto, SEPA incluida solo en Pro y Administrador (en Basic y Starter, como extra), Pro hasta 1.000 trasteros, al acabar la prueba sin pagar solo lectura, y los del plan gratis pasan a Basic con aviso).

| Plan          | Precio                        | Trasteros | Locales    | Usuarios        |
| ------------- | ----------------------------- | --------- | ---------- | --------------- |
| Basic         | 1 € por trastero, mínimo 19 € | 50        | 1          | 1 (+1 por 10 €) |
| Starter       | 79 €                          | 200       | 3          | 10              |
| Pro           | 149 €                         | 1.000     | Sin límite | Sin límite      |
| Administrador | 349 €                         | 1.500     | Sin límite | Sin límite      |

- **PR C** ✅ (2026-11-18): plan Basic con el extra interno «Trasteros de más» fijado 7 días antes de cada cobro (sin prorrateos, solo pago mensual), «Segundo usuario», extras limitados por plan y por cantidad, extras que sobran al cambiar de plan dados de baja con aviso, bajar de plan solo si cabe, Pro hasta 1.000 y Administrador hasta 1.500 (al llegar al tope, aviso y seguimiento para darle un precio a medida), plan gratis oculto, precios en la web, Suscripción, panel admin y simulador. Los trasteros de más cuentan como cuota del plan en las comisiones de los comerciales.
- **PR D** ✅ (2026-11-18): elegir plan al registrarse, prueba de 30 días sin método de pago con los límites del plan elegido, solo lectura al acabar sin pagar (403 `subscription_expired_read_only`; inquilinos, web y cobros siguen), avisos con plan, fecha e importe, y paso de los clientes del plan gratis a Basic con 30 días de aviso (también solo lectura si no pagan).
- **Revisión** ✅ (2026-11-18, PR apilada sobre la D): trasteros de más contados al cobrar y siempre con la cuota (también Redsys suelto y pago a mano), suspensión a los 30 días de solo lectura, pago tardío desde el día en que paga, fin de Stripe en solo lectura con su plan, sin «Pasar a Free», pagar su propio plan aunque no quepa, reducir usuarios en solo lectura, SEPA desde el solo lectura, y pantallas del admin y de Suscripción al día.
- **Citas de los comerciales** ✅ (2026-11-18): llamadas, videollamadas y visitas con fecha y hora en la ficha del comercial y desde la del lead del admin, con avisos al comercial al ponérsela, el día antes y una hora antes.
- **Leads del admin con comercial** ✅ (2026-11-18, #977): asignar un lead a un comercial desde el panel admin lo pone en su cartera; y en el listado del comercial sale el teléfono del prospecto (#976).

### Primer pago en un solo cobro ✅ (2026-11-18, #979)

La factura del primer pago y su fianza se pagan juntas en el enlace de la firma, el área de clientes, Redsys y la transferencia; un solo «Pago recibido»; en el panel, filtro «Pendiente de pago», fianza bajo su factura y primer pago en la ficha del contrato y en «Hoy».

### Analítica: revisión y mejoras (2026-11-19, #980–#981)

- **Revisión**: propietarios aparte como en Fiscalidad, locales por abrir fuera hasta que abren, aplicar el precio de un tipo también a sus trasteros libres, dinero solo con permisos, bajas, contactos y web con los días del negocio, ocupación mes a mes desde las estancias reales.
- **Mejoras**: resumen del mes frente al pasado, deuda por inquilino y local, cartera por debajo del precio, rendimiento por tipo, cuotas que entran y salen, escenarios de la previsión, aplicar varios precios a la vez, riesgo de baja con teléfono y acciones, tiempos de los contactos, coste por canal, comparar con el año pasado e informe del mes en PDF.

### Mercado: revisión y mejoras (2026-11-19, #982–#983)

- **Revisión**: tu ocupación como en Analítica y la de la competencia solo con inventario completo, cualquier comprobación cuenta como revisión, precios mayores que 0, alcance por local; en Posiciones en Google, totales de Google por día, sin comparar con un periodo incompleto, fallos pasajeros que no ocultan los datos e informe a quien lo pide.
- **Mejoras**: tu precio frente al mercado, precio comparable y por m², evolución de cada competidor, promociones con fin e histórico, plazo de revisión, «Sin cambios», pegar una tabla, leer su web con IA, avisos de subidas y agotados, características y CSV; en Posiciones en Google, semanas, año pasado, marca, dispositivos, búsquedas que sigues, detalle, de Google a reservas, páginas con pocos clics, buscar y exportar, destinatarios del informe y aviso de caídas.

### Demo comercial con datos ✅ (2026-11-19)

- Cuenta de demostración con datos de todo tipo, área de clientes y web pública de ejemplo; revisión y mejoras de la demo.

### Informes y asistente IA: revisión y mejoras ✅ (2026-11-19)

- Informes con el alcance por local de quien los pide, informes programados por correo y preguntas programadas al asistente.

### Configuración del panel del tenant: revisión y mejoras ✅ (2026-11-20, #995–#996)

- Arreglos de las 28 páginas por rol y mejoras: invitar con rol a medida y locales, avisos de cambios sin guardar, FAQ en inglés, blog programado, redirecciones de direcciones antiguas y respuesta de los correos a la dirección del negocio. La CI de e2e pasa a 14 tandas.

### Novedades, Cómo funciona y Soporte ✅ (2026-11-21, #997–#998)

- Novedades por plan y rol, reacciones, resumen mensual y prueba de extras desde la novedad; guías editables desde el panel admin con ayuda contextual en cada página; soporte con categorías, desde qué página se abre, respuesta del asistente antes de abrir el ticket, seguidores, reabrir, cambiar prioridad, estado del servicio y tiempos de respuesta.

### Trasteros cedidos ✅ (2026-11-21, #999–#1001)

- Prestar un trastero sin contrato, cobro ni factura (feature `unit_cession`, apagada por defecto; el super admin la activa por negocio en «Funciones premium»). Solo el propietario. Estado `ceded`, código de acceso propio, avisos antes de vencer y al vencer (sin liberar el trastero), cesiones sin fecha de fin con revisión periódica y pasar a contrato.

### «Hoy» del super admin: revisión y mejoras ✅ (2026-11-21/22, #1002–#1003)

- Lo apartado vuelve si empeora, secciones que fallan por separado, números que cuadran, € en riesgo, resumen desde la última visita, cobros de la suscripción rechazados, clientes que dejaron de entrar, plazos de respuesta de tickets (uno de prioridad urgente cuenta siempre), fallos de colas con reintentar, acciones en lote y atajos de teclado.

### Panel super admin: Métricas y Finanzas ✅ (2026-11-22, #1005–#1006)

- **Arreglos** (#1005): una sola definición del MRR sin IVA (`saas-metrics.ts`) para Métricas, «Hoy», la lista de tenants y las fotos mensuales; la prueba que acaba sin pagar no es cliente ni baja y el pago atrasado sigue en el MRR hasta suspender; retención, churn y LTV solo con quien pagó; previsión sin el mes en curso; conciliación cobro a cobro; formatos y refresco de 60 s en todo el panel.
- **Mejoras** (#1006): MRR con desglose, estados de cliente, retención en dinero, previsión con escenarios y precisión de las pasadas, concentración con aviso, anotaciones en los gráficos, comparación con el año pasado; en Finanzas, con o sin IVA, caja prevista frente al objetivo de cobro, IVA por trimestre, margen por mes y por tenant, coste de adquisición y exportar a CSV y PDF.

### Panel super admin: Salud, Adopción y Uso ✅ (2026-11-22, #1007–#1008)

- **Arreglos** (#1007): Salud por defecto solo de clientes que pagan, pruebas aparte con su activación, foto diaria sin escribir al consultar, reglas de adopción y uso en 90 días, coste de IA por modelo.
- **Mejoras** (#1008): pesos editables, riesgo de baja o probabilidad de pagar, lo que más resta con su acción, historial y mini gráfica, aviso de caída de 15 puntos, candidatos a subir de plan, matriz función × plan, previsión del almacenamiento, margen y consumo anómalo, y seguimientos en lote.

### Panel super admin: Leads ✅ (2026-11-22, #1009–#1010)

- **Arreglos** (#1009): duplicados, fechas reales, perdidos que vuelven a escribir, reasignar mueve la cartera del comercial, CSV sin fórmulas y Resultados con fases reales.
- **Mejoras** (#1010, 12): puntuación y valor estimado, reparto automático con plazo de respuesta, parados, descarte con motivo, fusión de duplicados, secuencias de correo, lista y vistas, importación, captura rápida, respuesta por correo dentro del lead y propuestas con apertura.

### Panel super admin: Tenants ✅ (2026-11-23, #1011–#1012)

- **Arreglos** (#1011): cobros que solo reactivan a quien estaba suspendido por impago, vaciado y anonimización más completos, cifras con la misma definición que el resto, impersonación de solo lectura con límites y sesiones revocables (`tokens_valid_after`).
- **Mejoras** (#1012): dar de baja separado de suspender y anonimización con plazo de gracia (programadas), vista previa en todos los cambios de suscripción, incoherencias con «Corregir», anular un pago a mano, impersonar como un usuario, exportación de datos en segundo plano y lista con pestaña «Bajas».

### Panel super admin: Equipo comercial ✅ (2026-11-24, #1013–#1016, 4 PR)

- **Reparto masivo** (#1013): importar un Excel y repartir prospectos entre comerciales (uno, por columna o a partes iguales), duplicados, lotes y aviso previo a la liberación.
- **Cartera manejable** (#1014): «Por hacer», lista y tablero, modo llamadas, acciones en lote, vistas guardadas y clientes con filtros y oportunidades.
- **No interesados y recuperación** (#1015): archivados con fecha de recuperación o «no volver a contactar», aviso de recuperar y comisión de recuperación (la mitad).
- **Carteras para la dirección** (#1016): todas las carteras en una tabla, ficha lateral, notas, reasignar, mover de fase, archivar y recuperar, con la actividad marcada «Dirección» y aviso a los comerciales sin contactar a tiempo.

### Panel super admin: Seguimientos, Trials, En riesgo y Oportunidades ✅ (2026-11-25, #1017–#1018)

- **Arreglos** (#1017): seguimientos sin los de comerciales, responsable por defecto, fechas en hora de Madrid, pruebas vencidas y «ignorar» por sección en «En riesgo», enfriamiento de 14 días entre propuestas de extras y pruebas de extras de una sola vez.
- **Mejoras** (#1018): bandeja unificada de seguimientos con «qué pasó», trials con progreso, probabilidad y mensajes, «En riesgo» con cuota en juego y responsable, y Oportunidades con descartes, propuesta a varios y paso al comercial.

### Panel super admin: Problemas de facturación y Dominios propios ✅ (2026-11-26, #1019–#1020)

- **Arreglos** (#1019): dominio «En pausa» cuando el plan ya no incluye la función, activar con comprobación de plan, DNS y https, registros de Veri\*Factu que nunca llegaban a enviarse y reenvío con motivo.
- **Mejoras** (#1020, 15): Facturación en pestañas (facturas, envíos atascados, tenants, certificados a 60 días, otros) con avisos al tenant; Dominios con comprobación completa, una sola vigilancia diaria, guía de activación con casillas, historial y «Pendiente de limpiar».

### SEO Avanzado ✅ (2026-11-26, #1021–#1032, 12 PR; plan en `docs/SEO_PLAN.md`)

Extra «SEO Avanzado» (`addon-seo-advanced`, 199 €/mes, fuera de los planes, incluye «SEO local») y panel admin → SEO para los proyectos de la plataforma (trasteros.pro).

- **Fase 1: base**
  - PR 1 (#1021): proyectos y dominios, Search Console con 16 meses y cruces, cola `seo`, migración de lo de «SEO local».
  - PR 2 (#1022): dominio secundario, importación de los Excel históricos de Search Console y panel con comparativas.
  - PR 3 (#1023): SISTRIX por MCP y por API con enrutador de proveedores, caché, presupuesto y datos de competencia.
- **Fase 2: investigación**
  - PR 4 (#1024): motor de oportunidades con puntuación y motivo.
  - PR 5 (#1025): palabras seguidas, URL objetivo, canibalización e indexación.
- **Fase 3: estrategia**
  - PR 6 (#1026): actuaciones con su antes y después y tareas SEO con tablero y calendario.
  - PR 7 (#1027): importación de los Excel maestros (GUÁRDALO y trasteros.pro).
  - PR 8 (#1028): conversiones de Google, alertas e informes semanal y mensual.
- **Fase 4: auditoría**
  - PR 9 (#1029): inspección de URL y PageSpeed, página del proyecto en pestañas.
  - PR 10 (#1030): rastreador propio de las webs.
- **Fase 5: IA y avanzado**
  - PR 11 (#1031): asistente de SEO y borradores de contenido.
  - PR 12 (#1032): Google Analytics del tráfico orgánico y visibilidad en buscadores de IA.
- **Fuera del plan** (por si se retoma): anotaciones automáticas desde el registro de acciones (§18.8), editar los grupos de palabras desde la pantalla de palabras, la etiqueta de Google en la lista de canibalización, la velocidad de la competencia, un navegador sin cabeza para webs que se pintan en el navegador, posiciones geolocalizadas (§16.7), backlinks más allá de `linktargets`, AI Tracker de SISTRIX (necesita proyectos suyos) y comprobar con la primera llamada real el formato de `ai_prompt_answers` y de la API clásica.
- **Pasos manuales tras desplegar** (detalle en `docs/DEPLOYMENT.md` §209): cuenta de servicio como usuario en Search Console y de Lector en GA4, clave de PageSpeed, «Conectar SISTRIX», crear el proyecto de trasteros.pro, activar la conexión de SISTRIX de la plataforma en GUÁRDALO e importar los dos maestros.

### Plan SEO de las webs (2026-11-26 → 12-01, #1036–#1060; plan en `docs/SEO_WEBS_PLAN.md`)

Auditoría de trasteros.pro (la web del SaaS) y guardalobox.es (GUÁRDALO, con dominio propio) y cuatro fases con las decisiones del dueño D1–D11.

- ✅ **Fase 1: indexación** — `noindex` en reserva, portal, firma y pago también en dominios propios y `robots.txt` sin esas rutas (#1037); indexación por negocio automática / sí / no en la ficha del tenant (#1038); subdominios `<slug>.trasteros.pro` sin indexar, con 308 al dominio propio (#1039); higiene de trasteros.pro (#1040); página de ciudad propia con un solo local, solo GUÁRDALO (#1042); `/precios` y `/contacto` con página propia (#1050); inglés sin ofrecer lo no traducido (#1051).
- ✅ **Fase 2: contenido y datos** — textos comerciales de trasteros.pro sin prometer de más (#1043); ficha con m² y reserva por tamaño y zonas sin afirmar presencia (#1045); nota de estrellas con todas las valoraciones (#1046); H1 editable, variables de dato real y página de Valencia en el panel (#1052).
- ✅ **Fase 3: blogs** — blog de TrasterOS con autor, fechas, redirecciones y calculadora con ejemplo (#1044) y con categorías, vista previa y programación (#1055); blog del negocio con un solo H1, autor y categorías (#1048).
- ✅ **Fase 4: medición y rendimiento** — eventos de GA4 en trasteros.pro (#1049) y en las webs de los negocios (#1053); webs de los negocios más ligeras, `@storageos/shared` también en ESM (#1054).
- ✅ **Restos (2026-12-01)**: imagen para redes por negocio, 404 con su marca y restos del plan (#1056); `lastmod` real en el sitemap de cada negocio y «En qué plan está» en las funcionalidades (#1060).
- ✅ **Segunda revisión (2026-12-02)**: arreglos de todos los fallos (#1067) y cinco funcionalidades (#1068); ver «Segunda revisión del SEO de las webs» más abajo.
- **Pendiente del dueño**: categorías del blog indexables (cuando haya más entradas), que el pie del dominio propio lleve a `/precios` y `/contacto`, captura para la página de viviendas, la pregunta «¿Qué planes incluyen el control de accesos?» (escrita a mano), «Cancela cuando quieras», crear la página de Valencia en el panel de GUÁRDALO y la guía comparativa (D7).
- **Pendiente de la asesoría**: los textos fiscales y legales de trasteros.pro (Veri\*Factu, representante, 303/347, IRPF, vivienda, RGPD, permanencia) y las páginas legales.
- **Pasos manuales**: un Proxy Host y su certificado por cada subdominio (DEPLOYMENT §215), revisar la lista de indexación y poner `jota` en «No» (§213), encender la página de ciudad solo en GUÁRDALO (§218) y configurar GA4 (§223, §227).

### Baja del plan con pago manual ✅ (2026-11-30, #1047)

El tenant que paga a mano pide la baja desde Suscripción; sigue activo hasta el fin del periodo pagado, un pago antes la anula y el cron la aplica al vencer. DEPLOYMENT §221.

### Fechas en hora de Madrid ✅ (2026-12-01, #1057–#1059 y #1063)

Las e2e calculaban «hoy» y «este mes» en UTC y fallaban de 22:00 a 24:00 UTC y en los bordes de mes y de cambio de hora: helper `apps/api/test/helpers/madrid-date.ts` en 76 suites (#1057, #1063 en PR). De paso, siete cálculos del API que usaban UTC donde el resto usa la zona del negocio (#1058, #1059; DEPLOYMENT §231 y §233).

### Pendientes pequeños cerrados ✅ (2026-12-01, #1061, #1062, #1064 y #1065)

- ✅ Verificación en dos pasos exigible a propietarios y gestores, a todo el equipo o a roles a medida concretos; solo la cambia el propietario (#1061, DEPLOYMENT §236).
- ✅ Plan Administrador v2: liquidación del propietario en PDF y Excel y factura de honorarios desde la liquidación (#1064, §235).

- ✅ Plazo configurable para firmar y pagar un trastero adicional del área de clientes, push de fin de contrato en el idioma del inquilino y smoke Playwright del recorrido real del portal (#1062, DEPLOYMENT §234).
- ✅ Franjas de acceso por credencial hasta las 24:00 (#1065, §237).
- La «auditoría de impersonación por acción» que seguía en la lista ya estaba hecha desde el 2026-11-04 (`audit_logs.impersonation_id`, DEPLOYMENT §80).

### Segunda revisión del SEO de las webs ✅ (2026-12-02, #1067–#1068)

Arreglos de todos los fallos de la segunda revisión (#1067, DEPLOYMENT §238): `/s/<slug>` solo redirige al subdominio cuando está listo, 404 de verdad y neutros para hosts de nadie, metadatos para todos los rastreadores, `lastmod` real de trasteros.pro (`content_updated_at`), un `@id` por local, imagen para redes en todas las páginas y vuelta de Redsys y GoCardless a la web desde la que se paga. Funcionalidades (#1068, §239–§240): prueba de SEO en la CI (`15-seo.spec.ts`), subdominios comodín `*.trasteros.pro` (ajuste global; la infraestructura se hace a mano), función única de direcciones de la web (`tenantWebAddress`), nota de valoraciones visible, primer pago medido en el servidor (GA4 Measurement Protocol) y SEO Avanzado conectado con los despliegues de las webs.

### Editor del blog ✅ (2026-12-02, #1069–#1070)

Editor de las entradas del blog de los negocios con barra de formato, imágenes en el texto con descripción obligatoria, vídeo de YouTube o Vimeo sin cookies, preguntas frecuentes, índice, recuadros destacados, minutos de lectura y copia del borrador; llamada a la acción final y barra fija del móvil configurables (#1069, DEPLOYMENT §241). El blog de trasteros.pro usa el mismo editor, con su tarjeta «Prueba TrasterOS 30 días gratis» y clics medidos (#1070, §242).

### Cobros del panel admin: arreglos y mejoras ✅ (2026-12-03, #1071–#1072)

Arreglos (#1071, DEPLOYMENT §243): el ciclo de la suscripción se guarda (`billing_cycle`) en vez de deducirse, una sola definición de la deuda (`computeSubscriptionDue`) en Cobros pendientes, estado de cuenta, «Hoy», Calendario y Finanzas, extras de la prueba sin cobrar hasta el primer pago, bajas con deuda, PDF de las facturas de suscripción (no se subía ninguno) y recordatorios de impago con un paso por día en hora de Madrid. Mejoras (#1072, §244): «Registrar pago» por cuotas, una fila por tenant con antigüedad, promesa de pago (hasta 60 días), vista previa e historial del escalado con textos propios, datos fiscales obligatorios antes de pagar y aviso de renovación a quien paga a mano (apagado por defecto). De paso, la cabecera del panel ya no se sale en el móvil sin locales (#1073).

### Cuenta SEPA, Remesas SEPA y TPV Redsys de la plataforma ✅ (2026-12-03, #1074–#1075 y #1077)

Arreglos (#1074, DEPLOYMENT §245): cuotas atrasadas en un adeudo (tope 3), un solo reintento tras una devolución, cupón del 100 % sin cobro, bajas que no pagan, cobros de Redsys sin respuesta a «Hoy» a las 48 h, la prueba del mandato de un tenant anonimizado guardada 14 meses, PDF que cierran Chrome al minuto (`IdlePdfBrowser`) y tenant `cancelled` en solo lectura. Mejoras (#1075, §246): respuesta del banco (pain.002) con su código, lista e historial de mandatos, «Cambiar de cuenta» y «Próximo adeudo» para el tenant, remesa automática por días con aviso, «No incluidos y por qué», «Probar TPV», actividad de Redsys y avisos al tenant del primer rechazo y de la tarjeta que caduca. Confirmar una remesa de madrugada ya registra los cobros (#1077).

### Seguros: asegurados y aviso de la baja ✅ (2026-12-03, #1076)

Periodos de seguro por contrato (`contract_insurance_periods`) con plan, prima y cobertura congelados, pestaña «Asegurados», informes `insured_units` e `insurance_month`, y fecha en que el inquilino avisó de la baja (`notice_received_on`), desde la que cuentan el preaviso y el fin de mes. DEPLOYMENT §247.

### Migración desde SpaceManager y similares ✅ (2026-12-04, #1078–#1079)

Relacionar columnas en los 8 importadores con la relación guardada por negocio y guía «Migrar desde otro programa»; saldos del sistema anterior como documento propio (`kind = 'legacy_balance'`, `SA-…`, sin numeración fiscal ni Veri\*Factu, sin recordatorios hasta activarlos) con deshacer; histórico de facturación de solo consulta (`legacy_invoices`) en la ficha y el área de clientes (#1078, DEPLOYMENT §248). Regla `RECEIVABLE_KIND`: deuda y cobro incluyen los saldos; facturación, no. Tras la primera migración real (#1079, §249): el área de clientes enseña el mandato SEPA, la próxima factura sigue a la recurrente (`nextContractCharge`) y el 347 incluye a quien pasa de 6.000 € en efectivo. Pendiente de la asesoría (ver «Pendientes / aparcadas»).

### Catálogo y precios del panel admin ✅ (2026-12-04, #1080–#1081)

Arreglos (#1080, DEPLOYMENT §250): **cálculo único de la cuota** (`computeSubscriptionCharge`) en todas las vías de cobro, el simulador y el MRR; precio del plan y del trastero de más congelados en la suscripción; cupón asignado a la suscripción; anual solo con precio anual; deuda de los extras cancelados conservada; comisión de Connect devuelta aparte; y el tenant acepta la propuesta desde Suscripción. Mejoras (#1081, §251): cambio de plan sin Stripe con vista previa (subir al momento, bajar al final del periodo pagado), cambios de precio programados con 30 días de aviso, extras por la misma vía que la cuota (Stripe automático, TPV aparte, recordatorios y baja al final del mes pagado), cupones con «Tenants que lo tienen», usos y CSV, propuestas que caducan con aviso e informe de comisiones neto.

### Demo con SEPA, Norma 43 y asesoría ✅ (2026-12-05, #1082)

La cuenta de demostración siembra acreedor SEPA, mandatos migrados y firmados online, remesas confirmadas de tres meses con devoluciones AM04 y MD06, la remesa de este mes por presentar, un extracto Norma 43 y la exportación para la asesoría, para la demo a un operador de 135 trasteros que viene de SpaceManager y cobra con BBVA. Ficheros de ejemplo y guion en `docs/demo/`. DEPLOYMENT §252.

### Domiciliación SEPA por tramos ✅ (2026-12-05, #1083)

La domiciliación de la plataforma se cobra por tramos de mandatos activos del tenant con sus inquilinos (nunca por remesa ni por recibo): Basic y Starter con el extra SEPA, 9 € hasta 150 y 15 € hasta 200; Pro y Administrador, 500 incluidos, +15 € hasta 1.000, +25 € hasta 1.500 y precio a medida por encima. Extra interno «Domiciliaciones adicionales» recalculado antes de cada cobro y cada mañana, aviso al 90 % y una vez por tramo; las cuentas actuales no los pagan hasta programar «Aplicar los tramos a las cuentas actuales» con 30 días de aviso. DEPLOYMENT §253.

### 🔴 Comodines en las comparaciones de texto ✅ (2026-12-05, #1085)

Prisma traduce `mode: 'insensitive'` a `ILIKE` sin escapar: un guion bajo en el email del portal entregaba la sesión de otro inquilino. Helpers `common/insensitive-match.ts` (igualdad real, segunda comprobación en memoria y búsquedas con `_` y `%` escapados) en los 64 usos y en 94 buscadores; los enlaces que dan acceso se envían siempre a la dirección guardada; prueba que recorre `apps/api/src` y falla con un filtro escrito a mano. DEPLOYMENT §254 (consultas para saber si alguien lo aprovechó y cerrar las sesiones abiertas del portal); `docs/AUDITORIA.md`.

### Comunicación del panel admin: arreglos y mejoras ✅ (2026-12-05/07, #1086–#1087)

Arreglos (#1086, DEPLOYMENT §255): destinatarios de cada anuncio guardados antes de enviar y sin duplicados al reanudar, una sola baja de «novedades y ofertas» por dirección (también por queja de spam), resumen de novedades por tandas, banners por nivel y prioridad con cierre por usuario, un correo = una fila en Correos enviados con su tenant y tipos nuevos. Mejoras (#1087, §256): hoja de destinatarios, «Reanudar», «Ver a quién» y prueba; público por situación de cobro, forma de cobro y funciones; hora de España en todo lo programado; cifras de cada novedad y del resumen mensual; banner automático de incidencia desde Estado del servicio; salud de la entrega con umbrales y aviso en «Hoy»; ficha de cada dirección y desbloqueo también en Brevo.

### Fianza de los trasteros cedidos ✅ (2026-12-07, #1088)

Fianza solo informativa de una cesión (importe, recibida, devuelta y nota): resumen «en tu poder / pendientes / por devolver» y filtro en Cedidos, devolución al terminar y propuesta en el asistente al pasar la cesión a contrato. Sin cobros, facturas, caja ni contabilidad. DEPLOYMENT §257.

### «Este mes» y cobrado único en el panel admin ✅ (2026-12-08, #1089–#1090)

Tarjeta «Este mes» en Métricas: esperado = cobrado + en curso + pendiente, con lo vencido de meses anteriores aparte y por forma de cobro (#1089, DEPLOYMENT §258). Después, una sola definición de «cobrado» de la plataforma (`loadPlatformCash`/`platformCashBetween`: bruto por fecha de cobro, devuelto por fecha de la devolución, neto = bruto − devuelto, sin exentas ni anulados) en el calendario, «Hoy», Finanzas, Métricas, objetivos, informe mensual y «Este mes», con la línea «Devuelto» en cada pantalla (#1090, §259).

### Casos de éxito en trasteros.pro ✅ (2026-12-08, #1091–#1092)

Página `/casos-de-exito` y un caso por cliente con 7 bloques activables, cifras destacadas, imágenes con texto alternativo, SEO, vista previa y formulario propio que entra en Leads; no se publica con un hueco `[cifra]` ni un bloque vacío; GUÁRDALO sembrado en borrador (#1091, DEPLOYMENT §260). Cifras calculadas con los datos del centro vinculado, franja en la portada, recuadro «Así lo usa…» en las funcionalidades y medición de visitas y clics sin datos personales (#1092, §261). **Pendiente del dueño**: rellenar los huecos, subir fotos y capturas de la cuenta demo, vincular GUÁRDALO, publicar y destacar.

### Comunicación del panel admin, segunda revisión ✅ (2026-12-09/10, #1094–#1095)

Arreglos (#1094, DEPLOYMENT §262): interruptor por tipo de correo automático, avisos de la prueba una vez por episodio, vista previa con el mismo render que el envío; la encuesta NPS pasa a contar como correo comercial y el envío se puede reanudar; 48 guías de ayuda (22 nuevas) y el «?» cubre todas las pantallas. Mejoras (#1095, §263): mapa de correos con prueba, historial de versiones y aviso de enlaces rotos; NPS con seguimiento, recordatorio, encuesta continua y respuesta de un clic; el asistente busca en las guías. **Pendiente del dueño**: revisar las 22 guías nuevas.

### Avisos al equipo configurables y por Telegram ✅ (2026-12-10, #1096–#1097)

Cada usuario elige por grupos qué avisos recibe en el móvil (§264) y por Telegram, con chat personal y un grupo por negocio (§265). Telegram va incluido en Pro y Administrador; para el resto, extra de 5 €. **Pendiente del dueño**: crear el bot en @BotFather, revisar el precio y nombrar Telegram en la política de privacidad. #1098 quitó unas marcas de conflicto que habían quedado en `CLAUDE.md`.

### Plataforma del panel admin y avisos: arreglos y mejoras ✅ (2026-12-10, #1099–#1100)

Arreglos (#1099, DEPLOYMENT §266) de Web, Blog, Páginas legales, Correo saliente, Telegram y push; entre los graves, una línea con miles de espacios bloqueaba el API y soporte podía aceptar los términos en nombre de un negocio. Mejoras (#1100, §267): agrupar avisos y horas de silencio, resumen diario y `/hoy` por Telegram, vigilancia del correo y reenvío por el otro proveedor, «quién ha aceptado» los textos legales, comprobación e historial del blog, publicación inmediata y antispam en los formularios de trasteros.pro.

### Asistente IA, IA de WhatsApp y Alertas al admin (2026-12-10, #1101–#1102)

Arreglos (#1101, fusionada, DEPLOYMENT §268), con tres decisiones del dueño: sin clave de IA no se responde; en los límites, 0 bloquea y vacío es sin tope; con el worker parado avisa el API. Además, coste de IA más real y avisos que solo constan como enviados si llegan. Mejoras (#1102, fusionada, §269): coste y margen, tope de gasto opcional, proveedor de respaldo en WhatsApp, tabla de avisos por canal, horas de silencio, vigilancia de las dos IA y «resuelto».

### Paquetes de respuestas de IA (2026-12-11, #1103, fusionada)

Dos extras mensuales de precio fijo (+500 respuestas, 15 € de serie) para la IA de WhatsApp y el chat con IA de la web, y límite de WhatsApp por plan. Decisión del dueño: paquetes de precio fijo, no pago por uso. DEPLOYMENT §270.

### Gateway de accesos (2026-12-17 → 12-22; programa en el repo privado `trasteros-gateway`)

Un equipo por local (Raspberry por defecto) que habla con las controladoras de las puertas y llama él a TrasterOS por HTTPS: funciona detrás de CG-NAT, sin IP pública ni puertos abiertos. Sustituye a la conexión directa con Dahua, que se retiró. El inquilino teclea **número de usuario + PIN de 4 cifras**; los números son por local, el toque de queda lo hace la controladora y el bloqueo por intentos fallidos, el gateway. El plan completo está en `docs/PLAN.md` del repo del gateway.

| Qué                                                                                                        | PR                          | Estado |
| ---------------------------------------------------------------------------------------------------------- | --------------------------- | ------ |
| Driver, nube, agente y pantallas                                                                           | #1133–#1136 y gateway #1–#4 | ✅     |
| Número + PIN                                                                                               | #1140 y gateway #5          | ✅     |
| Instalación con script y actualizaciones firmadas con vuelta atrás                                         | #1143 y gateway #6          | ✅     |
| Mantenimiento a distancia con WireGuard                                                                    | #1144 y gateway #7          | ✅     |
| Arreglos de la revisión (seguridad del equipo, núcleo y nube)                                              | #1145 y gateway #8–#9       | ✅     |
| Lo que pasa en la puerta: inventario, reloj, avisos en directo, entradas indebidas y corte con estado real | #1146 y gateway #10         | ✅     |
| Soporte sin túnel, controladora que cambia de IP, certificado nuevo y renumerar al trasladar               | #1147 y gateway #11         | ✅     |
| Despliegue por tandas, asistente de puesta en marcha, autoprueba y modo rescate                            | #1148 y gateway #12         | ✅     |

**Pendiente antes del primer centro**: redesplegar (DEPLOYMENT §295–§306), crear las claves de firma y del concentrador (§301–§302), publicar una versión del gateway, abrir el puerto UDP 51820 y probar en una Raspberry y una puerta reales. Lo nuevo desde la revisión solo se ha probado con simuladores.

**Más adelante**: contenedor en nuestro servidor para VPN o IP directa (a demanda, si un cliente lo pide) y «Gateway Lite» con ESP32 para centros de una sola controladora (`docs/PLAN.md` §16.1 y §16.2 del gateway).
