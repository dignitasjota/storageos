-- Prueba del mandato SEPA de la plataforma tras anonimizar un tenant
-- (revisión de «Cuenta SEPA», M6). El deudor puede reclamar un adeudo hasta
-- 13 meses después del cargo: al anonimizar se conserva la prueba del mandato
-- (texto firmado, huella, firma, evidencia e IBAN cifrado), sin enseñarla, hasta
-- 14 meses después del último adeudo o de la anonimización; después la borra la
-- tarea diaria `platform-sepa.evidence-purge`.
ALTER TABLE platform_sepa_mandates
  ADD COLUMN evidence_purge_after TIMESTAMPTZ(6),
  ADD COLUMN evidence_purged_at TIMESTAMPTZ(6);

CREATE INDEX platform_sepa_mandates_evidence_purge_idx
  ON platform_sepa_mandates (evidence_purge_after)
  WHERE evidence_purge_after IS NOT NULL AND evidence_purged_at IS NULL;

-- El fichero de una remesa lleva el IBAN y el nombre de cada deudor: se borra a
-- los 14 meses de la fecha de cargo (los que aún estén en claro se cifran antes).
ALTER TABLE platform_sepa_remittances
  ADD COLUMN xml_purged_at TIMESTAMPTZ(6);
