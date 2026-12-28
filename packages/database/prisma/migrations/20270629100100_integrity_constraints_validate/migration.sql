-- Segundo paso, en su propia transacción: valida las restricciones que no
-- tengan filas incoherentes. No falla aunque las haya.
SELECT integrity_validate();
