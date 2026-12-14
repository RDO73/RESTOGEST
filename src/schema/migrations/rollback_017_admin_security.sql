-- =====================================================================
-- Rollback Migration 017 : sécurité de l'administration et sessions des restaurants.
--
-- Ordre imposé : revenir D'ABORD au code précédent (il fonctionne sur une base en 017, la migration
-- étant additive), puis exécuter ce script seulement si la migration elle-même pose problème.
-- ATTENTION : supprime les comptes administrateurs nominatifs, leurs appareils, codes de secours,
-- sessions et le journal administrateur (admin_audit_log). L'ancien code se connecte avec les
-- variables SUPER_ADMIN_* (livraison A seulement).
-- admin_security_events et admin_revoked_tokens existaient avant la 017 (créées par le code) :
-- elles sont conservées, seuls les droits posés par la 017 sont retirés.
-- Le journal des restaurants (audit_logs) n'est pas touché.
-- =====================================================================

DROP TABLE IF EXISTS public.admin_audit_log;
DROP FUNCTION IF EXISTS public.trg_admin_audit_log_redact();
DROP FUNCTION IF EXISTS public.trg_admin_audit_log_immutable();
DROP TABLE IF EXISTS public.admin_password_resets;
DROP TABLE IF EXISTS public.admin_login_attempts;
DROP TABLE IF EXISTS public.admin_sessions;
DROP TABLE IF EXISTS public.admin_recovery_codes;
DROP TABLE IF EXISTS public.admin_mfa_factors;
DROP TABLE IF EXISTS public.admin_users;
DROP FUNCTION IF EXISTS public.app_ip_hash(TEXT);

ALTER TABLE IF EXISTS public.admin_security_events DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.admin_revoked_tokens DISABLE ROW LEVEL SECURITY;

ALTER TABLE public.user_sessions
    DROP COLUMN IF EXISTS last_seen_at,
    DROP COLUMN IF EXISTS user_agent_short,
    DROP COLUMN IF EXISTS ip_hash,
    DROP COLUMN IF EXISTS device_label;

DELETE FROM public.schema_migrations WHERE filename = '017_admin_security.sql';
