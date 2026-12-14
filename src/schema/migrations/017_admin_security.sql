-- =====================================================================
-- Migration 017 : sécurité de l'administration (Super-Admin lot 1) et sessions des restaurants.
-- docs/chantier-espaces/SUPER-ADMIN-LOT1-PLAN.md § 3.
--
-- Migration ADDITIVE et réversible (rollback_017_admin_security.sql) :
--  a) comptes administrateurs nominatifs, appareils TOTP (secrets chiffrés par le serveur),
--     codes de secours hachés, sessions en base, tentatives de connexion partagées entre instances ;
--  b) journal administrateur IMMUABLE (admin_audit_log), clés sensibles masquées à l'écriture
--     avec la même règle qu'E1 (app_audit_redact, migration 016) ;
--  c) tables créées jusqu'ici par le code (admin_security_events, admin_revoked_tokens) :
--     officialisées à l'identique, sans toucher aux lignes existantes ;
--  d) user_sessions : appareil et dernière activité (point reporté de l'étape 3A, § 11).
-- Aucune ligne existante n'est modifiée. Aucun compte administrateur n'est créé ici.
-- Toutes les tables admin_* sont inaccessibles au rôle applicatif (restogest_app).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. COMPTES ADMINISTRATEURS
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) NOT NULL,
    full_name VARCHAR(160) NOT NULL,
    password_hash TEXT NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'owner'
        CHECK (role IN ('owner', 'support', 'accounting', 'read_only')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    mfa_reset_required BOOLEAN NOT NULL DEFAULT FALSE,
    locked_until TIMESTAMPTZ,
    created_via VARCHAR(20) NOT NULL CHECK (created_via IN ('bootstrap', 'cli')),
    password_changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT admin_users_email_lower CHECK (email = lower(btrim(email)))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_email ON public.admin_users(email);

-- ---------------------------------------------------------------------
-- 2. APPAREILS DE DOUBLE AUTHENTIFICATION (TOTP) — 3 au plus par compte, vérifié par le serveur
--    Le secret est chiffré (AES-256-GCM) par le serveur avec ADMIN_TOTP_ENCRYPTION_KEY :
--    la base ne le contient jamais en clair. confirmed_at NULL = enrôlement en cours.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_mfa_factors (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_user_id UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE CASCADE,
    type VARCHAR(20) NOT NULL DEFAULT 'totp' CHECK (type IN ('totp', 'webauthn')),
    label VARCHAR(60) NOT NULL,
    secret_ciphertext TEXT NOT NULL,
    key_version SMALLINT NOT NULL DEFAULT 1,
    last_used_step BIGINT NOT NULL DEFAULT 0,
    last_used_at TIMESTAMPTZ,
    confirmed_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_mfa_factors_user
    ON public.admin_mfa_factors(admin_user_id) WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------
-- 3. CODES DE SECOURS — empreinte HMAC-SHA-256 seulement, usage unique
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_recovery_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_user_id UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE CASCADE,
    batch_id UUID NOT NULL,
    code_hash VARCHAR(64) NOT NULL UNIQUE,
    used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_recovery_codes_user
    ON public.admin_recovery_codes(admin_user_id) WHERE used_at IS NULL AND revoked_at IS NULL;

-- ---------------------------------------------------------------------
-- 4. SESSIONS ADMINISTRATEUR — jeton opaque (seule l'empreinte est stockée)
--    pending_mfa : mot de passe vérifié, code attendu (5 min, 5 essais)
--    enroll      : premier enrôlement obligatoire (15 min)
--    active      : session complète (30 min d'inactivité, 8 h au plus : règles appliquées par le serveur)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_user_id UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE CASCADE,
    token_hash VARCHAR(64) NOT NULL UNIQUE,
    state VARCHAR(20) NOT NULL CHECK (state IN ('pending_mfa', 'enroll', 'active')),
    mfa_attempts SMALLINT NOT NULL DEFAULT 0,
    settings_confirmed_at TIMESTAMPTZ,
    ip_prefix VARCHAR(20),
    ip_hash VARCHAR(64),
    country VARCHAR(2),
    city VARCHAR(80),
    user_agent_short VARCHAR(120),
    device_label VARCHAR(80),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    revoked_reason VARCHAR(40)
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_user
    ON public.admin_sessions(admin_user_id, created_at DESC);

-- ---------------------------------------------------------------------
-- 5. TENTATIVES DE CONNEXION — compteurs partagés entre instances (remplace le compteur en mémoire)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_login_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('password', 'mfa', 'alert_failures', 'alert_lock', 'reset_request')),
    success BOOLEAN NOT NULL DEFAULT FALSE,
    admin_user_id UUID REFERENCES public.admin_users(id) ON DELETE CASCADE,
    email_hash VARCHAR(64),
    ip_hash VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_login_attempts_email ON public.admin_login_attempts(email_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_login_attempts_ip ON public.admin_login_attempts(ip_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_login_attempts_user ON public.admin_login_attempts(admin_user_id, created_at DESC);

-- « Mot de passe oublié » : lien à usage unique (30 min), stocké en empreinte seulement.
-- Le lien seul ne suffit jamais : un code TOTP ou un code de secours est exigé en plus.
CREATE TABLE IF NOT EXISTS public.admin_password_resets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_user_id UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE CASCADE,
    token_hash VARCHAR(64) NOT NULL UNIQUE,
    code_attempts SMALLINT NOT NULL DEFAULT 0,
    ip_hash VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_admin_password_resets_user
    ON public.admin_password_resets(admin_user_id, created_at DESC);

-- ---------------------------------------------------------------------
-- 6. JOURNAL ADMINISTRATEUR IMMUABLE
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_audit_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    admin_user_id UUID REFERENCES public.admin_users(id) ON DELETE SET NULL,
    session_id UUID,
    action VARCHAR(100) NOT NULL,
    target_type VARCHAR(60),
    target_id VARCHAR(120),
    company_id UUID,
    success BOOLEAN NOT NULL DEFAULT TRUE,
    step_up VARCHAR(10) CHECK (step_up IS NULL OR step_up IN ('code', 'window')),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    ip_hash VARCHAR(64),
    user_agent_short VARCHAR(120)
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created ON public.admin_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_admin ON public.admin_audit_log(admin_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_action ON public.admin_audit_log(action, created_at DESC);

-- E1 : clés sensibles masquées dès l'écriture (même règle que le journal des restaurants).
CREATE OR REPLACE FUNCTION public.trg_admin_audit_log_redact()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.details := COALESCE(public.app_audit_redact(NEW.details), '{}'::jsonb);
    NEW.user_agent_short := left(NEW.user_agent_short, 120);
    RETURN NEW;
END;
$$;

-- Immuabilité : aucune modification ni suppression, comme audit_logs (007).
CREATE OR REPLACE FUNCTION public.trg_admin_audit_log_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'Le journal administrateur est strictement immuable (UPDATE et DELETE interdits)';
END;
$$;

DROP TRIGGER IF EXISTS trg_admin_audit_log_redact ON public.admin_audit_log;
CREATE TRIGGER trg_admin_audit_log_redact
BEFORE INSERT ON public.admin_audit_log
FOR EACH ROW EXECUTE FUNCTION public.trg_admin_audit_log_redact();

DROP TRIGGER IF EXISTS trg_admin_audit_log_no_tamper ON public.admin_audit_log;
CREATE TRIGGER trg_admin_audit_log_no_tamper
BEFORE UPDATE OR DELETE ON public.admin_audit_log
FOR EACH ROW EXECUTE FUNCTION public.trg_admin_audit_log_immutable();

-- ---------------------------------------------------------------------
-- 7. TABLES CRÉÉES JUSQU'ICI PAR LE CODE : officialisées à l'identique (lignes existantes conservées)
--    admin_security_events n'est plus alimentée (remplacée par admin_audit_log) ; conservée en lecture.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_security_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    action VARCHAR(100) NOT NULL,
    table_name VARCHAR(100) NOT NULL DEFAULT 'super_admin_security',
    company_name VARCHAR(255) NOT NULL DEFAULT 'MyRestoGest Plateforme',
    user_email VARCHAR(255) NOT NULL,
    new_values JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE IF NOT EXISTS public.admin_revoked_tokens (
    token_hash VARCHAR(64) PRIMARY KEY,
    revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------
-- 8. EMPREINTE D'ADRESSE IP (même formule que le journal de l'étape 2, secret interne de la base)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.app_ip_hash(p_ip TEXT)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_secret TEXT;
    v_ip TEXT := NULLIF(btrim(COALESCE(p_ip, '')), '');
BEGIN
    IF v_ip IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT hmac_secret INTO v_secret FROM public.app_security_config WHERE id = 1;
    IF v_secret IS NULL THEN
        RETURN NULL;
    END IF;
    RETURN encode(sha256(convert_to(v_secret || '|audit-ip|' || v_ip || '|' || v_secret, 'UTF8')), 'hex');
END;
$$;
REVOKE ALL ON FUNCTION public.app_ip_hash(TEXT) FROM PUBLIC;

-- ---------------------------------------------------------------------
-- 9. SESSIONS DES RESTAURANTS : appareil et dernière activité (colonnes facultatives, aucune réécriture)
-- ---------------------------------------------------------------------
ALTER TABLE public.user_sessions
    ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS user_agent_short VARCHAR(120),
    ADD COLUMN IF NOT EXISTS ip_hash VARCHAR(64),
    ADD COLUMN IF NOT EXISTS device_label VARCHAR(80);

-- ---------------------------------------------------------------------
-- 10. DROITS : tables d'administration fermées au rôle applicatif
-- ---------------------------------------------------------------------
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'admin_users', 'admin_mfa_factors', 'admin_recovery_codes', 'admin_sessions',
        'admin_login_attempts', 'admin_password_resets', 'admin_audit_log', 'admin_security_events', 'admin_revoked_tokens'
    ] LOOP
        EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', t);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_app') THEN
            EXECUTE format('REVOKE ALL ON public.%I FROM restogest_app', t);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_admin') THEN
            EXECUTE format('GRANT ALL PRIVILEGES ON public.%I TO restogest_admin', t);
        END IF;
        -- RLS activée sans aucune politique : refus total pour tout rôle qui ne la contourne pas.
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_admin') THEN
        GRANT EXECUTE ON FUNCTION public.app_ip_hash(TEXT) TO restogest_admin;
    END IF;
END $$;
