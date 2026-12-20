-- =====================================================================
-- Migration 019 : d'où sort l'argent des dépenses, paiements des achats, photo du reçu (lot C, étape 2).
--
-- Migration ADDITIVE et réversible (rollback_019_expense_sources_purchase_payments.sql) :
--  1. expenses.source : d'où sort l'argent (caisse, Wave, Orange Money, Free Money, MTN MoMo,
--     banque, poche du gérant, autre). Toutes les dépenses existantes prennent « caisse » :
--     aucune ligne n'est réécrite (valeur par défaut d'une colonne ajoutée), aucun Z passé ne change.
--     Une dépense qui ne sort pas de la caisse n'est rattachée à aucune session de caisse,
--     donc elle n'entre jamais dans le calcul du Z (close_cash_session ne compte que les dépenses
--     rattachées à la session).
--  2. expense_receipts : photo du reçu, facultative, 500 Ko au plus (le téléphone la réduit avant).
--  3. purchase_payments : paiements d'un achat (acompte puis solde possibles).
--     Les achats DÉJÀ réceptionnés sont marqués payés en totalité, « source non renseignée » :
--     ils ne deviennent jamais des dettes fournisseur. Aucune ligne de purchases n'est modifiée.
--     Un paiement en espèces crée aussi une dépense « caisse » rattachée à la caisse ouverte
--     (même plafond que les dépenses, visible dans le Z) : c'est le serveur qui le fait.
-- Aucune table existante n'est supprimée, aucune ligne existante n'est modifiée ni supprimée.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. SOURCE DES DÉPENSES
-- ---------------------------------------------------------------------
ALTER TABLE public.expenses
    ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'cash';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_source_check') THEN
        ALTER TABLE public.expenses ADD CONSTRAINT expenses_source_check
            CHECK (source IN ('cash', 'wave', 'orange_money', 'free_money', 'mtn_momo', 'bank', 'manager_pocket', 'other'));
    END IF;
    -- Seule une dépense payée par la caisse peut être rattachée à une session de caisse.
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_source_session_check') THEN
        ALTER TABLE public.expenses ADD CONSTRAINT expenses_source_session_check
            CHECK (source = 'cash' OR cash_session_id IS NULL);
    END IF;
END $$;

-- ---------------------------------------------------------------------
-- 2. PHOTO DU REÇU (facultative)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.expense_receipts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    expense_id UUID NOT NULL,
    mime_type VARCHAR(30) NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
    size_bytes INT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 512000),
    content BYTEA NOT NULL CHECK (octet_length(content) <= 512000),
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (expense_id),
    FOREIGN KEY (company_id, expense_id) REFERENCES public.expenses(company_id, id) ON DELETE RESTRICT
);

-- ---------------------------------------------------------------------
-- 3. PAIEMENTS DES ACHATS
-- ---------------------------------------------------------------------
DO $$
DECLARE
    v_new BOOLEAN := to_regclass('public.purchase_payments') IS NULL;
BEGIN
    CREATE TABLE IF NOT EXISTS public.purchase_payments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
        purchase_id UUID NOT NULL,
        amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
        source VARCHAR(20) NOT NULL
            CHECK (source IN ('cash', 'wave', 'orange_money', 'free_money', 'mtn_momo', 'bank', 'manager_pocket', 'other', 'unknown')),
        expense_id UUID,
        user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
        paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        FOREIGN KEY (company_id, purchase_id) REFERENCES public.purchases(company_id, id) ON DELETE RESTRICT,
        FOREIGN KEY (company_id, expense_id) REFERENCES public.expenses(company_id, id) ON DELETE RESTRICT,
        -- Un paiement en espèces sort de la caisse : il porte toujours sa dépense (donc le Z le voit).
        -- Les autres sources n'en portent jamais.
        CONSTRAINT purchase_payments_cash_expense CHECK ((source = 'cash') = (expense_id IS NOT NULL)),
        UNIQUE (expense_id)
    );

    -- Achats déjà réceptionnés : payés en totalité, source non renseignée (une seule fois, à la création).
    IF v_new THEN
        INSERT INTO public.purchase_payments (company_id, purchase_id, amount, source, paid_at)
        SELECT p.company_id, p.id, p.total_amount, 'unknown', COALESCE(p.received_at, p.purchased_at)
        FROM public.purchases p
        WHERE p.status = 'received' AND p.total_amount > 0;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_purchase_payments_purchase
    ON public.purchase_payments(company_id, purchase_id);

-- ---------------------------------------------------------------------
-- 4. ISOLATION ENTRE RESTAURANTS ET DROITS (comme les tables des migrations 008 et 015)
--    Le rôle applicatif lit et ajoute ; il ne modifie ni ne supprime jamais.
-- ---------------------------------------------------------------------
ALTER TABLE public.expense_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rls_expense_receipts ON public.expense_receipts;
CREATE POLICY rls_expense_receipts ON public.expense_receipts
    USING (company_id = public.app_current_company_id())
    WITH CHECK (company_id = public.app_current_company_id());

DROP POLICY IF EXISTS rls_purchase_payments ON public.purchase_payments;
CREATE POLICY rls_purchase_payments ON public.purchase_payments
    USING (company_id = public.app_current_company_id())
    WITH CHECK (company_id = public.app_current_company_id());

DO $$
DECLARE
    t TEXT;
    v_owner_bypasses BOOLEAN;
BEGIN
    REVOKE ALL ON public.expense_receipts FROM PUBLIC;
    REVOKE ALL ON public.purchase_payments FROM PUBLIC;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_app') THEN
        GRANT SELECT, INSERT ON public.expense_receipts TO restogest_app;
        GRANT SELECT, INSERT ON public.purchase_payments TO restogest_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_admin') THEN
        GRANT ALL PRIVILEGES ON public.expense_receipts TO restogest_admin;
        GRANT ALL PRIVILEGES ON public.purchase_payments TO restogest_admin;
    END IF;
    -- FORCE seulement si le propriétaire contourne l'isolation (même règle que la 015) :
    -- sur Neon, le propriétaire ne la contourne pas, le FORCE n'est pas posé.
    FOREACH t IN ARRAY ARRAY['expense_receipts', 'purchase_payments'] LOOP
        SELECT (r.rolsuper OR r.rolbypassrls) INTO v_owner_bypasses
        FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
        WHERE c.oid = to_regclass('public.' || t);
        IF COALESCE(v_owner_bypasses, FALSE) THEN
            EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- 5. CONTRÔLES BLOQUANTS : toute anomalie annule la migration entière
-- ---------------------------------------------------------------------
DO $$
DECLARE
    v_bad INT;
BEGIN
    SELECT COUNT(*) INTO v_bad FROM public.expenses WHERE source <> 'cash' AND cash_session_id IS NOT NULL;
    IF v_bad > 0 THEN
        RAISE EXCEPTION 'Migration 019 : % dépense(s) hors caisse rattachée(s) à une caisse', v_bad;
    END IF;
    SELECT COUNT(*) INTO v_bad
    FROM public.purchases p
    WHERE p.status = 'received' AND p.total_amount > 0
      AND COALESCE((SELECT SUM(pp.amount) FROM public.purchase_payments pp WHERE pp.purchase_id = p.id), 0) < p.total_amount
      AND p.received_at <= (SELECT MIN(created_at) FROM public.purchase_payments);
    IF v_bad > 0 THEN
        RAISE EXCEPTION 'Migration 019 : % achat(s) réceptionné(s) sans paiement enregistré', v_bad;
    END IF;
END $$;
