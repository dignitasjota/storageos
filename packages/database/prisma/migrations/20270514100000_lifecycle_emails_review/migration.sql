-- Correos automáticos: un interruptor por tipo (antes cuatro, y varios correos
-- colgaban de los que no eran), importe del correo desde el cálculo único y fin
-- del texto propio de «Pago de la cuota pendiente» (lo edita Recordatorios de impago).

ALTER TABLE platform_alert_settings
  ADD COLUMN send_trial_ended BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN send_free_plan BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN send_suspension BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN send_unverified BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN send_extra_trial BOOLEAN NOT NULL DEFAULT true;

-- «La prueba ha terminado» colgaba del interruptor de los recordatorios: quien lo
-- tenía apagado sigue sin recibirlo.
UPDATE platform_alert_settings SET send_trial_ended = send_trial_reminders;

-- `{importe}` ahora lleva su periodo («79,00 € al mes» o «790,00 € al año»).
UPDATE platform_email_templates
SET subject = REPLACE(subject, '{importe} al mes', '{importe}'),
    body = REPLACE(body, '{importe} al mes', '{importe}')
WHERE subject LIKE '%{importe} al mes%' OR body LIKE '%{importe} al mes%';

-- El texto propio de «Pago de la cuota pendiente» pasa al primer recordatorio de
-- Recordatorios de impago si este no tiene texto propio. La fila no se borra.
INSERT INTO platform_dunning_settings (id)
SELECT uuid_generate_v7()
WHERE EXISTS (SELECT 1 FROM platform_email_templates WHERE code = 'past_due')
  AND NOT EXISTS (SELECT 1 FROM platform_dunning_settings);

UPDATE platform_dunning_settings d
SET templates = COALESCE(d.templates, '{}'::jsonb) || jsonb_build_object(
  'reminder_1',
  jsonb_build_object(
    'subject', REPLACE(t.subject, '{enlace_pago}', '{enlace}'),
    'body', REPLACE(t.body, '{enlace_pago}', '{enlace}')
  )
)
FROM platform_email_templates t
WHERE t.code = 'past_due'
  AND NOT (COALESCE(d.templates, '{}'::jsonb) ? 'reminder_1');
