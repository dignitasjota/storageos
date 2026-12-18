-- Ninguna controladora conectada lee caras: el extra deja de venderse. Quien lo tenga lo
-- conserva hasta que se le quite desde su ficha.
UPDATE "subscription_addons" SET "is_active" = false WHERE "slug" = 'addon-facial-access';
