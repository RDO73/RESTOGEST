-- =====================================================================
-- Migration 020 : ordre d'affichage des catégories, « Épuisé aujourd'hui » (lot D, livraison D4).
--
-- Migration ADDITIVE et réversible (rollback_020_catalog_order_and_sold_out.sql) :
--  1. categories.sort_order : ordre choisi par le restaurant pour ses catégories (caisse, menu QR,
--     catalogue). Toutes les catégories existantes prennent 0 : elles restent dans l'ordre
--     alphabétique d'aujourd'hui tant que le propriétaire ne change rien.
--  2. products.sold_out_until : « Épuisé aujourd'hui ». Vide = disponible (toutes les lignes
--     existantes). Rempli = épuisé jusqu'à cette heure (le prochain 5 h du matin à Dakar et Conakry,
--     UTC+0) : passé cette heure, le produit redevient disponible tout seul, sans aucune écriture.
-- Aucune table existante n'est supprimée, aucune ligne existante n'est modifiée ni supprimée.
-- Aucun calcul de vente, de caisse, de stock ni de PMP ne change.
-- =====================================================================

ALTER TABLE public.categories
    ADD COLUMN IF NOT EXISTS sort_order INT NOT NULL DEFAULT 0;

ALTER TABLE public.products
    ADD COLUMN IF NOT EXISTS sold_out_until TIMESTAMPTZ;
