-- =====================================================================
-- Migration 016 : organisation obligatoire (D4), auteur et confidentialité du journal générique,
-- mot de passe provisoire.
-- Chantier « espaces & rôles », étape 3 partie A — docs/chantier-espaces/ETAPE-3A-PLAN.md § 6.2 et § 10.
--
-- Migration ADDITIVE et réversible (rollback_016_org_required_and_audit_author.sql) :
--  a) D4 : companies.organization_id devient obligatoire. Le trigger de compatibilité de la 015
--     (organisation créée à l'insertion) est conservé : l'ancien code reste fonctionnel ;
--  b) le trigger générique du journal (007) renseigne l'auteur posé par le serveur
--     (app.actor_user_id, ignoré sous restogest_app) et les métadonnées de la 015 ;
--     l'inscription attribue ses lignes au nouveau propriétaire par une marque signée ;
--  c) E1 : aucune donnée sensible (empreintes de PIN ou de mot de passe, jetons, secrets, réponse
--     brute d'un prestataire de paiement) n'est plus recopiée dans le journal ;
--  d) E2 : marqueur de mot de passe provisoire.
-- Aucune ligne existante n'est modifiée ; le journal reste immuable.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 0. CONTRÔLE PRÉALABLE BLOQUANT
-- ---------------------------------------------------------------------
DO $$
DECLARE
    v_missing INT;
BEGIN
    SELECT COUNT(*) INTO v_missing FROM public.companies WHERE organization_id IS NULL;
    IF v_missing > 0 THEN
        RAISE EXCEPTION 'Migration 016 annulée : % établissement(s) sans organisation.', v_missing;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------
-- 1. D4 : ORGANISATION OBLIGATOIRE
-- ---------------------------------------------------------------------
ALTER TABLE public.companies ALTER COLUMN organization_id SET NOT NULL;

-- ---------------------------------------------------------------------
-- 2. E2 : MOT DE PASSE PROVISOIRE
-- ---------------------------------------------------------------------
ALTER TABLE public.user_credentials
    ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ NULL;

-- ---------------------------------------------------------------------
-- 3. E1 : AUCUNE DONNÉE SENSIBLE DANS LE JOURNAL
-- ---------------------------------------------------------------------
-- Clé sensible : colonnes nommées dans le relevé du 14/12/2026, plus toute clé dont le nom finit
-- par hash / token / secret, ou contient password, api_key, apikey, gateway_response, private_key.
CREATE OR REPLACE FUNCTION public.app_audit_is_sensitive_key(p_key TEXT)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT lower(COALESCE(p_key, '')) IN (
               'pin_hash', 'password_hash', 'token_hash', 'qr_token', 'tracking_token', 'hmac_secret',
               'proof_hash', 'proofhash', 'gateway_response', 'gateway_transaction_id'
           )
        OR lower(COALESCE(p_key, '')) ~ '(hash|token|secret)$'
        OR lower(COALESCE(p_key, '')) ~ '(password|passwd|api_key|apikey|gateway_response|private_key|privatekey)';
$$;

-- Retire récursivement les clés sensibles d'un objet JSON (objets imbriqués et tableaux compris).
CREATE OR REPLACE FUNCTION public.app_audit_redact(p JSONB)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_out JSONB;
BEGIN
    IF p IS NULL THEN
        RETURN NULL;
    END IF;
    IF jsonb_typeof(p) = 'object' THEN
        SELECT COALESCE(jsonb_object_agg(e.key, public.app_audit_redact(e.value)), '{}'::jsonb)
          INTO v_out
          FROM jsonb_each(p) e
         WHERE NOT public.app_audit_is_sensitive_key(e.key);
        RETURN v_out;
    ELSIF jsonb_typeof(p) = 'array' THEN
        SELECT COALESCE(jsonb_agg(public.app_audit_redact(e.value) ORDER BY e.ord), '[]'::jsonb)
          INTO v_out
          FROM jsonb_array_elements(p) WITH ORDINALITY AS e(value, ord);
        RETURN v_out;
    END IF;
    RETURN p;
