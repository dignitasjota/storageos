-- Los terminales Dahua van por el gateway del local. La conexión directa desde la nube deja
-- de existir: los que se dieran de alta así quedan desactivados, con su historial.
UPDATE "access_devices"
SET "is_active" = false, "is_online" = false
WHERE "provider" = 'dahua';
