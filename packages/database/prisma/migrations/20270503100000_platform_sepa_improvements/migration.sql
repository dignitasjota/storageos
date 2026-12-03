-- Mejoras de «Cuenta SEPA» y «Remesas SEPA» de la plataforma (2026-12).

-- (1) Resultado del banco por adeudo: el código de rechazo o devolución (AM04,
-- MD06…) que dio el banco en su respuesta (pain.002) o el super admin a mano, y
-- cuándo se cargó la última respuesta del banco de cada remesa.
ALTER TABLE platform_sepa_remittance_items
  ADD COLUMN return_code TEXT;

ALTER TABLE platform_sepa_remittances
  ADD COLUMN bank_response_at TIMESTAMPTZ(6),
  -- (6) Cuándo se descargó el fichero (para no recordar subirlo si ya se hizo)
  -- y cuándo se envió el recordatorio del último día para subirlo.
  ADD COLUMN file_downloaded_at TIMESTAMPTZ(6),
  ADD COLUMN upload_reminded_at TIMESTAMPTZ(6);

-- (6) Remesa automática por lotes: días del mes en que se prepara (vacío = cada
-- día, como hasta ahora).
ALTER TABLE platform_sepa_settings
  ADD COLUMN auto_prepare_days INTEGER[] NOT NULL DEFAULT '{}';

-- (2) Mandatos: el que lo sustituyó al cambiar de cuenta (un adeudo ya anunciado
-- se cobra con el anterior), el aviso de caducidad de 60 días (una vez por
-- fecha de caducidad) y la última petición de una cuenta nueva al tenant.
ALTER TABLE platform_sepa_mandates
  ADD COLUMN replaced_by_id UUID,
  ADD COLUMN expiry_notified_for DATE,
  ADD COLUMN new_account_requested_at TIMESTAMPTZ(6);
