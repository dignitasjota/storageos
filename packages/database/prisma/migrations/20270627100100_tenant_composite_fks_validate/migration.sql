-- Segundo paso (MT-003), en su propia transacción: valida las claves ajenas con
-- tenant que no tengan filas incoherentes. No falla aunque las haya.
SELECT tenant_fk_validate();
