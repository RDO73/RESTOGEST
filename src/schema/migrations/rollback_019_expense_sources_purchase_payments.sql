-- =====================================================================
-- Rollback Migration 019 : source des dépenses, paiements des achats, photo du reçu.
--
-- DERNIER RECOURS. Ordre imposé : revenir D'ABORD au code précédent (il fonctionne sur une base
-- en 019, la migration étant additive) ; n'exécuter ce script que si la migration elle-même pose
-- problème.
--
-- ATTENTION, PERTE DE DONNÉES saisies depuis la migration 019 (elles ne sont nulle part ailleurs) :
--  - toutes les photos de reçus sont supprimées ;
--  - tous les paiements d'achats sont supprimés (acomptes, soldes, « source non renseignée ») :
--    on ne saura plus quels achats restent à payer ;
--  - la source des dépenses est effacée : une dépense payée par Wave, la banque ou la poche du
--    gérant restera dans la liste des dépenses, sans dire d'où venait l'argent.
-- Ce qui est conservé : toutes les dépenses elles-mêmes, y compris celles créées par un paiement
-- d'achat en espèces (l'argent est bien sorti de la caisse, les Z restent justes), tous les achats,
-- toutes les ventes, toute la caisse, tout le journal.
-- =====================================================================

DROP TABLE IF EXISTS public.purchase_payments;
DROP TABLE IF EXISTS public.expense_receipts;

ALTER TABLE public.expenses DROP CONSTRAINT IF EXISTS expenses_source_session_check;
ALTER TABLE public.expenses DROP CONSTRAINT IF EXISTS expenses_source_check;
ALTER TABLE public.expenses DROP COLUMN IF EXISTS source;

DELETE FROM public.schema_migrations WHERE filename = '019_expense_sources_purchase_payments.sql';
