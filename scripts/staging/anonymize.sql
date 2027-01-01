-- Convierte la copia de staging en datos de prueba, EN EL SITIO. Se lanza con
-- `staging-db` (docs/STAGING.md); `guard.sql` impide usarlo sobre otra base.
--
--  1. Borra sesiones, claves, tarjetas, equipos y conexiones con proveedores.
--  2. Pone nombres, documentos y contactos de mentira pero creíbles.
--  3. Sustituye TODO el texto restante (`rehearsal/anonymize.sql`): una columna nueva
--     queda cubierta sin tocar nada aquí.
--  4. Comprueba (`checks.sql`) y, solo entonces, marca la base como anonimizada.
--
-- No cambian: identificadores, importes, fechas, estados, números de contrato y de
-- factura, códigos de trastero ni las relaciones.
\set ON_ERROR_STOP on
\ir guard.sql

UPDATE staging.environment SET anonymized_at = NULL, before = (
  SELECT jsonb_object_agg(t, n) FROM (
    SELECT 'tenants' t, count(*) n FROM tenants UNION ALL SELECT 'customers', count(*) FROM customers
    UNION ALL SELECT 'facilities', count(*) FROM facilities UNION ALL SELECT 'units', count(*) FROM units
    UNION ALL SELECT 'contracts', count(*) FROM contracts UNION ALL SELECT 'reservations', count(*) FROM reservations
    UNION ALL SELECT 'invoices', count(*) FROM invoices UNION ALL SELECT 'invoice_items', count(*) FROM invoice_items
    UNION ALL SELECT 'payments', count(*) FROM payments UNION ALL SELECT 'sepa_mandates', count(*) FROM sepa_mandates
    UNION ALL SELECT 'access_credentials', count(*) FROM access_credentials
  ) c);

BEGIN;
-- ---------------------------------------------------------------------------
-- 1. Fuera secretos, sesiones y conexiones. Con las claves ajenas ACTIVAS: lo que
--    dependa se borra o se suelta como diga cada relación.
-- ---------------------------------------------------------------------------
-- Las puertas se quedan, sin su equipo: en staging se simulan.
UPDATE access_devices SET controller_id = NULL, provider = 'stub', control_url = NULL,
  control_secret_encrypted = NULL, api_key_hash = NULL, api_key_preview = NULL, mqtt_topic = NULL;

DO $purge$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    -- Sesiones, enlaces de un solo uso y dispositivos de las personas.
    'sessions','super_admin_sessions','email_verification_tokens','password_reset_tokens',
    'recovery_codes','super_admin_recovery_codes','user_passkeys','push_subscriptions',
    'super_admin_push_subscriptions','super_admin_known_devices','telegram_chats','invitations',
    'security_events','security_blocks','security_block_history','security_alert_states',
    -- Claves e integraciones de los negocios.
    'api_keys','webhook_deliveries','webhooks','redsys_settings','gocardless_settings',
    'google_ads_settings','meta_ads_settings','holded_settings','sepa_settings',
    'tenant_aeat_credentials','tenant_email_domains','tenant_social_accounts',
    'tenant_whatsapp_settings','tenant_stripe_accounts','tenant_ga4','tenant_search_console',
    'ga4_measurement_events','ad_conversion_uploads','payment_methods',
    -- Ajustes con claves de la plataforma: la aplicación los vuelve a crear vacíos.
    'platform_redsys_cards','platform_ai_settings','platform_alert_settings',
    'platform_billing_settings','platform_email_settings','platform_redsys_settings',
    'platform_sepa_settings','platform_telegram_settings','platform_whatsapp_ai_settings',
    'platform_website','platform_chat_retries','platform_domain_checks',
    'platform_domain_checklists','platform_domain_cleanups',
    -- Puertas y cámaras: ningún equipo real puede volver a conectarse.
    'access_orders','access_credential_sync','access_controller_unknown_refs',
    'access_keypad_numbers','gateway_support_logs','gateway_maintenance_sessions',
    'access_controllers','gateways','gateway_release_files','gateway_releases',
    'camera_events','camera_devices',
    -- Ficheros originales: el almacén de staging empieza vacío.
    'customer_documents','contract_inspection_photos','delinquency_case_files',
    'facility_documents','tenant_data_exports','report_runs','tenant_storage_usage'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('DELETE FROM public.%I', t);
    END IF;
  END LOOP;
  -- SEO Avanzado y Search Console: todo son dominios, páginas y búsquedas reales.
  FOR t IN
    SELECT c.relname FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
       AND c.relname ~ '^(seo_|search_console_|ga4_)'
  LOOP
    EXECUTE format('TRUNCATE public.%I CASCADE', t);
  END LOOP;
