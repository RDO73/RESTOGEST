-- =====================================================================
-- Rollback Migration 018 : notes internes de l'administration (Super-Admin lot 2).
--
-- Ordre imposé : revenir D'ABORD au code précédent (il fonctionne sur une base en 018, la migration
-- étant additive), puis exécuter ce script seulement si la migration elle-même pose problème.
-- ATTENTION : supprime les notes internes saisies depuis la 018 (elles ne sont nulle part ailleurs).
-- Aucune autre table n'est touchée.
-- =====================================================================

DROP TABLE IF EXISTS public.admin_client_notes;
DROP FUNCTION IF EXISTS public.trg_admin_client_notes_guard();

DELETE FROM public.schema_migrations WHERE filename = '018_admin_client_notes.sql';
