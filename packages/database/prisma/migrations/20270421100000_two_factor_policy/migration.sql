-- La regla de verificación en dos pasos deja de ser un interruptor (solo
-- propietarios y gestores) y pasa a elegir a quién se exige:
--   none     → a nadie
--   managers → a propietarios y gestores (lo que había con el interruptor)
--   all      → a todo el equipo
-- y, además, a roles a medida concretos (two_factor_required_role_ids).
--
-- require_two_factor_for_managers se conserva como espejo (verdadero cuando la
-- regla cubre a propietarios y gestores) para poder volver a una imagen
-- anterior sin perder la regla.

ALTER TABLE tenants
  ADD COLUMN two_factor_scope TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN two_factor_required_role_ids UUID[] NOT NULL DEFAULT '{}';

ALTER TABLE tenants
  ADD CONSTRAINT tenants_two_factor_scope_check
  CHECK (two_factor_scope IN ('none', 'managers', 'all'));

-- Quien tenía el interruptor activo sigue exigiéndola a propietarios y gestores.
UPDATE tenants SET two_factor_scope = 'managers' WHERE require_two_factor_for_managers = true;