END;
$$;

-- ---------------------------------------------------------------------
-- 4. AUTEUR DU JOURNAL
-- ---------------------------------------------------------------------
-- Marque d'inscription : posée par register_company_and_owner() pour SA transaction, signée avec le
-- secret interne (app_security_config.hmac_secret), que les rôles applicatifs ne peuvent pas lire.
-- Une marque recopiée d'une autre transaction ou forgée est ignorée.
CREATE OR REPLACE FUNCTION public.app_audit_registration_actor()
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_user UUID := public.app_audit_guc_uuid('app.register_actor');
    v_sig TEXT := NULLIF(current_setting('app.register_sig', true), '');
    v_secret TEXT;
BEGIN
    IF v_user IS NULL OR v_sig IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT hmac_secret INTO v_secret FROM public.app_security_config WHERE id = 1;
    IF v_secret IS NULL THEN
        RETURN NULL;
    END IF;
    IF v_sig IS DISTINCT FROM encode(sha256(convert_to(
           v_secret || '|register|' || v_user::TEXT || '|' || pg_current_xact_id()::TEXT || '|' || v_secret, 'UTF8')), 'hex') THEN
        RETURN NULL;
    END IF;
    RETURN v_user;
END;
$$;
REVOKE ALL ON FUNCTION public.app_audit_registration_actor() FROM PUBLIC;

/*
 * Contexte d'une ligne de journal, commun au trigger générique et aux actions nommées.
 * Auteur, par ordre de priorité :
 *  1. app_current_user_id() : contexte de session signé ;
 *  2. marque d'inscription signée (transaction de register_company_and_owner) ;
 *  3. sous restogest_app : aucun autre auteur accepté (pas d'usurpation possible) ;
 *  4. app.actor_user_id : posé par le serveur pour ses écritures via adminPool ;
 *  5. aucun : source 'system'.
 */
CREATE OR REPLACE FUNCTION public.app_audit_context(p_company_id UUID)
RETURNS TABLE (
    actor_user_id UUID,
    source TEXT,
    session_id UUID,
    ip_hash TEXT,
    user_agent_short TEXT,
    organization_id UUID
)
LANGUAGE plpgsql
STABLE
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
    v_user := public.app_current_user_id();
    IF v_user IS NOT NULL THEN
        v_source := 'app';
        v_session := public.app_audit_guc_uuid('app.session_id');
    ELSE
        v_user := public.app_audit_registration_actor();
        IF v_user IS NOT NULL THEN
            v_source := 'app';
        ELSIF COALESCE(current_setting('role', true), 'none') = 'restogest_app' THEN
            v_source := 'app';
        ELSE
            v_user := public.app_audit_guc_uuid('app.actor_user_id');
            v_source := CASE WHEN v_user IS NULL THEN 'system' ELSE 'admin' END;
        END IF;
    END IF;
    IF v_user IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = v_user) THEN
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
    IF p_company_id IS NOT NULL THEN
        SELECT c.organization_id INTO v_org FROM public.companies c WHERE c.id = p_company_id;
    END IF;

    RETURN QUERY SELECT v_user, v_source, v_session, v_ip_hash, v_ua, v_org;
END;
$$;
REVOKE ALL ON FUNCTION public.app_audit_context(UUID) FROM PUBLIC;

-- Actions nommées (015) : même contexte, valeurs expurgées.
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
    v_ctx RECORD;
BEGIN
    IF p_company_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.companies WHERE id = p_company_id) THEN
        RETURN;
    END IF;
    SELECT * INTO v_ctx FROM public.app_audit_context(p_company_id);

    INSERT INTO public.audit_logs (
        company_id, user_id, action, table_name, record_id, old_values, new_values, created_at,
        session_id, source, ip_hash, user_agent_short, organization_id
    )
    VALUES (
        p_company_id, v_ctx.actor_user_id, p_action, p_table, p_record_id,
        public.app_audit_redact(p_old), public.app_audit_redact(p_new), NOW(),
        v_ctx.session_id, v_ctx.source, v_ctx.ip_hash, v_ctx.user_agent_short, v_ctx.organization_id
    );
