-- =====================================================================
-- Migration 015 : organisations, affectations (postes multiples), rôles explicites,
-- journal alimenté par triggers (L4), FORCE RLS (L5)
-- Chantier « espaces & rôles », étape 2 — docs/chantier-espaces/ETAPE-2-PLAN.md
--
-- Migration ADDITIVE : aucune table, colonne ou fonction existante n'est supprimée, renommée
-- ou rendue obligatoire. Le code précédent fonctionne sans changement sur une base en 015 ;
-- des triggers de compatibilité complètent les données qu'il écrit.
-- Retour arrière : rollback_015_organizations_assignments_audit.sql
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. ORGANISATIONS
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.organizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(255) NOT NULL CHECK (length(btrim(name)) > 0),
    primary_owner_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_organizations_primary_owner
    ON public.organizations(primary_owner_user_id);

ALTER TABLE public.companies
    ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES public.organizations(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_companies_organization ON public.companies(organization_id);

CREATE TABLE IF NOT EXISTS public.organization_members (
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    org_role VARCHAR(20) NOT NULL CHECK (org_role IN ('owner', 'co_owner', 'viewer')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_organization_members_user ON public.organization_members(user_id);

-- ---------------------------------------------------------------------
-- 2. RÔLES EXPLICITES (L3) — descriptifs : les permissions restent seules décisionnaires
-- ---------------------------------------------------------------------
ALTER TABLE public.roles
    ADD COLUMN IF NOT EXISTS role_code VARCHAR(30)
        CHECK (role_code IS NULL OR role_code IN (
            'owner', 'manager', 'cashier', 'waiter', 'kitchen',
            'stock_manager', 'accountant', 'floor_manager', 'custom'
        )),
    ADD COLUMN IF NOT EXISTS space VARCHAR(20)
        CHECK (space IS NULL OR space IN ('owner', 'manager', 'staff')),
    ADD COLUMN IF NOT EXISTS is_template BOOLEAN NOT NULL DEFAULT FALSE;

-- Permissions normalisées : {"all":true} ou l'objet des seules clés à true (miroir de sanitizePermissions).
CREATE OR REPLACE FUNCTION public.app_normalize_permissions(p JSONB)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN p IS NULL OR jsonb_typeof(p) <> 'object' THEN '{}'::jsonb
        WHEN p->'all' = 'true'::jsonb THEN '{"all":true}'::jsonb
        ELSE COALESCE(
            (SELECT jsonb_object_agg(e.key, TRUE) FROM jsonb_each(p) e
              WHERE e.key <> 'all' AND e.value = 'true'::jsonb),
            '{}'::jsonb)
    END
$$;

-- Espace : propriétaire (all), gérant (une permission privilégiée), employé sinon.
CREATE OR REPLACE FUNCTION public.app_infer_role_space(p JSONB)
RETURNS VARCHAR
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN p IS NULL OR jsonb_typeof(p) <> 'object' THEN 'staff'
        WHEN p->'all' = 'true'::jsonb THEN 'owner'
        WHEN p->'staff:manage' = 'true'::jsonb
          OR p->'settings:manage' = 'true'::jsonb
          OR p->'subscription:manage' = 'true'::jsonb THEN 'manager'
        ELSE 'staff'
    END
$$;

-- Équivalent SQL exact de inferRoleCode() (src/auth/permissions.ts).
CREATE OR REPLACE FUNCTION public.app_infer_role_code(p_name TEXT, p JSONB)
RETURNS VARCHAR
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN p IS NOT NULL AND jsonb_typeof(p) = 'object' AND p->'all' = 'true'::jsonb THEN 'owner'
        WHEN position('personnalis' IN lower(btrim(COALESCE(p_name, '')))) > 0 THEN 'custom'
        WHEN position('propri' IN lower(btrim(COALESCE(p_name, '')))) > 0
          OR position('directeur' IN lower(btrim(COALESCE(p_name, '')))) > 0
          OR position('pdg' IN lower(btrim(COALESCE(p_name, '')))) > 0
          OR lower(btrim(COALESCE(p_name, ''))) = 'owner' THEN 'owner'
        WHEN position('caiss' IN lower(btrim(COALESCE(p_name, '')))) > 0 THEN 'cashier'
        WHEN position('serveur' IN lower(btrim(COALESCE(p_name, '')))) > 0
          OR position('waiter' IN lower(btrim(COALESCE(p_name, '')))) > 0 THEN 'waiter'
        WHEN position('cuisin' IN lower(btrim(COALESCE(p_name, '')))) > 0
          OR position('chef' IN lower(btrim(COALESCE(p_name, '')))) > 0
          OR position('kitchen' IN lower(btrim(COALESCE(p_name, '')))) > 0 THEN 'kitchen'
        WHEN position('stock' IN lower(btrim(COALESCE(p_name, '')))) > 0
          OR position('magasin' IN lower(btrim(COALESCE(p_name, '')))) > 0 THEN 'stock_manager'
        WHEN position('comptab' IN lower(btrim(COALESCE(p_name, '')))) > 0
          OR position('financ' IN lower(btrim(COALESCE(p_name, '')))) > 0 THEN 'accountant'
        WHEN position('salle' IN lower(btrim(COALESCE(p_name, '')))) > 0
          OR position('floor' IN lower(btrim(COALESCE(p_name, '')))) > 0
          OR position('responsable' IN lower(btrim(COALESCE(p_name, '')))) > 0 THEN 'floor_manager'
        ELSE 'custom'
    END
$$;

-- Code de poste enregistré : un poste de niveau gérant qui n'est pas « propriétaire » devient « manager ».
CREATE OR REPLACE FUNCTION public.app_resolve_role_code(p_name TEXT, p JSONB)
RETURNS VARCHAR
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN public.app_infer_role_space(p) = 'manager'
         AND public.app_infer_role_code(p_name, p) <> 'owner' THEN 'manager'
        ELSE public.app_infer_role_code(p_name, p)
    END
$$;

-- ---------------------------------------------------------------------
-- 3. AFFECTATIONS : personne × établissement × postes
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.app_valid_permission_overrides(p JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_key TEXT;
    v_item JSONB;
BEGIN
    IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN RETURN FALSE; END IF;
    IF (p - 'grant' - 'deny') <> '{}'::jsonb THEN RETURN FALSE; END IF;
    FOREACH v_key IN ARRAY ARRAY['grant', 'deny'] LOOP
        IF p ? v_key THEN
            IF jsonb_typeof(p->v_key) <> 'array' THEN RETURN FALSE; END IF;
            FOR v_item IN SELECT value FROM jsonb_array_elements(p->v_key) LOOP
                IF jsonb_typeof(v_item) <> 'string' OR (v_item #>> '{}') = 'all' THEN
                    RETURN FALSE;
                END IF;
            END LOOP;
        END IF;
    END LOOP;
    RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_valid_access_limits(p JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN RETURN FALSE; END IF;
    IF (p - 'max_discount_pct') <> '{}'::jsonb THEN RETURN FALSE; END IF;
    IF p ? 'max_discount_pct' THEN
        IF jsonb_typeof(p->'max_discount_pct') <> 'number' THEN RETURN FALSE; END IF;
        IF (p->>'max_discount_pct')::NUMERIC < 0 OR (p->>'max_discount_pct')::NUMERIC > 100 THEN
            RETURN FALSE;
        END IF;
    END IF;
    RETURN TRUE;
END;
$$;

ALTER TABLE public.company_users
    ADD COLUMN IF NOT EXISTS permission_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS limits JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS suspended_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS suspension_reason VARCHAR(500),
    ADD COLUMN IF NOT EXISTS last_selected_at TIMESTAMPTZ;

ALTER TABLE public.company_users
    ADD CONSTRAINT chk_company_users_permission_overrides
        CHECK (public.app_valid_permission_overrides(permission_overrides)),
    ADD CONSTRAINT chk_company_users_limits
        CHECK (public.app_valid_access_limits(limits));

CREATE INDEX IF NOT EXISTS idx_company_users_user_selected
    ON public.company_users(user_id, last_selected_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS public.company_user_roles (
    company_id UUID NOT NULL,
    user_id UUID NOT NULL,
    role_id UUID NOT NULL,
    is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    PRIMARY KEY (company_id, user_id, role_id),
    FOREIGN KEY (company_id, user_id)
        REFERENCES public.company_users(company_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (company_id, role_id)
        REFERENCES public.roles(company_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_company_user_roles_primary
    ON public.company_user_roles(company_id, user_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS idx_company_user_roles_role
    ON public.company_user_roles(company_id, role_id);

-- Union normalisée des permissions des postes d'une affectation (poste principal si aucune ligne).
CREATE OR REPLACE FUNCTION public.app_union_role_permissions(p_company_id UUID, p_user_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    WITH postes AS (
        SELECT public.app_normalize_permissions(r.permissions) AS p
        FROM public.company_user_roles cur
        JOIN public.roles r ON r.company_id = cur.company_id AND r.id = cur.role_id
        WHERE cur.company_id = p_company_id AND cur.user_id = p_user_id
    ),
    repli AS (
        SELECT public.app_normalize_permissions(r.permissions) AS p
        FROM public.company_users cu
        JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
        WHERE cu.company_id = p_company_id AND cu.user_id = p_user_id
          AND NOT EXISTS (SELECT 1 FROM postes)
    ),
    tous AS (SELECT p FROM postes UNION ALL SELECT p FROM repli)
    SELECT CASE
        WHEN NOT EXISTS (SELECT 1 FROM tous) THEN NULL
        WHEN EXISTS (SELECT 1 FROM tous WHERE p->'all' = 'true'::jsonb) THEN '{"all":true}'::jsonb
        ELSE COALESCE(
            (SELECT jsonb_object_agg(k, TRUE)
               FROM (SELECT DISTINCT e.key AS k FROM tous t, jsonb_each(t.p) e) keys),
            '{}'::jsonb)
    END
$$;
REVOKE ALL ON FUNCTION public.app_union_role_permissions(UUID, UUID) FROM PUBLIC;

-- ---------------------------------------------------------------------
-- 4. JOURNAL : enrichissement (L4)
-- ---------------------------------------------------------------------
ALTER TABLE public.audit_logs
    ADD COLUMN IF NOT EXISTS session_id UUID,
    ADD COLUMN IF NOT EXISTS source VARCHAR(20)
        CHECK (source IS NULL OR source IN ('app', 'admin', 'trigger', 'system')),
    ADD COLUMN IF NOT EXISTS ip_hash VARCHAR(64),
    ADD COLUMN IF NOT EXISTS user_agent_short VARCHAR(120),
    ADD COLUMN IF NOT EXISTS organization_id UUID;

CREATE INDEX IF NOT EXISTS idx_audit_logs_company_created
    ON public.audit_logs(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_company_action_created
    ON public.audit_logs(company_id, action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_created
    ON public.audit_logs(user_id, created_at DESC);

-- ---------------------------------------------------------------------
-- 5. REPRISE DES DONNÉES EXISTANTES (avant toute création de trigger : aucun journal parasite)
-- ---------------------------------------------------------------------

-- 5.1 Rôles : code de poste et espace (sans ligne de journal générique)
ALTER TABLE public.roles DISABLE TRIGGER audit_roles;
UPDATE public.roles
SET space = public.app_infer_role_space(permissions),
    role_code = public.app_resolve_role_code(name, permissions)
WHERE space IS NULL OR role_code IS NULL;
ALTER TABLE public.roles ENABLE TRIGGER audit_roles;

-- 5.2 Organisations : une par établissement, sauf les sites rattachés (MULTI-SITE:<racine>)
DO $$
DECLARE
    r RECORD;
    v_org UUID;
BEGIN
    FOR r IN
        SELECT c.id, c.name, c.created_at
        FROM public.companies c
        WHERE c.organization_id IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.company_subscriptions cs
              JOIN public.companies root
                ON root.id::TEXT = btrim(substring(cs.last_payment_ref FROM 12))
              WHERE cs.company_id = c.id
                AND cs.last_payment_ref LIKE 'MULTI-SITE:%'
                AND root.id <> c.id
          )
        ORDER BY c.created_at, c.id
    LOOP
        INSERT INTO public.organizations (name, created_at, updated_at)
        VALUES (COALESCE(NULLIF(btrim(r.name), ''), 'Organisation'), r.created_at, NOW())
        RETURNING id INTO v_org;
        UPDATE public.companies SET organization_id = v_org WHERE id = r.id;
    END LOOP;

    -- Sites rattachés : organisation de leur établissement racine
    UPDATE public.companies c
    SET organization_id = root.organization_id
    FROM public.company_subscriptions cs
    JOIN public.companies root
      ON root.id::TEXT = btrim(substring(cs.last_payment_ref FROM 12))
    WHERE cs.company_id = c.id
      AND cs.last_payment_ref LIKE 'MULTI-SITE:%'
      AND root.id <> c.id
      AND c.organization_id IS NULL
      AND root.organization_id IS NOT NULL;

    -- Filet : tout établissement encore sans organisation en reçoit une
    FOR r IN
        SELECT c.id, c.name, c.created_at FROM public.companies c
        WHERE c.organization_id IS NULL ORDER BY c.created_at, c.id
    LOOP
        INSERT INTO public.organizations (name, created_at, updated_at)
        VALUES (COALESCE(NULLIF(btrim(r.name), ''), 'Organisation'), r.created_at, NOW())
        RETURNING id INTO v_org;
        UPDATE public.companies SET organization_id = v_org WHERE id = r.id;
    END LOOP;
END $$;

-- 5.3 Propriétaires d'organisation : affectations actives dont le poste a « all »
INSERT INTO public.organization_members (organization_id, user_id, org_role, is_active, created_at)
SELECT DISTINCT ON (c.organization_id, cu.user_id)
       c.organization_id, cu.user_id, 'owner', TRUE, cu.joined_at
FROM public.company_users cu
JOIN public.companies c ON c.id = cu.company_id
JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
WHERE cu.is_active = TRUE
  AND r.permissions->'all' = 'true'::jsonb
ORDER BY c.organization_id, cu.user_id, cu.joined_at
ON CONFLICT (organization_id, user_id) DO NOTHING;

UPDATE public.organizations o
SET primary_owner_user_id = sub.user_id
FROM (
    SELECT DISTINCT ON (c.organization_id) c.organization_id, cu.user_id
    FROM public.company_users cu
    JOIN public.companies c ON c.id = cu.company_id
    JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
    WHERE cu.is_active = TRUE AND r.permissions->'all' = 'true'::jsonb
    ORDER BY c.organization_id, cu.joined_at, cu.user_id
) sub
WHERE o.id = sub.organization_id AND o.primary_owner_user_id IS NULL;

-- 5.4 Postes : chaque affectation reçoit son poste actuel comme poste principal
INSERT INTO public.company_user_roles (company_id, user_id, role_id, is_primary, created_at)
SELECT cu.company_id, cu.user_id, cu.role_id, TRUE, cu.joined_at
FROM public.company_users cu
ON CONFLICT (company_id, user_id, role_id) DO NOTHING;

-- ---------------------------------------------------------------------
-- 6. TRIGGERS DE COMPATIBILITÉ (ancien et nouveau code pendant le déploiement)
-- ---------------------------------------------------------------------

-- 6.1 Tout nouvel établissement sans organisation en reçoit une
CREATE OR REPLACE FUNCTION public.trg_companies_ensure_organization()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF NEW.organization_id IS NULL THEN
        INSERT INTO public.organizations (name)
        VALUES (COALESCE(NULLIF(btrim(NEW.name), ''), 'Organisation'))
        RETURNING id INTO NEW.organization_id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_companies_ensure_organization
BEFORE INSERT ON public.companies
FOR EACH ROW EXECUTE FUNCTION public.trg_companies_ensure_organization();

-- 6.2 Site créé par l'ancien code (/establishments) : rattachement à l'organisation de la racine
CREATE OR REPLACE FUNCTION public.trg_company_subscriptions_link_multisite()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_root_txt TEXT;
    v_root_org UUID;
    v_cur_org UUID;
BEGIN
    IF NEW.last_payment_ref IS NULL OR NEW.last_payment_ref NOT LIKE 'MULTI-SITE:%' THEN
        RETURN NEW;
    END IF;
    v_root_txt := btrim(substring(NEW.last_payment_ref FROM 12));
    SELECT organization_id INTO v_root_org FROM public.companies
     WHERE id::TEXT = v_root_txt AND id <> NEW.company_id;
    SELECT organization_id INTO v_cur_org FROM public.companies WHERE id = NEW.company_id;
    IF v_root_org IS NULL OR v_cur_org IS NULL OR v_root_org = v_cur_org THEN
        RETURN NEW;
    END IF;
    -- Uniquement si l'organisation actuelle ne contient que ce site (organisation créée automatiquement)
    IF (SELECT COUNT(*) FROM public.companies WHERE organization_id = v_cur_org) <> 1 THEN
        RETURN NEW;
    END IF;
    UPDATE public.companies SET organization_id = v_root_org WHERE id = NEW.company_id;
    INSERT INTO public.organization_members (organization_id, user_id, org_role, is_active, created_at)
    SELECT v_root_org, om.user_id, om.org_role, om.is_active, om.created_at
    FROM public.organization_members om WHERE om.organization_id = v_cur_org
    ON CONFLICT (organization_id, user_id) DO NOTHING;
    DELETE FROM public.organization_members WHERE organization_id = v_cur_org;
    DELETE FROM public.organizations WHERE id = v_cur_org;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_company_subscriptions_link_multisite
AFTER INSERT OR UPDATE OF last_payment_ref ON public.company_subscriptions
FOR EACH ROW EXECUTE FUNCTION public.trg_company_subscriptions_link_multisite();

-- 6.3 Rôles : code de poste et espace calculés (l'espace suit toujours les permissions)
CREATE OR REPLACE FUNCTION public.trg_roles_derive_code()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    NEW.space := public.app_infer_role_space(NEW.permissions);
    IF TG_OP = 'INSERT' THEN
        NEW.role_code := COALESCE(NEW.role_code, public.app_resolve_role_code(NEW.name, NEW.permissions));
    ELSIF NEW.role_code IS NOT DISTINCT FROM OLD.role_code THEN
        NEW.role_code := public.app_resolve_role_code(NEW.name, NEW.permissions);
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_roles_derive_code
BEFORE INSERT OR UPDATE OF name, permissions, role_code ON public.roles
FOR EACH ROW EXECUTE FUNCTION public.trg_roles_derive_code();

-- 6.4 Affectations : réactivation par l'ancien code => la suspension est levée
CREATE OR REPLACE FUNCTION public.trg_company_users_before_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF NEW.is_active = TRUE AND OLD.is_active = FALSE
       AND NEW.suspended_at IS NOT DISTINCT FROM OLD.suspended_at THEN
        NEW.suspended_at := NULL;
        NEW.suspended_by := NULL;
        NEW.suspension_reason := NULL;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_company_users_before_update
BEFORE UPDATE ON public.company_users
FOR EACH ROW EXECUTE FUNCTION public.trg_company_users_before_update();

-- 6.5 Affectations : poste principal recopié, propriétaire d'organisation, sessions révoquées à la suspension
CREATE OR REPLACE FUNCTION public.trg_company_users_sync()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_org UUID;
    v_is_owner BOOLEAN;
    v_was_suspended BOOLEAN;
    v_now_suspended BOOLEAN;
BEGIN
    IF TG_OP = 'INSERT' OR NEW.role_id IS DISTINCT FROM OLD.role_id THEN
        IF TG_OP = 'UPDATE' THEN
            DELETE FROM public.company_user_roles
             WHERE company_id = NEW.company_id AND user_id = NEW.user_id AND role_id = OLD.role_id;
        END IF;
        UPDATE public.company_user_roles SET is_primary = FALSE
         WHERE company_id = NEW.company_id AND user_id = NEW.user_id AND is_primary AND role_id <> NEW.role_id;
        INSERT INTO public.company_user_roles (company_id, user_id, role_id, is_primary)
        VALUES (NEW.company_id, NEW.user_id, NEW.role_id, TRUE)
        ON CONFLICT (company_id, user_id, role_id) DO UPDATE SET is_primary = TRUE;
    END IF;

    SELECT organization_id INTO v_org FROM public.companies WHERE id = NEW.company_id;
    SELECT (r.permissions->'all' = 'true'::jsonb) INTO v_is_owner
      FROM public.roles r WHERE r.company_id = NEW.company_id AND r.id = NEW.role_id;
    IF v_org IS NOT NULL THEN
        IF COALESCE(v_is_owner, FALSE) AND NEW.is_active AND NEW.suspended_at IS NULL THEN
            INSERT INTO public.organization_members (organization_id, user_id, org_role, is_active)
            VALUES (v_org, NEW.user_id, 'owner', TRUE)
            ON CONFLICT (organization_id, user_id) DO UPDATE SET is_active = TRUE;
            UPDATE public.organizations SET primary_owner_user_id = NEW.user_id
             WHERE id = v_org AND primary_owner_user_id IS NULL;
        ELSIF TG_OP = 'UPDATE' THEN
            -- Plus propriétaire actif d'aucun site de l'organisation => appartenance owner désactivée
            UPDATE public.organization_members om SET is_active = FALSE
             WHERE om.organization_id = v_org AND om.user_id = NEW.user_id AND om.org_role = 'owner'
               AND NOT EXISTS (
                   SELECT 1 FROM public.company_users cu
                   JOIN public.companies c ON c.id = cu.company_id
                   JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
                   WHERE c.organization_id = v_org AND cu.user_id = NEW.user_id
                     AND cu.is_active AND cu.suspended_at IS NULL
                     AND r.permissions->'all' = 'true'::jsonb
               );
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        v_was_suspended := (NOT OLD.is_active) OR OLD.suspended_at IS NOT NULL;
        v_now_suspended := (NOT NEW.is_active) OR NEW.suspended_at IS NOT NULL;
        IF v_now_suspended AND NOT v_was_suspended THEN
            UPDATE public.user_sessions SET revoked_at = NOW()
             WHERE company_id = NEW.company_id AND user_id = NEW.user_id AND revoked_at IS NULL;
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_company_users_sync
AFTER INSERT OR UPDATE ON public.company_users
FOR EACH ROW EXECUTE FUNCTION public.trg_company_users_sync();

-- ---------------------------------------------------------------------
-- 7. JOURNAL ALIMENTÉ PAR TRIGGERS (L4)
-- ---------------------------------------------------------------------

-- Organisation courante (dérivée du contexte signé)
CREATE OR REPLACE FUNCTION public.app_current_organization_id()
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT c.organization_id FROM public.companies c WHERE c.id = public.app_current_company_id()
$$;
REVOKE ALL ON FUNCTION public.app_current_organization_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_current_organization_id() TO restogest_app, restogest_owner;

CREATE OR REPLACE FUNCTION public.app_audit_guc_uuid(p_name TEXT)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v TEXT := NULLIF(current_setting(p_name, true), '');
BEGIN
    IF v IS NULL OR v !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN NULL;
    END IF;
    RETURN v::UUID;
END;
$$;

/*
 * Écriture d'une action nommée. Auteur, par ordre de priorité :
 *  1. app_current_user_id() : contexte de session signé (requêtes applicatives) ;
 *  2. app.actor_user_id : posé par le serveur pour ses écritures via adminPool, IGNORÉ
 *     lorsque la transaction s'exécute sous restogest_app (pas d'usurpation possible) ;
 *  3. aucun : source 'system'.
 * L'IP n'est jamais stockée en clair : empreinte SHA-256 avec le secret interne
 * app_security_config.hmac_secret (inaccessible aux rôles applicatifs).
 */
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

-- 7.1 Comptes et affectations
CREATE OR REPLACE FUNCTION public.trg_audit_company_users_semantic()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_was BOOLEAN;
    v_now BOOLEAN;
BEGIN
    IF TG_OP = 'INSERT' THEN
        PERFORM public.app_audit_write(NEW.company_id, 'account.created', 'company_users', NEW.user_id, NULL,
            jsonb_build_object('role_id', NEW.role_id, 'is_active', NEW.is_active));
        RETURN NULL;
    ELSIF TG_OP = 'DELETE' THEN
        PERFORM public.app_audit_write(OLD.company_id, 'account.removed', 'company_users', OLD.user_id,
            jsonb_build_object('role_id', OLD.role_id, 'is_active', OLD.is_active), NULL);
        RETURN NULL;
    END IF;

    v_was := OLD.is_active AND OLD.suspended_at IS NULL;
    v_now := NEW.is_active AND NEW.suspended_at IS NULL;
    IF v_was AND NOT v_now THEN
        PERFORM public.app_audit_write(NEW.company_id, 'account.suspended', 'company_users', NEW.user_id, NULL,
            jsonb_build_object('reason', NEW.suspension_reason, 'scope', 'establishment'));
    ELSIF v_now AND NOT v_was THEN
        PERFORM public.app_audit_write(NEW.company_id, 'account.reactivated', 'company_users', NEW.user_id, NULL,
            jsonb_build_object('scope', 'establishment'));
    END IF;
    IF NEW.permission_overrides IS DISTINCT FROM OLD.permission_overrides THEN
        PERFORM public.app_audit_write(NEW.company_id, 'access.overrides_changed', 'company_users', NEW.user_id,
            jsonb_build_object('permission_overrides', OLD.permission_overrides),
            jsonb_build_object('permission_overrides', NEW.permission_overrides));
    END IF;
    IF NEW.limits IS DISTINCT FROM OLD.limits THEN
        PERFORM public.app_audit_write(NEW.company_id, 'access.limits_changed', 'company_users', NEW.user_id,
            jsonb_build_object('limits', OLD.limits), jsonb_build_object('limits', NEW.limits));
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_audit_company_users_semantic
AFTER INSERT OR UPDATE OR DELETE ON public.company_users
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_company_users_semantic();

-- Désactivation globale d'un compte : une ligne par établissement où il était encore actif
CREATE OR REPLACE FUNCTION public.trg_audit_users_semantic()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    r RECORD;
BEGIN
    IF NEW.is_active IS NOT DISTINCT FROM OLD.is_active THEN
        RETURN NULL;
    END IF;
    -- Les affectations modifiées dans la même transaction sont déjà journalisées par
    -- trg_audit_company_users_semantic : pas de doublon (comparaison de xmin à la transaction courante).
    FOR r IN
        SELECT cu.company_id FROM public.company_users cu
        WHERE cu.user_id = NEW.id AND cu.is_active AND cu.suspended_at IS NULL
          AND cu.xmin::TEXT <> (pg_current_xact_id()::TEXT::BIGINT % 4294967296)::TEXT
    LOOP
        PERFORM public.app_audit_write(r.company_id,
            CASE WHEN NEW.is_active THEN 'account.reactivated' ELSE 'account.suspended' END,
            'users', NEW.id, NULL, jsonb_build_object('scope', 'account'));
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_audit_users_semantic
AFTER UPDATE OF is_active ON public.users
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_users_semantic();

-- 7.2 Postes attribués / retirés
CREATE OR REPLACE FUNCTION public.trg_audit_company_user_roles_semantic()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_row public.company_user_roles%ROWTYPE;
    v_name TEXT;
    v_code TEXT;
BEGIN
    IF TG_OP = 'DELETE' THEN v_row := OLD; ELSE v_row := NEW; END IF;
    SELECT name, role_code INTO v_name, v_code FROM public.roles
     WHERE company_id = v_row.company_id AND id = v_row.role_id;
    PERFORM public.app_audit_write(v_row.company_id,
        CASE WHEN TG_OP = 'DELETE' THEN 'role.removed' ELSE 'role.assigned' END,
        'company_user_roles', v_row.user_id, NULL,
        jsonb_build_object('role_id', v_row.role_id, 'role_name', v_name, 'role_code', v_code,
                           'is_primary', v_row.is_primary));
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_audit_company_user_roles_semantic
AFTER INSERT OR DELETE ON public.company_user_roles
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_company_user_roles_semantic();

-- 7.3 Permissions d'un poste modifiées
CREATE OR REPLACE FUNCTION public.trg_audit_roles_semantic()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF public.app_normalize_permissions(NEW.permissions)
       IS DISTINCT FROM public.app_normalize_permissions(OLD.permissions) THEN
        PERFORM public.app_audit_write(NEW.company_id, 'role.permissions_changed', 'roles', NEW.id,
            jsonb_build_object('name', OLD.name, 'permissions', public.app_normalize_permissions(OLD.permissions)),
            jsonb_build_object('name', NEW.name, 'permissions', public.app_normalize_permissions(NEW.permissions)));
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_audit_roles_semantic
AFTER UPDATE OF permissions ON public.roles
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_roles_semantic();

-- 7.4 Ventes : annulation, remise au-delà du plafond
CREATE OR REPLACE FUNCTION public.trg_audit_sales_semantic()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_actor UUID;
    v_cap NUMERIC := 10;
    v_limits JSONB;
    v_ratio NUMERIC;
BEGIN
    IF NEW.status = 'cancelled' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'cancelled') THEN
        PERFORM public.app_audit_write(NEW.company_id, 'sale.cancelled', 'sales', NEW.id,
            CASE WHEN TG_OP = 'UPDATE' THEN jsonb_build_object('status', OLD.status) ELSE NULL END,
            jsonb_build_object('invoice_number', NEW.invoice_number, 'total_amount', NEW.total_amount,
                               'notes', NEW.notes));
    END IF;

    IF NEW.status = 'completed' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'completed')
       AND COALESCE(NEW.discount_amount, 0) > 0 THEN
        v_actor := COALESCE(public.app_current_user_id(), NEW.user_id);
        IF v_actor IS NOT NULL THEN
            SELECT limits INTO v_limits FROM public.company_users
             WHERE company_id = NEW.company_id AND user_id = v_actor;
            IF v_limits ? 'max_discount_pct' AND jsonb_typeof(v_limits->'max_discount_pct') = 'number' THEN
                v_cap := (v_limits->>'max_discount_pct')::NUMERIC;
            END IF;
        END IF;
        v_ratio := CASE WHEN COALESCE(NEW.subtotal, 0) > 0
                        THEN round(NEW.discount_amount / NEW.subtotal * 100, 2) ELSE 100 END;
        IF v_ratio > v_cap THEN
            PERFORM public.app_audit_write(NEW.company_id, 'sale.discount_over_cap', 'sales', NEW.id, NULL,
                jsonb_build_object('invoice_number', NEW.invoice_number, 'subtotal', NEW.subtotal,
                                   'discount_amount', NEW.discount_amount, 'discount_pct', v_ratio,
                                   'cap_pct', v_cap, 'seller_user_id', NEW.user_id));
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_audit_sales_semantic
AFTER INSERT OR UPDATE OF status ON public.sales
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_sales_semantic();

-- 7.5 Remboursements
CREATE OR REPLACE FUNCTION public.trg_audit_refunds_semantic()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    PERFORM public.app_audit_write(NEW.company_id, 'sale.refunded', 'refunds', NEW.id, NULL,
        jsonb_build_object('sale_id', NEW.sale_id, 'payment_id', NEW.payment_id, 'amount', NEW.amount,
                           'refund_method', NEW.refund_method,
                           'reason', to_jsonb(NEW)->>'refund_reason'));
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_audit_refunds_semantic
AFTER INSERT ON public.refunds
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_refunds_semantic();

-- 7.6 Prix de vente (produits et suppléments d'options)
CREATE OR REPLACE FUNCTION public.trg_audit_prices_semantic()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF TG_TABLE_NAME = 'products' THEN
        IF NEW.selling_price IS DISTINCT FROM OLD.selling_price THEN
            PERFORM public.app_audit_write(NEW.company_id, 'product.price_changed', 'products', NEW.id,
                jsonb_build_object('name', OLD.name, 'selling_price', OLD.selling_price),
                jsonb_build_object('name', NEW.name, 'selling_price', NEW.selling_price));
        END IF;
    ELSIF TG_TABLE_NAME = 'product_option_values' THEN
        IF NEW.price_delta IS DISTINCT FROM OLD.price_delta THEN
            PERFORM public.app_audit_write(NEW.company_id, 'product.price_changed', 'product_option_values', NEW.id,
                jsonb_build_object('label', OLD.label, 'price_delta', OLD.price_delta),
                jsonb_build_object('label', NEW.label, 'price_delta', NEW.price_delta));
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_audit_products_price
AFTER UPDATE OF selling_price ON public.products
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_prices_semantic();

CREATE TRIGGER trg_audit_option_values_price
AFTER UPDATE OF price_delta ON public.product_option_values
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_prices_semantic();

-- 7.7 Caisse : ouverture et clôture
CREATE OR REPLACE FUNCTION public.trg_audit_cash_sessions_semantic()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        PERFORM public.app_audit_write(NEW.company_id, 'cash.opened', 'cash_sessions', NEW.id, NULL,
            jsonb_build_object('opening_amount', NEW.opening_amount, 'opened_by', NEW.opened_by));
    ELSIF NEW.status = 'closed' AND OLD.status IS DISTINCT FROM 'closed' THEN
        PERFORM public.app_audit_write(NEW.company_id, 'cash.closed', 'cash_sessions', NEW.id, NULL,
            jsonb_build_object('opening_amount', NEW.opening_amount,
                               'expected_closing_amount', NEW.expected_closing_amount,
                               'actual_closing_amount', NEW.actual_closing_amount,
                               'difference_amount', NEW.difference_amount,
                               'closed_by', NEW.closed_by));
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_audit_cash_sessions_semantic
AFTER INSERT OR UPDATE OF status ON public.cash_sessions
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_cash_sessions_semantic();

-- ---------------------------------------------------------------------
-- 8. RLS DES NOUVELLES TABLES, DROITS
-- ---------------------------------------------------------------------
-- Fonctions pures appelées par les contraintes CHECK et les triggers BEFORE : elles s'exécutent
-- avec les droits du rôle courant (applicatif ou propriétaire), qui doit pouvoir les appeler.
GRANT EXECUTE ON FUNCTION
    public.app_normalize_permissions(JSONB),
    public.app_infer_role_space(JSONB),
    public.app_infer_role_code(TEXT, JSONB),
    public.app_resolve_role_code(TEXT, JSONB),
    public.app_valid_permission_overrides(JSONB),
    public.app_valid_access_limits(JSONB),
    public.app_audit_guc_uuid(TEXT)
TO restogest_app, restogest_owner, restogest_admin;

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_user_roles ENABLE ROW LEVEL SECURITY;

CREATE POLICY rls_organizations_select_own ON public.organizations
    FOR SELECT USING (id = public.app_current_organization_id());
CREATE POLICY rls_organization_members_select_own ON public.organization_members
    FOR SELECT USING (organization_id = public.app_current_organization_id());
CREATE POLICY rls_company_user_roles_select_own ON public.company_user_roles
    FOR SELECT USING (company_id = public.app_current_company_id());

-- Lecture seule pour l'application : toute écriture passe par le serveur (adminPool) ou les triggers.
GRANT SELECT ON public.organizations, public.organization_members, public.company_user_roles TO restogest_app;
GRANT ALL PRIVILEGES ON public.organizations, public.organization_members, public.company_user_roles TO restogest_admin;

-- ---------------------------------------------------------------------
-- 9. FORCE RLS (L5) — uniquement si le propriétaire de la table contourne la RLS
--    (superutilisateur ou BYPASSRLS), comme les migrations 008 et 009 : sinon les écritures
--    serveur et les fonctions SECURITY DEFINER seraient bloquées.
--    Les tables effectivement passées en FORCE par cette migration sont notées, pour que le
--    rollback ne retire le FORCE qu'à elles (certaines bases l'avaient déjà via la 009).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.migration_015_forced_rls (
    table_name TEXT PRIMARY KEY
);
REVOKE ALL ON public.migration_015_forced_rls FROM PUBLIC;

DO $$
DECLARE
    t TEXT;
    v_owner_bypasses BOOLEAN;
    v_already BOOLEAN;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'company_settings', 'dining_tables', 'product_option_groups', 'product_option_values',
        'qr_menu_settings', 'qr_order_item_options', 'qr_order_items', 'qr_order_status_history',
        'qr_orders', 'saas_invoices', 'saas_subscription_transactions', 'table_service_requests',
        'user_terms_acceptances', 'organizations', 'organization_members', 'company_user_roles'
    ] LOOP
        IF to_regclass('public.' || t) IS NULL THEN
            CONTINUE;
        END IF;
        SELECT (r.rolsuper OR r.rolbypassrls), c.relforcerowsecurity INTO v_owner_bypasses, v_already
        FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
        WHERE c.oid = to_regclass('public.' || t);
        IF COALESCE(v_owner_bypasses, FALSE) AND NOT COALESCE(v_already, FALSE) THEN
            EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
            INSERT INTO public.migration_015_forced_rls (table_name) VALUES (t) ON CONFLICT DO NOTHING;
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- 10. CONTRÔLES BLOQUANTS : toute anomalie annule la migration entière
-- ---------------------------------------------------------------------
DO $$
DECLARE
    v_bad INT;
BEGIN
    SELECT COUNT(*) INTO v_bad FROM public.companies WHERE organization_id IS NULL;
    IF v_bad > 0 THEN
        RAISE EXCEPTION 'Migration 015 : % établissement(s) sans organisation', v_bad;
    END IF;

    SELECT COUNT(*) INTO v_bad FROM public.company_users cu
    WHERE NOT EXISTS (
        SELECT 1 FROM public.company_user_roles cur
        WHERE cur.company_id = cu.company_id AND cur.user_id = cu.user_id
          AND cur.role_id = cu.role_id AND cur.is_primary
    );
    IF v_bad > 0 THEN
        RAISE EXCEPTION 'Migration 015 : % affectation(s) sans poste principal', v_bad;
    END IF;

    IF (SELECT COUNT(*) FROM public.company_user_roles) <> (SELECT COUNT(*) FROM public.company_users) THEN
        RAISE EXCEPTION 'Migration 015 : nombre de postes différent du nombre d''affectations';
    END IF;

    SELECT COUNT(*) INTO v_bad FROM public.company_users cu
    JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
    WHERE public.app_union_role_permissions(cu.company_id, cu.user_id)
          IS DISTINCT FROM public.app_normalize_permissions(r.permissions);
    IF v_bad > 0 THEN
        RAISE EXCEPTION 'Migration 015 : droits effectifs modifiés pour % affectation(s)', v_bad;
    END IF;

    SELECT COUNT(*) INTO v_bad FROM public.roles WHERE role_code IS NULL OR space IS NULL;
    IF v_bad > 0 THEN
        RAISE EXCEPTION 'Migration 015 : % rôle(s) sans code ou espace', v_bad;
    END IF;
END $$;
