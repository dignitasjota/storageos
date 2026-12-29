-- Privilegios que las migraciones retiran al rol de la aplicación.
--
-- La copia de seguridad no los guarda y, al recrear las tablas, los privilegios
-- por defecto se los conceden otra vez. `restore-db` ejecuta este
-- fichero después de `pg_restore`. Se puede repetir sin efectos.
--
-- A mano:  psql -v ON_ERROR_STOP=1 -U <admin> -d <base> < scripts/app-role-privileges.sql
--
-- `packages/database/tests/app-role-privileges.test.ts` falla si las listas no
-- coinciden con las migraciones: al añadir un REVOKE, apúntalo aquí.
--
-- Es una sola sentencia a propósito (la prueba la ejecuta tal cual).
DO $restore$
DECLARE
  revoked_tables text[] := ARRAY[
    '_prisma_migrations',
    'admin_approval_requests',
    'admin_reviewed_jobs',
    'admin_today_assignments',
    'admin_today_daily',
    'admin_today_snoozes',
    'admin_today_visits',
    'ai_usage_events',
    'backup_status',
    'catalog_price_history',
    'cron_heartbeats',
    'cron_runs',
    'email_suppressions',
    'ga4_measurement_events',
    'gateway_maintenance_sessions',
    'gateway_release_files',
    'gateway_releases',
    'gateway_support_logs',
    'impersonation_logs',
    'mrr_forecasts',
    'mrr_snapshots',
    'platform_addon_offers',
    'platform_ai_health',
    'platform_ai_settings',
    'platform_ai_usage_events',
    'platform_alert_held',
    'platform_alert_incidents',
    'platform_alert_logs',
    'platform_alert_settings',
    'platform_alert_snapshots',
    'platform_announcement_recipients',
    'platform_announcements',
    'platform_banners',
    'platform_billing_settings',
    'platform_blog_cta_clicks',
    'platform_blog_post_versions',
    'platform_blog_posts',
    'platform_blog_slug_redirects',
    'platform_business_goals',
    'platform_chat_retries',
    'platform_contact_messages',
    'platform_coupon_redemptions',
    'platform_coupons',
    'platform_domain_checklists',
    'platform_domain_checks',
    'platform_domain_cleanups',
    'platform_domain_settings',
    'platform_dunning_events',
    'platform_dunning_settings',
    'platform_email_logs',
    'platform_email_settings',
    'platform_email_template_versions',
    'platform_email_templates',
    'platform_finance_settings',
    'platform_founder_offer',
    'platform_health_settings',
    'platform_help_misses',
    'platform_help_topics',
    'platform_invoice_lines',
    'platform_invoices',
    'platform_lead_activities',
    'platform_lead_followups',
    'platform_lead_sequence_enrollments',
    'platform_lead_sequences',
    'platform_lead_settings',
    'platform_leads',
    'platform_legal_acceptances',
    'platform_legal_documents',
    'platform_legal_versions',
    'platform_maintenances',
    'platform_marketing_spend',
    'platform_metric_annotations',
    'platform_news_opt_outs',
    'platform_nps_responses',
    'platform_nps_surveys',
    'platform_opportunity_dismissals',
    'platform_payment_promises',
    'platform_payment_settings',
    'platform_price_change_targets',
    'platform_price_changes',
    'platform_quote_offers',
    'platform_redsys_card_notices',
    'platform_redsys_cards',
    'platform_redsys_orders',
    'platform_redsys_settings',
    'platform_renewal_notice_settings',
    'platform_renewal_notices',
    'platform_sales_settings',
    'platform_security_settings',
    'platform_sepa_mandates',
    'platform_sepa_remittance_items',
    'platform_sepa_remittances',
    'platform_sepa_settings',
    'platform_service_incident_updates',
    'platform_service_incidents',
    'platform_service_status',
    'platform_subdomain_settings',
    'platform_success_stories',
    'platform_success_story_slug_redirects',
    'platform_success_story_stats',
    'platform_telegram_settings',
    'platform_webhook_cleanup_runs',
    'platform_webhook_settings',
    'platform_website',
    'platform_whatsapp_ai_settings',
    'processed_gocardless_events',
    'processed_stripe_events',
    'product_update_digest_runs',
    'product_updates',
    'sales_account_profiles',
    'sales_addon_claims',
    'sales_appointments',
    'sales_assignments',
    'sales_cadence_enrollments',
    'sales_cadences',
    'sales_commission_concepts',
    'sales_commission_items',
    'sales_commission_plans',
    'sales_materials',
    'sales_recoveries',
    'sales_settlements',
    'sales_targets',
    'sales_templates',
    'sales_wins',
    'security_alert_states',
    'security_block_history',
    'security_blocks',
    'security_events',
    'seo_api_samples',
    'seo_deploy_versions',
    'seo_keywords',
    'seo_oauth_states',
    'super_admin_audit_logs',
    'super_admin_known_devices',
    'super_admin_notification_reads',
    'super_admin_notifications',
    'super_admin_push_subscriptions',
    'super_admin_recovery_codes',
    'super_admin_saved_views',
    'super_admin_sessions',
    'super_admins',
    'support_canned_responses',
    'system_maintenance',
    'tenant_activity_days',
    'tenant_followups',
    'tenant_health_daily',
    'tenant_health_snapshots',
    'tenant_lifecycle_emails',
    'tenant_storage_usage',
    'tenant_storage_usage_history'
  ];
  -- El rol las lee, pero no escribe en ellas.
  read_only_tables text[] := ARRAY[
    'subscription_addons',
    'subscription_plans'
  ];
  revoked_functions text[] := ARRAY[
    'seo_migrate_search_console()'
  ];
  item text;
  granted text;
BEGIN
  FOREACH item IN ARRAY revoked_tables LOOP
    -- Una copia antigua puede no tener todavía alguna tabla.
    IF to_regclass(format('public.%I', item)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM storageos_app', item);
    END IF;
  END LOOP;

  FOREACH item IN ARRAY read_only_tables LOOP
    IF to_regclass(format('public.%I', item)) IS NOT NULL THEN
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON TABLE public.%I FROM storageos_app', item);
    END IF;
  END LOOP;

  FOREACH item IN ARRAY revoked_functions LOOP
    IF to_regprocedure('public.' || item) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, storageos_app', item);
    END IF;
  END LOOP;

  SELECT string_agg(name, ', ') INTO granted
    FROM unnest(revoked_tables) AS name
   WHERE to_regclass(format('public.%I', name)) IS NOT NULL
     AND has_table_privilege(
           'storageos_app', to_regclass(format('public.%I', name)), 'SELECT,INSERT,UPDATE,DELETE');
  IF granted IS NOT NULL THEN
    RAISE EXCEPTION 'storageos_app conserva privilegios sobre: %', granted;
  END IF;

  SELECT string_agg(name, ', ') INTO granted
    FROM unnest(read_only_tables) AS name
   WHERE to_regclass(format('public.%I', name)) IS NOT NULL
     AND has_table_privilege(
           'storageos_app', to_regclass(format('public.%I', name)), 'INSERT,UPDATE,DELETE');
  IF granted IS NOT NULL THEN
    RAISE EXCEPTION 'storageos_app conserva la escritura sobre: %', granted;
  END IF;
END
$restore$;
