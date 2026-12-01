-- Franjas horarias de acceso por credencial: la franja es [inicio, fin) y no se
-- podía poner 24:00, así que quien quería «todo el día» ponía 23:59 y el último
-- minuto quedaba fuera. Ahora el fin admite 24:00. Las franjas guardadas con
-- fin 23:59 pasan a 24:00 (quien puso 23:59 quería hasta el final del día).
-- Solo se toca la hora de fin '23:59'; el resto del JSON y el orden de las
-- franjas se conservan.

UPDATE access_credentials
SET allowed_hours = jsonb_set(
  allowed_hours,
  '{windows}',
  (
    SELECT jsonb_agg(
      CASE
        WHEN w ->> 'end' = '23:59' THEN jsonb_set(w, '{end}', '"24:00"')
        ELSE w
      END
      ORDER BY ord
    )
    FROM jsonb_array_elements(allowed_hours -> 'windows') WITH ORDINALITY AS t(w, ord)
  )
)
WHERE jsonb_typeof(allowed_hours -> 'windows') = 'array'
  AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(allowed_hours -> 'windows') AS e(w)
    WHERE w ->> 'end' = '23:59'
  );
