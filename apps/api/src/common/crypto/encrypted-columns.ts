/**
 * Todo lo que se guarda cifrado con `CryptoService` y con qué contexto (AAD),
 * para poder pasarlo a otra clave. **Una columna cifrada nueva se apunta aquí**
 * (`encrypted-columns.spec.ts` lo comprueba contra el esquema).
 */
export interface EncryptedColumn {
  table: string;
  column: string;
  /** Columnas de la fila que hacen falta para saber el contexto. */
  context?: readonly string[];
  aad: (row: Record<string, string | null>) => string;
  /** Clave primaria (por defecto `id`). */
  pk?: string;
  /** La columna es `bytea` con el sobre en UTF-8. */
  bytes?: boolean;
  /** Prefijo delante del sobre; sin él, el valor no está cifrado y se deja. */
  prefix?: string;
}

const byTenant = (table: string, ...columns: string[]): EncryptedColumn[] =>
  columns.map((column) => ({
    table,
    column,
    context: ['tenant_id'],
    aad: (row) => row.tenant_id as string,
  }));

const byRow = (table: string, ...columns: string[]): EncryptedColumn[] =>
  columns.map((column) => ({ table, column, context: ['id'], aad: (row) => row.id as string }));

const fixed = (table: string, column: string, aad: string): EncryptedColumn => ({
  table,
  column,
  aad: () => aad,
});

const seoConnection = (column: string, field: string): EncryptedColumn => ({
  table: 'seo_provider_connections',
  column,
  context: ['tenant_id', 'provider'],
  aad: (row) => `seo-provider:${row.tenant_id ?? 'platform'}:${row.provider}:${field}`,
});

export const ENCRYPTED_COLUMNS: readonly EncryptedColumn[] = [
  ...byRow(
    'tenants',
    'reminders_ics_token_encrypted',
    'ga4_api_secret_encrypted',
    'ai_own_api_key_encrypted',
  ),
  ...byRow('users', 'two_factor_secret', 'two_factor_pending_secret'),
  ...byRow('super_admins', 'two_factor_secret', 'two_factor_pending_secret'),
  ...byRow('contracts', 'signing_token_encrypted'),

  ...byTenant('access_controllers', 'password_encrypted'),
  ...byTenant('access_credentials', 'secret_encrypted'),
  ...byTenant('access_devices', 'control_secret_encrypted'),
  ...byTenant('camera_devices', 'control_secret_encrypted'),
  ...byTenant('communications', 'secrets_encrypted'),
  ...byTenant('gocardless_settings', 'access_token_encrypted', 'webhook_secret_encrypted'),
  ...byTenant(
    'google_ads_settings',
    'client_secret_encrypted',
    'developer_token_encrypted',
    'refresh_token_encrypted',
  ),
  ...byTenant('holded_settings', 'api_key_encrypted'),
  ...byTenant('meta_ads_settings', 'access_token_encrypted'),
  ...byTenant('owners', 'iban_encrypted'),
  ...byTenant('payment_methods', 'gateway_token_encrypted'),
  ...byTenant('redsys_settings', 'secret_key_encrypted'),
  ...byTenant('sepa_mandates', 'iban_encrypted'),
  ...byTenant('sepa_settings', 'creditor_iban_encrypted'),
  ...byTenant('tenant_aeat_credentials', 'cert_password_encrypted'),
  ...byTenant('tenant_aeat_credentials', 'cert_p12_encrypted').map((c) => ({ ...c, bytes: true })),
  ...byTenant('tenant_social_accounts', 'access_token_encrypted'),
  ...byTenant(
    'tenant_whatsapp_settings',
    'access_token_encrypted',
    'own_ai_api_key_encrypted',
    'app_secret_encrypted',
    'webhook_verify_token_encrypted',
  ),
  ...byTenant('webhooks', 'secret', 'previous_secret'),
  ...byTenant('platform_sepa_mandates', 'iban_encrypted'),
  ...byTenant('platform_redsys_cards', 'identifier_encrypted').map((c) => ({
    ...c,
    pk: 'tenant_id',
  })),

  fixed('platform_ai_settings', 'api_key_encrypted', 'platform-ai-settings'),
  fixed('platform_alert_settings', 'telegram_bot_token_encrypted', 'platform-chat-telegram'),
  fixed('platform_alert_settings', 'slack_webhook_url_encrypted', 'platform-chat-slack'),
  fixed('platform_billing_settings', 'holded_api_key_encrypted', 'platform-holded'),
  fixed('platform_redsys_settings', 'secret_key_encrypted', 'platform-redsys-settings'),
  fixed('platform_sepa_settings', 'creditor_iban_encrypted', 'platform-sepa-settings'),
  {
    ...fixed('platform_sepa_remittances', 'xml', 'platform-sepa-remittance-xml'),
    prefix: 'enc:',
  },
  fixed('platform_telegram_settings', 'bot_token_encrypted', 'platform-telegram-bot'),
  fixed('platform_website', 'ga4_api_secret_encrypted', 'platform-ga4-mp'),
  fixed('platform_whatsapp_ai_settings', 'api_key_encrypted', 'platform-whatsapp-ai'),
  fixed('platform_whatsapp_ai_settings', 'backup_api_key_encrypted', 'platform-whatsapp-ai-backup'),

  seoConnection('client_info_encrypted', 'client'),
  seoConnection('access_token_encrypted', 'access'),
  seoConnection('refresh_token_encrypted', 'refresh'),
  seoConnection('api_key_encrypted', 'api_key'),
  fixed(
    'seo_oauth_states',
    'code_verifier_encrypted',
    'seo-provider:platform:sistrix_mcp:verifier',
  ),
];
