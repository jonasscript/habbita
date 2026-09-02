-- Migración histórica: el enum legado users.role ya no se usa.
-- La migración 019 migra cualquier dato restante a users.role_id y elimina la columna.

SELECT 1;
