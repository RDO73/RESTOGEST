-- =====================================================================
-- Rollback Migration 016 : organisation obligatoire, auteur et confidentialité du journal générique,
-- mot de passe provisoire.
--
-- Ordre imposé : revenir D'ABORD au code précédent (il fonctionne sur une base en 016),
-- puis exécuter ce script seulement si la migration elle-même pose problème.
-- Les lignes de journal écrites depuis la 016 sont conservées (journal immuable).
-- Les fonctions remplacées retrouvent leur corps d'origine (001, 007 et 015), à l'identique.
-- =====================================================================

-- 1. Fonctions remplacées : corps d'origine
CREATE OR REPLACE FUNCTION public.register_company_and_owner(
    p_company_name VARCHAR(255),
    p_business_type VARCHAR(30),
    p_currency VARCHAR(10),
    p_owner_email VARCHAR(255),
    p_password_hash TEXT,
    p_owner_full_name VARCHAR(255)
)
RETURNS TABLE (
    company_id UUID,
    user_id UUID,
    role_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_company_id UUID;
    v_user_id UUID;
    v_role_id UUID;
BEGIN
    IF p_owner_email IS NULL OR TRIM(p_owner_email) = '' THEN
        RAISE EXCEPTION 'L''adresse email est obligatoire';
    END IF;

    IF EXISTS (SELECT 1 FROM public.users WHERE LOWER(email) = LOWER(TRIM(p_owner_email))) THEN
        RAISE EXCEPTION 'Cet e-mail est déjà associé à un compte existant';
    END IF;

    -- Création atomique de l'entreprise
    INSERT INTO public.companies (name, business_type, currency)
    VALUES (p_company_name, p_business_type, COALESCE(p_currency, 'XOF'))
    RETURNING id INTO v_company_id;

    -- Création du compte utilisateur
    INSERT INTO public.users (email, full_name)
    VALUES (LOWER(TRIM(p_owner_email)), p_owner_full_name)
    RETURNING id INTO v_user_id;

    -- Stockage des identifiants (argon2id)
    INSERT INTO public.user_credentials (user_id, password_hash, algo)
    VALUES (v_user_id, p_password_hash, 'argon2id');

    -- Création du rôle propriétaire
    INSERT INTO public.roles (company_id, name, permissions)
    VALUES (v_company_id, 'Propriétaire', '{"all": true}'::jsonb)
    RETURNING id INTO v_role_id;

    -- Rattachement en tant que membre actif
    INSERT INTO public.company_users (company_id, user_id, role_id, is_active)
    VALUES (v_company_id, v_user_id, v_role_id, TRUE);

    RETURN QUERY SELECT v_company_id, v_user_id, v_role_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_audit_log_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_comp_id UUID;
    v_user_id UUID;
    v_record_id UUID;
    v_old JSONB := NULL;
    v_new JSONB := NULL;
BEGIN
    v_comp_id := COALESCE(NEW.company_id, OLD.company_id, public.app_current_company_id());
    v_user_id := public.app_current_user_id();

    IF TG_OP = 'DELETE' THEN
        v_old := to_jsonb(OLD);
        IF v_old ? 'id' THEN
            v_record_id := (v_old->>'id')::UUID;
        ELSIF v_old ? 'user_id' THEN
            v_record_id := (v_old->>'user_id')::UUID;
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        v_old := to_jsonb(OLD);
        v_new := to_jsonb(NEW);
        IF v_new ? 'id' THEN
            v_record_id := (v_new->>'id')::UUID;
        ELSIF v_new ? 'user_id' THEN
            v_record_id := (v_new->>'user_id')::UUID;
        END IF;
    ELSIF TG_OP = 'INSERT' THEN
        v_new := to_jsonb(NEW);
        IF v_new ? 'id' THEN
            v_record_id := (v_new->>'id')::UUID;
        ELSIF v_new ? 'user_id' THEN
            v_record_id := (v_new->>'user_id')::UUID;
        END IF;
    END IF;

    -- Ne jamais consigner les mots de passe dans les logs
    IF TG_TABLE_NAME = 'user_credentials' THEN
        IF v_old IS NOT NULL THEN v_old := v_old - 'password_hash'; END IF;
        IF v_new IS NOT NULL THEN v_new := v_new - 'password_hash'; END IF;
    END IF;

    INSERT INTO public.audit_logs (
        company_id, user_id, action, table_name, record_id, old_values, new_values, created_at
    )
    VALUES (
        v_comp_id, v_user_id, TG_OP, TG_TABLE_NAME, v_record_id, v_old, v_new, NOW()
    );

    RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE OR REPLACE FUNCTION public.app_audit_write(
    p_company_id UUID,
    p_action TEXT,
    p_table TEXT,
    p_record_id UUID,
    p_old JSONB,
    p_new JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_user UUID;
    v_source TEXT;
    v_session UUID;
    v_ip TEXT;
    v_ip_hash TEXT;
    v_secret TEXT;
    v_ua TEXT;
    v_org UUID;
BEGIN
    IF p_company_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.companies WHERE id = p_company_id) THEN
        RETURN;
    END IF;

    v_user := public.app_current_user_id();
    IF v_user IS NOT NULL THEN
        v_source := 'app';
        v_session := public.app_audit_guc_uuid('app.session_id');
    ELSIF COALESCE(current_setting('role', true), 'none') = 'restogest_app' THEN
        v_source := 'app';
    ELSE
        v_user := public.app_audit_guc_uuid('app.actor_user_id');
        v_source := CASE WHEN v_user IS NULL THEN 'system' ELSE 'admin' END;
    END IF;
    IF v_user IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_user) THEN
        v_user := NULL;
    END IF;
    IF v_session IS NULL THEN
        v_session := public.app_audit_guc_uuid('app.audit_session_id');
    END IF;

    v_ip := NULLIF(btrim(current_setting('app.audit_ip', true)), '');
    IF v_ip IS NOT NULL THEN
        SELECT hmac_secret INTO v_secret FROM public.app_security_config WHERE id = 1;
        IF v_secret IS NOT NULL THEN
            v_ip_hash := encode(sha256(convert_to(v_secret || '|audit-ip|' || v_ip || '|' || v_secret, 'UTF8')), 'hex');
        END IF;
    END IF;
    v_ua := left(NULLIF(btrim(current_setting('app.audit_ua', true)), ''), 120);
    SELECT organization_id INTO v_org FROM public.companies WHERE id = p_company_id;

    INSERT INTO public.audit_logs (
        company_id, user_id, action, table_name, record_id, old_values, new_values, created_at,
        session_id, source, ip_hash, user_agent_short, organization_id
    )
    VALUES (
        p_company_id, v_user, p_action, p_table, p_record_id, p_old, p_new, NOW(),
        v_session, v_source, v_ip_hash, v_ua, v_org
    );
END;
$$;
REVOKE ALL ON FUNCTION public.app_audit_write(UUID, TEXT, TEXT, UUID, JSONB, JSONB) FROM PUBLIC;

-- 2. Fonctions ajoutées
DROP FUNCTION IF EXISTS public.app_audit_context(UUID);
DROP FUNCTION IF EXISTS public.app_audit_registration_actor();
DROP FUNCTION IF EXISTS public.app_audit_redact(JSONB);
DROP FUNCTION IF EXISTS public.app_audit_is_sensitive_key(TEXT);

-- 3. Mot de passe provisoire
ALTER TABLE public.user_credentials
    DROP COLUMN IF EXISTS must_change_password,
    DROP COLUMN IF EXISTS password_changed_at;

-- 4. Organisation de nouveau facultative
ALTER TABLE public.companies ALTER COLUMN organization_id DROP NOT NULL;

-- 5. Enregistrement de la migration
DELETE FROM public.schema_migrations WHERE filename = '016_org_required_and_audit_author.sql';