END;
$$;
REVOKE ALL ON FUNCTION public.app_audit_write(UUID, TEXT, TEXT, UUID, JSONB, JSONB) FROM PUBLIC;

-- Trigger générique (007) : même comportement (une ligne INSERT / UPDATE / DELETE par écriture),
-- avec l'auteur, la source, la session, l'organisation et sans aucune donnée sensible.
CREATE OR REPLACE FUNCTION public.trg_audit_log_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_comp_id UUID;
    v_record_id UUID;
    v_old JSONB := NULL;
    v_new JSONB := NULL;
    v_ctx RECORD;
BEGIN
    v_comp_id := COALESCE(NEW.company_id, OLD.company_id, public.app_current_company_id());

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

    SELECT * INTO v_ctx FROM public.app_audit_context(v_comp_id);

    INSERT INTO public.audit_logs (
        company_id, user_id, action, table_name, record_id, old_values, new_values, created_at,
        session_id, source, ip_hash, user_agent_short, organization_id
    )
    VALUES (
        v_comp_id, v_ctx.actor_user_id, TG_OP, TG_TABLE_NAME, v_record_id,
        public.app_audit_redact(v_old), public.app_audit_redact(v_new), NOW(),
        v_ctx.session_id, v_ctx.source, v_ctx.ip_hash, v_ctx.user_agent_short, v_ctx.organization_id
    );

    RETURN COALESCE(NEW, OLD);
END;
$$;

-- Inscription : les lignes écrites pendant l'inscription sont attribuées au nouveau propriétaire.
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
    v_secret TEXT;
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

    -- Étape 3 : marque d'inscription signée, valable pour cette seule transaction
    SELECT hmac_secret INTO v_secret FROM public.app_security_config WHERE id = 1;
    IF v_secret IS NOT NULL THEN
        PERFORM set_config('app.register_actor', v_user_id::TEXT, true);
        PERFORM set_config('app.register_sig', encode(sha256(convert_to(
            v_secret || '|register|' || v_user_id::TEXT || '|' || pg_current_xact_id()::TEXT || '|' || v_secret, 'UTF8')), 'hex'), true);
    END IF;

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

    -- La marque ne survit pas à l'inscription
    PERFORM set_config('app.register_actor', '', true);
    PERFORM set_config('app.register_sig', '', true);

    RETURN QUERY SELECT v_company_id, v_user_id, v_role_id;
END;
$$;

-- ---------------------------------------------------------------------
-- 5. DROITS D'EXÉCUTION
-- ---------------------------------------------------------------------
-- Fonctions pures, appelables par tout rôle (contraintes, affichage).
GRANT EXECUTE ON FUNCTION public.app_audit_is_sensitive_key(TEXT), public.app_audit_redact(JSONB)
    TO restogest_app, restogest_owner;

-- Sur une base où les fonctions SECURITY DEFINER historiques appartiennent à restogest_admin
-- (PGlite, migration 008), ce rôle doit pouvoir appeler les nouvelles fonctions internes.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_admin') THEN
        GRANT EXECUTE ON FUNCTION public.app_audit_context(UUID), public.app_audit_registration_actor()
            TO restogest_admin;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------
-- 6. CONTRÔLES BLOQUANTS
-- ---------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'companies'
           AND column_name = 'organization_id' AND is_nullable = 'YES'
    ) THEN
        RAISE EXCEPTION 'Migration 016 annulée : companies.organization_id est encore facultative.';
    END IF;
    IF public.app_audit_redact('{"pin_hash":"x","a":{"token_hash":"y","b":1},"password":"z","ok":2}'::jsonb)
       IS DISTINCT FROM '{"a":{"b":1},"ok":2}'::jsonb THEN
        RAISE EXCEPTION 'Migration 016 annulée : expurgation du journal incorrecte.';
    END IF;
END;
$$;
