-- Soporte del panel admin: desde cuándo se espera al negocio (el cierre por
-- inactividad ya no depende de `updated_at`) y cierre de los resueltos.
ALTER TABLE support_tickets ADD COLUMN waiting_since TIMESTAMPTZ(6);

UPDATE support_tickets t
SET waiting_since = COALESCE(
  (SELECT max(m.created_at) FROM support_ticket_messages m
    WHERE m.ticket_id = t.id AND m.author_admin_id IS NOT NULL AND m.is_internal = false),
  t.updated_at
)
WHERE t.status = 'waiting_user';

ALTER TABLE support_tickets DROP CONSTRAINT support_tickets_closed_reason_check;
ALTER TABLE support_tickets
  ADD CONSTRAINT support_tickets_closed_reason_check
  CHECK (closed_reason IS NULL OR closed_reason IN ('tenant', 'admin', 'inactivity', 'resolved'));