END
$purge$;

SET LOCAL session_replication_role = replica;

-- Columnas que guardan un secreto, un fichero, una dirección o un rastro de la persona:
-- vacías. Por el nombre, para que las nuevas entren solas.
DO $empty$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT table_name, column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
     WHERE table_schema = 'public' AND is_generated = 'NEVER'
  LOOP
    IF c.is_nullable = 'YES' AND c.data_type IN ('text', 'character varying', 'jsonb') AND c.column_name ~
      ('(encrypted|secret|secret_hash|token_hash|reply_token|password_hash|pin_hash|challenge)$'
       || '|(image|logo|favicon|background|photo|pdf|receipt|snapshot|attachment|media|storage|file)_key$'
       || '|(pdf|file|video|logo|image|plan_image|control|external_site|maps|invoice|download|review|thumbnail|booking|external|qr_code|page)_url$'
       || '|(^|_)(ip|user_agent)$|signature_image|typed_signature|^custom_domain|^stripe_'
       || '|analytics_id|gtm_container_id|google_ads_id|pixel_id|(client|session)_id$|site_verification'
       || '|^(issuer|recipient)_snapshot$|gateway_response|aeat_response|^holded_|click_ids|ssh_')
    THEN
      EXECUTE format('UPDATE public.%I SET %I = NULL WHERE %I IS NOT NULL',
        c.table_name, c.column_name, c.column_name);
    ELSIF c.column_default IS NOT NULL
      AND c.column_name ~ '(attachments|photos|^images|image_alts|^web_(sections|content|seo|legal))$' THEN
      EXECUTE format('UPDATE public.%I SET %I = DEFAULT', c.table_name, c.column_name);
    END IF;
  END LOOP;
END
$empty$;

