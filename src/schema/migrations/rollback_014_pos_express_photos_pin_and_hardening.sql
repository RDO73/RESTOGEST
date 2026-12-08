-- =====================================================================
-- Rollback Migration 014
-- =====================================================================

DROP INDEX IF EXISTS public.idx_password_reset_tokens_user_expires;
DROP TABLE IF EXISTS public.password_reset_tokens;

DROP FUNCTION IF EXISTS public.delete_pending_sale_payment(UUID, UUID);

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
