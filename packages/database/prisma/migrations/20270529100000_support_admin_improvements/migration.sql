-- Soporte del panel admin: posponer, unir duplicados, enlazar con una
-- incidencia, contar reaperturas y respuestas guardadas por temas.
ALTER TABLE support_tickets ADD COLUMN snoozed_until TIMESTAMPTZ(6);
ALTER TABLE support_tickets ADD COLUMN merged_into_id UUID REFERENCES support_tickets(id) ON DELETE SET NULL;
ALTER TABLE support_tickets ADD COLUMN incident_id UUID REFERENCES platform_service_incidents(id) ON DELETE SET NULL;
ALTER TABLE support_tickets ADD COLUMN reopen_count INTEGER NOT NULL DEFAULT 0;
CREATE INDEX support_tickets_incident_idx ON support_tickets (incident_id) WHERE incident_id IS NOT NULL;

ALTER TABLE support_tickets DROP CONSTRAINT support_tickets_closed_reason_check;
ALTER TABLE support_tickets
  ADD CONSTRAINT support_tickets_closed_reason_check
  CHECK (closed_reason IS NULL OR closed_reason IN ('tenant', 'admin', 'inactivity', 'resolved', 'merged'));

ALTER TABLE support_canned_responses ADD COLUMN theme TEXT;
ALTER TABLE support_canned_responses ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE support_canned_responses ADD COLUMN last_used_at TIMESTAMPTZ(6);