-- ---------------------------------------------------------------------------
-- 2. Personas y negocios de mentira. El mismo registro recibe siempre lo mismo
--    dentro de una ejecución; la sal cambia en cada una.
-- ---------------------------------------------------------------------------
SELECT set_config('staging.salt', gen_random_uuid()::text, false) \g /dev/null
CREATE FUNCTION pg_temp.n(v text, modulo int) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT (('x' || substr(md5(current_setting('staging.salt') || v), 1, 8))::bit(32)::bigint % modulo)::int
$$;
CREATE FUNCTION pg_temp.first_name(v text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT (ARRAY['Ana','Luis','Marta','Carlos','Lucía','Javier','Elena','Pablo','Sara','Diego','Nuria',
    'Andrés','Clara','Hugo','Irene','Raúl','Paula','Iván','Rosa','Marcos','Alba','Sergio','Julia','Óscar',
    'Noa','Víctor','Laura','Rubén','Inés','Adrián'])[1 + pg_temp.n(v || 'f', 30)]
$$;
CREATE FUNCTION pg_temp.last_name(v text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT (ARRAY['Ficticio','Prueba','Ejemplo','Ensayo','Simulado','Muestra','Imaginario','Inventado'])[1 + pg_temp.n(v || 'l', 8)]
    || ' ' || (ARRAY['García','López','Sanz','Ruiz','Vidal','Moreno','Gil','Ramos','Ortega','Castro','Navarro',
    'Molina','Serrano','Blanco','Suárez','Ibáñez','Cano','Prieto','Méndez','Vega'])[1 + pg_temp.n(v || 'm', 20)]
$$;
CREATE FUNCTION pg_temp.email(v text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT 'persona-' || substr(md5(current_setting('staging.salt') || v), 1, 12) || '@example.invalid'
$$;
-- Prefijo 000: no existe, nadie puede recibir la llamada.
CREATE FUNCTION pg_temp.phone(v text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT '+34000' || lpad(pg_temp.n(v || 'p', 1000000)::text, 6, '0')
$$;
-- NIF con la letra o el control correctos: la aplicación los valida.
CREATE FUNCTION pg_temp.dni(v text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT lpad(x::text, 8, '0') || substr('TRWAGMYFPDXBNJZSQVHLCKE', x % 23 + 1, 1)
    FROM (SELECT pg_temp.n(v || 'd', 99999999) AS x) s
$$;
CREATE FUNCTION pg_temp.cif(v text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT 'B' || d || ((10 - (
      (SELECT sum(CASE WHEN i % 2 = 0 THEN c ELSE (c * 2) / 10 + (c * 2) % 10 END)
         FROM (SELECT i, substr(d, i, 1)::int AS c FROM generate_series(1, 7) i) x) % 10)) % 10)::text
    FROM (SELECT lpad(pg_temp.n(v || 'c', 9999999)::text, 7, '0') AS d) s
$$;

UPDATE customers SET
  first_name = CASE WHEN first_name IS NOT NULL THEN pg_temp.first_name(id::text) END,
  last_name = CASE WHEN last_name IS NOT NULL THEN pg_temp.last_name(id::text) END,
  company_name = CASE WHEN company_name <> '' THEN 'Empresa Ficticia ' || substr(id::text, 25, 6) || ' SL' ELSE company_name END,
  document_number = CASE WHEN document_number <> '' THEN
    CASE WHEN customer_type::text = 'business' THEN pg_temp.cif(id::text) ELSE pg_temp.dni(id::text) END ELSE document_number END,
  email = CASE WHEN email <> '' THEN pg_temp.email(tenant_id::text || lower(email)) ELSE email END,
  phone = CASE WHEN phone <> '' THEN pg_temp.phone(id::text) ELSE phone END,
  address = CASE WHEN address <> '' THEN 'Calle de Prueba, ' || (1 + pg_temp.n(id::text, 200)) ELSE address END,
  city = CASE WHEN city <> '' THEN 'Ciudad de Prueba' ELSE city END,
  postal_code = CASE WHEN postal_code <> '' THEN '00000' ELSE postal_code END,
  emergency_contact_name = CASE WHEN emergency_contact_name <> '' THEN pg_temp.first_name(id::text || 'e') ELSE emergency_contact_name END,
  emergency_contact_phone = CASE WHEN emergency_contact_phone <> '' THEN pg_temp.phone(id::text || 'e') ELSE emergency_contact_phone END,
  bill_to_name = CASE WHEN bill_to_name IS NOT NULL THEN 'Facturación Ficticia ' || substr(id::text, 25, 6) || ' SL' END,
  bill_to_tax_id = CASE WHEN bill_to_tax_id IS NOT NULL THEN pg_temp.cif(id::text || 'b') END,
  portal_access_enabled = false;

-- Los datos congelados en cada factura, iguales a los de su inquilino.
UPDATE invoices i SET
  customer_name_snapshot = CASE WHEN i.customer_name_snapshot IS NOT NULL THEN
    COALESCE(c.bill_to_name, NULLIF(c.company_name, ''), concat_ws(' ', c.first_name, c.last_name)) END,
  customer_tax_id_snapshot = CASE WHEN i.customer_tax_id_snapshot IS NOT NULL THEN COALESCE(c.bill_to_tax_id, c.document_number) END,
  customer_address_snapshot = CASE WHEN i.customer_address_snapshot IS NOT NULL THEN concat_ws(', ', c.address, c.city) END
 FROM customers c WHERE c.id = i.customer_id;
UPDATE invoices SET customer_name_snapshot = NULL, customer_tax_id_snapshot = NULL, customer_address_snapshot = NULL
 WHERE customer_id IS NULL;

-- De los conceptos se conserva la clase (Analítica la lee) y el número de contrato.
UPDATE invoice_items SET description = CASE
    WHEN description ~* '^primera mensualidad' THEN 'Primera mensualidad'
    WHEN description ~* 'mes gratis' THEN 'Alquiler — mes gratis'
    WHEN description ~* '^(alquiler|cuota|arrendamiento)' THEN 'Alquiler'
    WHEN description ~* 'protecci|seguro' THEN 'Protección de contenido — Plan de prueba'
    WHEN description ~* '^fianza' THEN 'Fianza del contrato'
    WHEN description ~* '^recargo' THEN 'Recargo por mora'
    WHEN description ~* '^pase nocturno' THEN 'Pase nocturno'
    WHEN description ~* '^(abono|rectific|anulaci)' THEN 'Abono'
    WHEN description ~* '^(se.al|reserva)' THEN 'Señal de reserva'
    ELSE 'Concepto de prueba' END
  || COALESCE(' ' || substring(description FROM 'CT-\d{4}-\d+'), '');

UPDATE users SET
  full_name = pg_temp.first_name(id::text) || ' ' || pg_temp.last_name(id::text),
  email = pg_temp.email(id::text), phone = CASE WHEN phone <> '' THEN pg_temp.phone(id::text) ELSE phone END,
  -- No es un hash: con estas cuentas no se puede entrar.
  password_hash = 'sin-acceso', two_factor_enabled = false, pending_email = NULL;
UPDATE super_admins SET
  full_name = pg_temp.first_name(id::text) || ' ' || pg_temp.last_name(id::text), email = pg_temp.email(id::text),
  password_hash = 'sin-acceso', two_factor_enabled = false, pending_email = NULL, is_active = false, is_owner = false;

-- Los negocios. Solo se reconoce el del dueño de la plataforma (`:keep_slug`).
-- Primero un valor único cualquiera: al repetirlo, «negocio-10» podría estar aún en uso.
UPDATE tenants SET slug = 'tmp-' || id WHERE slug <> :'keep_slug';
UPDATE facilities SET public_slug = 'tmp-' || id WHERE public_slug IS NOT NULL
  AND tenant_id NOT IN (SELECT id FROM tenants WHERE slug = :'keep_slug');
UPDATE unit_types SET name = 'tmp-' || id;
WITH t AS (SELECT id, slug = :'keep_slug' AS keep, to_char(row_number() OVER (ORDER BY created_at, id), 'FM9900') AS n FROM tenants)
UPDATE tenants x SET
  name = CASE WHEN keep THEN name ELSE 'Trasteros Ficticios ' || n END,
  slug = CASE WHEN keep THEN slug ELSE 'negocio-' || n END,
  tax_id = CASE WHEN tax_id <> '' THEN pg_temp.cif(x.id::text) ELSE tax_id END,
  billing_legal_name = CASE WHEN billing_legal_name <> '' THEN 'Sociedad Ficticia ' || n || ' SL' ELSE billing_legal_name END,
  billing_email = CASE WHEN billing_email <> '' THEN pg_temp.email(x.id::text) ELSE billing_email END,
  contact_email = CASE WHEN contact_email <> '' THEN pg_temp.email(x.id::text) ELSE contact_email END,
  contact_phone = CASE WHEN contact_phone <> '' THEN pg_temp.phone(x.id::text) ELSE contact_phone END,
  transfer_iban = NULL, offline_transfer_enabled = false, offline_sepa_enabled = false,
  custom_domain_verified_at = NULL, custom_domain_paused_verified_at = NULL, custom_domain_ready_at = NULL,
  subdomain_ready_at = NULL, two_factor_scope = 'none', two_factor_required_role_ids = '{}',
  -- Nada que mandar a la AEAT con datos inventados; se puede activar para probar (simulado).
  verifactu_enabled = false, card_provider = NULL, invoicing_mode = 'app', invoicing_mode_pending = NULL
 FROM t WHERE t.id = x.id;

WITH f AS (
  SELECT f.id, t.slug = :'keep_slug' AS keep, row_number() OVER (PARTITION BY f.tenant_id ORDER BY f.created_at, f.id) AS n
    FROM facilities f JOIN tenants t ON t.id = f.tenant_id)
UPDATE facilities x SET
  name = CASE WHEN keep THEN name ELSE 'Local ' || n END,
  public_slug = CASE WHEN keep OR public_slug IS NULL THEN public_slug ELSE 'local-' || n END,
  city = CASE WHEN keep OR city IS NULL THEN city ELSE 'Ciudad de Prueba' END,
  address = CASE WHEN address <> '' THEN 'Calle de Prueba, ' || n ELSE address END,
  latitude = NULL, longitude = NULL
 FROM f WHERE f.id = x.id;
WITH u AS (SELECT id, row_number() OVER (PARTITION BY tenant_id ORDER BY created_at, id) AS n FROM unit_types)
UPDATE unit_types x SET name = CASE WHEN property_kind = 'housing' THEN 'Vivienda tipo ' ELSE 'Trastero tipo ' END || n
 FROM u WHERE u.id = x.id;
UPDATE owners SET legal_name = 'Propietario Ficticio ' || substr(id::text, 25, 6), tax_id = pg_temp.cif(id::text);
UPDATE leads SET first_name = CASE WHEN first_name IS NOT NULL THEN pg_temp.first_name(id::text) END,
  last_name = CASE WHEN last_name IS NOT NULL THEN pg_temp.last_name(id::text) END;

-- Mandatos: el IBAN de prueba lo cifra después `staging-seed` con la clave de staging.
UPDATE sepa_mandates SET iban_encrypted = 'pendiente', iban_last4 = '1332', debtor_name = NULL, document_text = NULL;
UPDATE platform_sepa_mandates SET iban_encrypted = 'pendiente', iban_last4 = '1332', document_text = NULL;
UPDATE owners SET iban_last4 = NULL;
-- Accesos: sin PIN ni tarjeta; `staging-seed` pone un PIN de prueba a cada uno.
UPDATE access_credentials SET secret_preview = NULL, rfid_uid = NULL;
UPDATE contracts SET signing_token_expires_at = NULL, first_payment_deadline = NULL;
UPDATE subscription_plans SET stripe_price_id = NULL, stripe_price_id_yearly = NULL;
COMMIT;

-- ---------------------------------------------------------------------------
-- 3. Todo el texto que queda. Se saltan el contenido público de la plataforma y las
--    columnas que se acaban de reescribir.
-- ---------------------------------------------------------------------------
SELECT set_config('anon.skip', array_to_string(ARRAY[
  'subscription_plans.*','subscription_addons.*','platform_help_topics.*','product_updates.*',
  'platform_legal_documents.*','platform_legal_versions.*','platform_blog_posts.*',
  'platform_blog_post_versions.*','platform_blog_slug_redirects.*','platform_email_templates.*',
  'platform_email_template_versions.*','platform_founder_offer.*',
  'customers.first_name','customers.last_name','customers.company_name','customers.document_type',
  'customers.document_number','customers.email','customers.phone','customers.address','customers.city',
  'customers.postal_code','customers.emergency_contact_name','customers.emergency_contact_phone',
  'customers.bill_to_name','customers.bill_to_tax_id',
  'invoices.customer_name_snapshot','invoices.customer_tax_id_snapshot','invoices.customer_address_snapshot',
  'invoice_items.description','users.full_name','users.email','users.phone','users.password_hash',
  'super_admins.full_name','super_admins.email','super_admins.password_hash',
  'tenants.name','tenants.slug','tenants.tax_id','tenants.billing_legal_name','tenants.billing_email',
  'tenants.contact_email','tenants.contact_phone',
  'facilities.name','facilities.public_slug','facilities.city','facilities.address',
  'unit_types.name','owners.legal_name','owners.tax_id','leads.first_name','leads.last_name',
  'sepa_mandates.iban_encrypted','sepa_mandates.iban_last4',
  'platform_sepa_mandates.iban_encrypted','platform_sepa_mandates.iban_last4'
], ','), false) \g /dev/null
\ir ../rehearsal/anonymize.sql

\ir checks.sql
UPDATE staging.environment SET anonymized_at = now(), pending = false;
