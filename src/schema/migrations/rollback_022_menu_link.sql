-- =====================================================================
-- Retour arrière de la migration 022 (lien du menu fixe).
-- Retire les 3 colonnes ajoutées et l'index. Les tables, leurs liens et les commandes ne bougent pas.
-- À savoir : un lien du menu changé APRÈS la migration (bouton « Changer le lien du menu ») n'existe
-- que dans ces colonnes ; après ce retour arrière, il ne mènera plus à rien.
-- =====================================================================

DROP INDEX IF EXISTS public.uq_qr_menu_settings_menu_token;
ALTER TABLE public.qr_menu_settings DROP COLUMN IF EXISTS legacy_menu_table_id;
ALTER TABLE public.qr_menu_settings DROP COLUMN IF EXISTS menu_token_changed_at;
ALTER TABLE public.qr_menu_settings DROP COLUMN IF EXISTS menu_token;

DELETE FROM public.schema_migrations WHERE filename = '022_menu_link.sql';
