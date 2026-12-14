-- =====================================================================
-- Rollback Migration 015 : organisations, affectations, rôles explicites, journal par triggers
--
-- Ordre imposé : revenir D'ABORD au code précédent (il fonctionne sur une base en 015),
-- puis exécuter ce script seulement si la migration elle-même pose problème.
-- Les lignes de journal écrites par les triggers de la 015 sont conservées (journal immuable) ;
-- seules leurs colonnes ajoutées (session_id, source, ip_hash, user_agent_short,
-- organization_id) disparaissent.
-- =====================================================================

-- 1. Triggers ajoutés
DROP TRIGGER IF EXISTS trg_audit_cash_sessions_semantic ON public.cash_sessions;
DROP TRIGGER IF EXISTS trg_audit_option_values_price ON public.product_option_values;
DROP TRIGGER IF EXISTS trg_audit_products_price ON public.products;
DROP TRIGGER IF EXISTS trg_audit_refunds_semantic ON public.refunds;
DROP TRIGGER IF EXISTS trg_audit_sales_semantic ON public.sales;
DROP TRIGGER IF EXISTS trg_audit_roles_semantic ON public.roles;
DROP TRIGGER IF EXISTS trg_audit_company_user_roles_semantic ON public.company_user_roles;
DROP TRIGGER IF EXISTS trg_audit_users_semantic ON public.users;
DROP TRIGGER IF EXISTS trg_audit_company_users_semantic ON public.company_users;
DROP TRIGGER IF EXISTS trg_company_users_sync ON public.company_users;
DROP TRIGGER IF EXISTS trg_company_users_before_update ON public.company_users;
DROP TRIGGER IF EXISTS trg_roles_derive_code ON public.roles;
DROP TRIGGER IF EXISTS trg_company_subscriptions_link_multisite ON public.company_subscriptions;
DROP TRIGGER IF EXISTS trg_companies_ensure_organization ON public.companies;

-- 2. Fonctions ajoutées
DROP FUNCTION IF EXISTS public.trg_audit_cash_sessions_semantic();
DROP FUNCTION IF EXISTS public.trg_audit_prices_semantic();
DROP FUNCTION IF EXISTS public.trg_audit_refunds_semantic();
DROP FUNCTION IF EXISTS public.trg_audit_sales_semantic();
DROP FUNCTION IF EXISTS public.trg_audit_roles_semantic();
DROP FUNCTION IF EXISTS public.trg_audit_company_user_roles_semantic();
DROP FUNCTION IF EXISTS public.trg_audit_users_semantic();
DROP FUNCTION IF EXISTS public.trg_audit_company_users_semantic();
DROP FUNCTION IF EXISTS public.app_audit_write(UUID, TEXT, TEXT, UUID, JSONB, JSONB);
DROP FUNCTION IF EXISTS public.app_audit_guc_uuid(TEXT);
DROP FUNCTION IF EXISTS public.trg_company_users_sync();
DROP FUNCTION IF EXISTS public.trg_company_users_before_update();
DROP FUNCTION IF EXISTS public.trg_roles_derive_code();
DROP FUNCTION IF EXISTS public.trg_company_subscriptions_link_multisite();
DROP FUNCTION IF EXISTS public.trg_companies_ensure_organization();

-- 3. FORCE RLS : retiré uniquement des tables que la 015 a elle-même passées en FORCE
--    (sur Neon : les 13 tables qui ne l'étaient pas ; les tables déjà forcées le restent)
DO $$
DECLARE
    t TEXT;
BEGIN
    IF to_regclass('public.migration_015_forced_rls') IS NOT NULL THEN
        FOR t IN SELECT table_name FROM public.migration_015_forced_rls LOOP
            IF to_regclass('public.' || t) IS NOT NULL THEN
                EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', t);
            END IF;
        END LOOP;
    END IF;
END $$;
DROP TABLE IF EXISTS public.migration_015_forced_rls;

-- 4. Tables ajoutées (politiques supprimées avec elles)
DROP TABLE IF EXISTS public.company_user_roles;
DROP TABLE IF EXISTS public.organization_members;
DROP FUNCTION IF EXISTS public.app_union_role_permissions(UUID, UUID);
DROP INDEX IF EXISTS public.idx_companies_organization;
ALTER TABLE public.companies DROP COLUMN IF EXISTS organization_id;
DROP TABLE IF EXISTS public.organizations;
DROP FUNCTION IF EXISTS public.app_current_organization_id();

-- 5. Colonnes et index ajoutés
DROP INDEX IF EXISTS public.idx_audit_logs_company_created;
DROP INDEX IF EXISTS public.idx_audit_logs_company_action_created;
DROP INDEX IF EXISTS public.idx_audit_logs_user_created;
ALTER TABLE public.audit_logs
    DROP COLUMN IF EXISTS session_id,
    DROP COLUMN IF EXISTS source,
    DROP COLUMN IF EXISTS ip_hash,
    DROP COLUMN IF EXISTS user_agent_short,
    DROP COLUMN IF EXISTS organization_id;

DROP INDEX IF EXISTS public.idx_company_users_user_selected;
ALTER TABLE public.company_users
    DROP CONSTRAINT IF EXISTS chk_company_users_permission_overrides,
    DROP CONSTRAINT IF EXISTS chk_company_users_limits;
ALTER TABLE public.company_users
    DROP COLUMN IF EXISTS permission_overrides,
    DROP COLUMN IF EXISTS limits,
    DROP COLUMN IF EXISTS suspended_at,
    DROP COLUMN IF EXISTS suspended_by,
    DROP COLUMN IF EXISTS suspension_reason,
    DROP COLUMN IF EXISTS last_selected_at;
DROP FUNCTION IF EXISTS public.app_valid_permission_overrides(JSONB);
DROP FUNCTION IF EXISTS public.app_valid_access_limits(JSONB);

ALTER TABLE public.roles
    DROP COLUMN IF EXISTS role_code,
    DROP COLUMN IF EXISTS space,
    DROP COLUMN IF EXISTS is_template;
DROP FUNCTION IF EXISTS public.app_resolve_role_code(TEXT, JSONB);
DROP FUNCTION IF EXISTS public.app_infer_role_code(TEXT, JSONB);
DROP FUNCTION IF EXISTS public.app_infer_role_space(JSONB);
DROP FUNCTION IF EXISTS public.app_normalize_permissions(JSONB);

-- 6. Enregistrement de la migration
DELETE FROM public.schema_migrations WHERE filename = '015_organizations_assignments_audit.sql';
