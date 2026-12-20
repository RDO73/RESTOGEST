-- =====================================================================
-- Rollback Migration 020 : ordre des catégories, « Épuisé aujourd'hui ».
--
-- DERNIER RECOURS. Ordre imposé : revenir D'ABORD au code précédent (il fonctionne sur une base
-- en 020, la migration étant additive) ; n'exécuter ce script que si la migration elle-même pose
-- problème.
--
-- ATTENTION, PERTE DE DONNÉES saisies depuis la migration 020 :
--  - l'ordre choisi pour les catégories est effacé (retour à l'ordre alphabétique) ;
--  - les produits marqués « Épuisé aujourd'hui » redeviennent disponibles tout de suite.
-- Ce qui est conservé : toutes les catégories, tous les produits, toutes les ventes, toute la
-- caisse, tout le stock, tout le journal.
-- =====================================================================

ALTER TABLE public.products DROP COLUMN IF EXISTS sold_out_until;
ALTER TABLE public.categories DROP COLUMN IF EXISTS sort_order;

DELETE FROM public.schema_migrations WHERE filename = '020_catalog_order_and_sold_out.sql';
