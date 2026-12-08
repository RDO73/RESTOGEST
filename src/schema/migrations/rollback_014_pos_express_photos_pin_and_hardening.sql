-- =====================================================================
-- Rollback Migration 014
-- =====================================================================

DROP INDEX IF EXISTS public.idx_password_reset_tokens_user_expires;
DROP TABLE IF EXISTS public.password_reset_tokens;

DROP FUNCTION IF EXISTS public.delete_pending_sale_payment(UUID, UUID);

-- Restaurer les versions pré-014 de la machine à états des ventes (migration 004) et de
-- complete_sale() (migration 006) AVANT de supprimer sales.delivery_fee : les versions 014
-- lisent cette colonne et bloqueraient toute validation / annulation de vente après rollback.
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
            IF (OLD.subtotal, OLD.discount_amount, OLD.tax_amount, OLD.total_amount) 
               IS DISTINCT FROM 
               (NEW.subtotal, NEW.discount_amount, NEW.tax_amount, NEW.total_amount) THEN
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

    -- Correction essentielle : autorise les modifications tant que le statut reste pending
    IF OLD.status = 'pending' AND NEW.status NOT IN ('pending', 'completed', 'cancelled') THEN
        RAISE EXCEPTION 'Transition invalide depuis pending vers %', NEW.status;
    END IF;

    RETURN NEW;
END;
$$;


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
    v_ing_tracking VARCHAR(20);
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

    -- Recalcul strict et validation des sous-totaux
    SELECT COALESCE(SUM(subtotal), 0) INTO v_subtotal
    FROM public.sale_items WHERE sale_id = v_sale.id AND company_id = v_sale.company_id;

    IF v_subtotal <= 0 THEN
        RAISE EXCEPTION 'Impossible de valider une vente sans articles';
    END IF;

    -- Contrôle du plafond de remise
    IF v_sale.discount_amount > v_subtotal THEN
        RAISE EXCEPTION 'Remise supérieure au sous-total (remise: %, sous-total: %)', v_sale.discount_amount, v_subtotal;
    END IF;

    SELECT default_tax_rate INTO v_tax_rate FROM public.companies WHERE id = v_sale.company_id;
    v_taxable_base := v_subtotal - v_sale.discount_amount;
    v_tax := ROUND((v_taxable_base * COALESCE(v_tax_rate, 0) / 100), 2);
    v_total := v_taxable_base + v_tax;

    -- Verrouillage des paiements puis calcul de l'encaissé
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

    -- Déstockage ordonné (anti-deadlock) selon le mode inventory_tracking
    FOR v_item IN
        SELECT si.*, p.inventory_tracking, p.cost_price AS catalog_cost
        FROM public.sale_items si
        JOIN public.products p ON p.id = si.product_id AND p.company_id = si.company_id
        WHERE si.sale_id = v_sale.id AND si.company_id = v_sale.company_id
        ORDER BY si.product_id ASC
    LOOP
        IF v_item.inventory_tracking = 'none' THEN
            -- Service : aucun mouvement de stock
            UPDATE public.sale_items SET unit_cost_snapshot = 0 WHERE id = v_item.id;
        ELSIF v_item.inventory_tracking = 'recipe_on_sale' THEN
            -- Déstockage des ingrédients selon la recette active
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

            -- Décrémente uniquement les ingrédients qui ont un suivi de stock actif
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
            -- Direct : produit fini décrémenté directement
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

    -- Finalisation atomique
    UPDATE public.sales
    SET subtotal = v_subtotal,
        tax_amount = v_tax,
        total_amount = v_total,
        status = 'completed',
        completed_at = NOW()
    WHERE id = v_sale.id;
END;
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_app') THEN
        GRANT EXECUTE ON FUNCTION public.complete_sale(UUID) TO restogest_app, restogest_owner;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper = TRUE)
       AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_admin') THEN
        ALTER FUNCTION public.complete_sale(UUID) OWNER TO restogest_admin;
    END IF;
END $$;


ALTER TABLE public.company_users
    DROP COLUMN IF EXISTS pin_updated_at,
    DROP COLUMN IF EXISTS pin_locked_until,
    DROP COLUMN IF EXISTS pin_failed_attempts,
    DROP COLUMN IF EXISTS pin_hash;

ALTER TABLE public.companies
    DROP COLUMN IF EXISTS whatsapp_phone;

ALTER TABLE public.suppliers
    DROP COLUMN IF EXISTS is_active;

ALTER TABLE public.products
    DROP COLUMN IF EXISTS description,
    DROP COLUMN IF EXISTS image_url;

ALTER TABLE public.categories
    DROP COLUMN IF EXISTS color;

ALTER TABLE public.saas_subscription_transactions
    DROP COLUMN IF EXISTS promo_code;

ALTER TABLE public.sales
    DROP CONSTRAINT IF EXISTS chk_sales_delivery_fee_nonneg,
    DROP COLUMN IF EXISTS delivery_fee;

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS chk_payments_tendered_ge_amount,
    DROP CONSTRAINT IF EXISTS chk_payments_change_nonneg,
    DROP COLUMN IF EXISTS change_amount,
    DROP COLUMN IF EXISTS tendered_amount;
