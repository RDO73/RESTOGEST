-- =====================================================================
-- Migration 020 : ordre d'affichage des catégories, « Indisponible » et « Quantité disponible »
-- (lot D, livraison D4).
--
-- Migration ADDITIVE et réversible (rollback_020_catalog_order_and_availability.sql) :
--  1. categories.sort_order : ordre choisi par le restaurant pour ses catégories (caisse, menu QR,
--     catalogue). Toutes les catégories existantes prennent 0 : elles restent dans l'ordre
--     alphabétique d'aujourd'hui tant que le propriétaire ne change rien.
--  2. products.is_unavailable : « Indisponible », posé et retiré à la main par le propriétaire ou
--     le gérant. Jamais de retour automatique. Toutes les lignes existantes : FALSE (en vente).
--  3. products.available_quantity : « Quantité disponible » facultative (ex. 15 plats préparés
--     ce matin). Vide = vente normale (toutes les lignes existantes).
--     products.available_quantity_set_at : heure de la saisie ; le reste se calcule à partir des
--     ventes et commandes QR passées depuis cette heure (aucun compteur modifié par les ventes).
-- Aucune table existante n'est supprimée, aucune ligne existante n'est modifiée ni supprimée.
-- Aucun calcul de vente, de caisse, de stock ni de PMP ne change.
-- =====================================================================

ALTER TABLE public.categories
    ADD COLUMN IF NOT EXISTS sort_order INT NOT NULL DEFAULT 0;

ALTER TABLE public.products
    ADD COLUMN IF NOT EXISTS is_unavailable BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.products
    ADD COLUMN IF NOT EXISTS available_quantity NUMERIC(14,3) CHECK (available_quantity IS NULL OR available_quantity >= 0);

ALTER TABLE public.products
    ADD COLUMN IF NOT EXISTS available_quantity_set_at TIMESTAMPTZ;
