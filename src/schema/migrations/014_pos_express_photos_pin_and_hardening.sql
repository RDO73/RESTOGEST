-- =====================================================================
-- MyRestoGest V1.6 - Migration 014 :
--   * P0.1 : Paiement avec rendu monnaie (tendered_amount, change_amount)
--            + suppression sécurisée d'un paiement sur vente en attente
--   * P0.3 : Frais de livraison automatiques sur public.sales (delivery_fee)
--            + mise à jour atomique de complete_sale() et trg_sales_state_machine()
--   * P0.4 : Suppression de tout IBAN factice (SN08 0010 2030 ...)
--   * P0.5 : Colonne promo_code sur saas_subscription_transactions
--   * P1   : Photos produits (image_url, description), couleur catégories,
--            téléphone WhatsApp entreprise, archivage fournisseurs,
--            code PIN 4 chiffres employés, table password_reset_tokens (P2.1)
-- =====================================================================

-- 1. P0.1 : Colonnes d'espèces remises et monnaie rendue sur public.payments
ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS tendered_amount NUMERIC(14,2),
    ADD COLUMN IF NOT EXISTS change_amount NUMERIC(14,2) NOT NULL DEFAULT 0;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_payments_change_nonneg') THEN
        ALTER TABLE public.payments
            ADD CONSTRAINT chk_payments_change_nonneg CHECK (change_amount >= 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_payments_tendered_ge_amount') THEN
        ALTER TABLE public.payments
            ADD CONSTRAINT chk_payments_tendered_ge_amount
            CHECK (tendered_amount IS NULL OR tendered_amount >= amount);
    END IF;
END $$;

-- 2. P0.3 : Frais de livraison natifs sur public.sales
ALTER TABLE public.sales
    ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(14,2) NOT NULL DEFAULT 0;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_sales_delivery_fee_nonneg') THEN
        ALTER TABLE public.sales
            ADD CONSTRAINT chk_sales_delivery_fee_nonneg CHECK (delivery_fee >= 0);
    END IF;
END $$;

-- 3. Mise à jour du trigger d'état des ventes pour geler delivery_fee lors d'une annulation
CREATE OR REPLACE FUNCTION public.trg_sales_state_machine()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF OLD.status = 'cancelled' THEN
        RAISE EXCEPTION 'Une vente annulée est définitivement verrouillée';
    END IF;

    IF OLD.status = 'completed' THEN
        IF NEW.status = 'cancelled' THEN
            -- Seule l'annulation est permise, les montants doivent rester intacts
            IF (OLD.subtotal, OLD.discount_amount, OLD.delivery_fee, OLD.tax_amount, OLD.total_amount)
               IS DISTINCT FROM
               (NEW.subtotal, NEW.discount_amount, NEW.delivery_fee, NEW.tax_amount, NEW.total_amount) THEN
                RAISE EXCEPTION 'Interdiction de modifier les montants lors de l''annulation de la vente %', OLD.invoice_number;
            END IF;
            RETURN NEW;
        ELSE
            RAISE EXCEPTION 'Une vente validée ne peut être modifiée (seule l''annulation est permise)';
        END IF;
    END IF;

    IF OLD.status = 'draft' AND NEW.status NOT IN ('draft', 'pending', 'cancelled') THEN
        RAISE EXCEPTION 'Transition invalide depuis draft vers %', NEW.status;
    END IF;

    IF OLD.status = 'pending' AND NEW.status NOT IN ('pending', 'completed', 'cancelled') THEN
        RAISE EXCEPTION 'Transition invalide depuis pending vers %', NEW.status;
    END IF;

    RETURN NEW;
END;
$$;

-- 4. Mise à jour de complete_sale() pour intégrer delivery_fee au total TTC
--    tout en conservant les invariants stricts sur SUM(payments.amount) = v_total
CREATE OR REPLACE FUNCTION public.complete_sale(p_sale_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_sale public.sales%ROWTYPE;
    v_item RECORD;
    v_recipe RECORD;
    v_subtotal NUMERIC(14,2);
    v_tax_rate NUMERIC(5,2);
    v_taxable_base NUMERIC(14,2);
    v_tax NUMERIC(14,2);
    v_total NUMERIC(14,2);
    v_paid NUMERIC(14,2);
    v_recipe_cost NUMERIC(14,4);
BEGIN
    SELECT * INTO v_sale
    FROM public.sales
    WHERE id = p_sale_id AND company_id = public.app_current_company_id()
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Vente introuvable ou accès refusé';
    END IF;

    IF v_sale.status <> 'pending' THEN
        RAISE EXCEPTION 'Seules les ventes en attente peuvent être validées';
    END IF;

    SELECT COALESCE(SUM(subtotal), 0) INTO v_subtotal
    FROM public.sale_items WHERE sale_id = v_sale.id AND company_id = v_sale.company_id;

    IF v_subtotal <= 0 THEN
        RAISE EXCEPTION 'Impossible de valider une vente sans articles';
    END IF;

    IF v_sale.discount_amount > v_subtotal THEN
        RAISE EXCEPTION 'Remise supérieure au sous-total (remise: %, sous-total: %)', v_sale.discount_amount, v_subtotal;
    END IF;

    SELECT default_tax_rate INTO v_tax_rate FROM public.companies WHERE id = v_sale.company_id;
    v_taxable_base := v_subtotal - v_sale.discount_amount;
    v_tax := ROUND((v_taxable_base * COALESCE(v_tax_rate, 0) / 100), 2);
    v_total := v_taxable_base + v_tax + COALESCE(v_sale.delivery_fee, 0);

    PERFORM 1 FROM public.payments
    WHERE sale_id = v_sale.id AND company_id = v_sale.company_id
    FOR UPDATE;

    SELECT COALESCE(SUM(amount), 0) INTO v_paid
    FROM public.payments
    WHERE sale_id = v_sale.id AND company_id = v_sale.company_id;

    IF v_paid < v_total THEN
        RAISE EXCEPTION 'Paiement insuffisant : perçu (%) < montant dû (%)', v_paid, v_total;
    END IF;

    IF v_paid > v_total THEN
        RAISE EXCEPTION 'Trop-perçu non régularisé : montant encaissé (%) supérieur au total dû (%)', v_paid, v_total;
    END IF;

    FOR v_item IN
        SELECT si.*, p.inventory_tracking, p.cost_price AS catalog_cost
        FROM public.sale_items si
        JOIN public.products p ON p.id = si.product_id AND p.company_id = si.company_id
        WHERE si.sale_id = v_sale.id AND si.company_id = v_sale.company_id
        ORDER BY si.product_id ASC
    LOOP
        IF v_item.inventory_tracking = 'none' THEN
            UPDATE public.sale_items SET unit_cost_snapshot = 0 WHERE id = v_item.id;
        ELSIF v_item.inventory_tracking = 'recipe_on_sale' THEN
            SELECT * INTO v_recipe
            FROM public.recipes
            WHERE finished_product_id = v_item.product_id
              AND company_id = v_sale.company_id
              AND is_active = TRUE;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Fiche technique active manquante pour le produit %', v_item.product_id;
            END IF;

            SELECT COALESCE(SUM((ri.quantity_required / v_recipe.output_quantity) * p_ing.cost_price), 0)
            INTO v_recipe_cost
            FROM public.recipe_ingredients ri
            JOIN public.products p_ing ON p_ing.id = ri.ingredient_id AND p_ing.company_id = ri.company_id
            WHERE ri.recipe_id = v_recipe.id AND ri.company_id = v_sale.company_id;

            UPDATE public.sale_items SET unit_cost_snapshot = v_recipe_cost WHERE id = v_item.id;

            INSERT INTO public.stock_movements (
                company_id, product_id, user_id, movement_type, quantity_delta,
                source_type, source_id, source_line_id, notes
            )
            SELECT
                v_sale.company_id, ri.ingredient_id, v_sale.user_id, 'recipe_out',
                -(ri.quantity_required / v_recipe.output_quantity * v_item.quantity),
                'sale', v_sale.id, v_item.id, 'Sortie recette vente ' || v_sale.invoice_number
            FROM public.recipe_ingredients ri
            JOIN public.products ping ON ping.id = ri.ingredient_id AND ping.company_id = ri.company_id
            WHERE ri.recipe_id = v_recipe.id
              AND ri.company_id = v_sale.company_id
              AND ping.inventory_tracking <> 'none'
            ORDER BY ri.ingredient_id ASC;
        ELSE
            UPDATE public.sale_items SET unit_cost_snapshot = v_item.catalog_cost WHERE id = v_item.id;

            INSERT INTO public.stock_movements (
                company_id, product_id, user_id, movement_type, quantity_delta,
                source_type, source_id, source_line_id, notes
            )
            VALUES (
                v_sale.company_id, v_item.product_id, v_sale.user_id, 'sale_out',
                -v_item.quantity, 'sale', v_sale.id, v_item.id, 'Sortie produit vente ' || v_sale.invoice_number
            );
        END IF;
    END LOOP;

    UPDATE public.sales
    SET subtotal = v_subtotal,
        tax_amount = v_tax,
        total_amount = v_total,
        status = 'completed',
        completed_at = NOW()
    WHERE id = v_sale.id;
END;
$$;

-- 5. Procédure SECURITY DEFINER : suppression auditée d'un paiement sur vente pending uniquement
CREATE OR REPLACE FUNCTION public.delete_pending_sale_payment(p_sale_id UUID, p_payment_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_cid UUID := public.app_current_company_id();
    v_uid UUID := public.app_current_user_id();
    v_sale public.sales%ROWTYPE;
    v_pay public.payments%ROWTYPE;
BEGIN
    IF v_cid IS NULL OR v_uid IS NULL THEN
        RAISE EXCEPTION 'Contexte de session invalide';
    END IF;

    SELECT * INTO v_sale
    FROM public.sales
    WHERE id = p_sale_id AND company_id = v_cid
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Vente introuvable ou accès refusé';
    END IF;

    IF v_sale.status <> 'pending' THEN
        RAISE EXCEPTION 'Impossible de retirer un paiement sur une vente %', v_sale.status;
    END IF;

    SELECT * INTO v_pay
    FROM public.payments
    WHERE id = p_payment_id AND sale_id = p_sale_id AND company_id = v_cid
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paiement introuvable sur cette vente';
    END IF;

    DELETE FROM public.payments
    WHERE id = p_payment_id AND company_id = v_cid;

    INSERT INTO public.audit_logs (
        company_id, user_id, action, table_name, record_id, old_values, new_values, created_at
    )
    VALUES (
        v_cid, v_uid, 'DELETE_PENDING_PAYMENT', 'payments', p_payment_id, to_jsonb(v_pay), NULL, NOW()
    );

    RETURN p_payment_id;
END;
$$;

-- 6. P0.4 & P0.5 : Suppression complète du faux IBAN de test & ajout promo_code
ALTER TABLE public.saas_merchant_settings
    ALTER COLUMN bank_iban DROP DEFAULT;

UPDATE public.saas_merchant_settings
SET bank_iban = NULL,
    bank_name = CASE
        WHEN bank_iban ILIKE '%0010 2030%' OR bank_iban ILIKE 'SN08%' THEN NULL
        ELSE bank_name
    END,
    bank_account_name = CASE
        WHEN bank_iban ILIKE '%0010 2030%' OR bank_iban ILIKE 'SN08%' THEN NULL
        ELSE bank_account_name
    END,
    updated_at = NOW()
WHERE bank_iban ILIKE '%0010 2030%'
   OR bank_iban ILIKE 'SN08%'
   OR BTRIM(COALESCE(bank_iban, '')) = '';

DELETE FROM public.saas_reception_accounts
WHERE merchant_number_or_iban ILIKE '%0010 2030%'
   OR merchant_number_or_iban ILIKE 'SN08 0010%';

ALTER TABLE public.saas_subscription_transactions
    ADD COLUMN IF NOT EXISTS promo_code VARCHAR(40);

-- 7. P1 & P2 : Colonnes catalogue, WhatsApp, archivage fournisseurs, PIN serveur & reset mot de passe
ALTER TABLE public.categories
    ADD COLUMN IF NOT EXISTS color VARCHAR(20);

ALTER TABLE public.products
    ADD COLUMN IF NOT EXISTS image_url TEXT,
    ADD COLUMN IF NOT EXISTS description TEXT;

ALTER TABLE public.suppliers
    ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE public.companies
    ADD COLUMN IF NOT EXISTS whatsapp_phone VARCHAR(40);

ALTER TABLE public.company_users
    ADD COLUMN IF NOT EXISTS pin_hash TEXT,
    ADD COLUMN IF NOT EXISTS pin_failed_attempts INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS pin_locked_until TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS pin_updated_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.password_reset_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    token_hash CHAR(64) NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_expires
    ON public.password_reset_tokens(user_id, expires_at DESC);

-- 8. Privilèges et propriétaires sur les objets ajoutés/mis à jour
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_app') THEN
        GRANT UPDATE (delivery_fee) ON public.sales TO restogest_app;
        GRANT DELETE ON public.suppliers TO restogest_app;
        REVOKE ALL ON FUNCTION public.delete_pending_sale_payment(UUID, UUID) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.delete_pending_sale_payment(UUID, UUID) TO restogest_app, restogest_owner;
        GRANT EXECUTE ON FUNCTION public.complete_sale(UUID) TO restogest_app, restogest_owner;
        REVOKE ALL ON public.password_reset_tokens FROM PUBLIC, restogest_app, restogest_owner;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_admin') THEN
        GRANT ALL PRIVILEGES ON public.password_reset_tokens TO restogest_admin;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper = TRUE)
       AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_admin')
       AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_owner') THEN
        ALTER TABLE public.password_reset_tokens OWNER TO restogest_admin;
        ALTER FUNCTION public.complete_sale(UUID) OWNER TO restogest_admin;
        ALTER FUNCTION public.delete_pending_sale_payment(UUID, UUID) OWNER TO restogest_admin;
    END IF;
END $$;
