-- =====================================================================
-- Migration 022 : lien du menu fixe, indépendant des tables (lot 2 suite, avant la livraison 3).
--
-- Jusqu'ici, le « QR du menu » (affiches, flyers, WhatsApp, Facebook) était en cachette le QR de la
-- table « À emporter » (ou, à défaut, de la première table active) : désactiver, supprimer ou régénérer
-- cette table cassait les affiches. Le restaurant reçoit maintenant son propre lien du menu.
--
-- Ajout seulement, réversible (rollback_022_menu_link.sql) : 3 colonnes dans qr_menu_settings.
--  - menu_token            : le lien du menu (unique) ;
--  - menu_token_changed_at : date depuis laquelle ce lien est en service ;
--  - legacy_menu_table_id  : table normale qui servait de QR du menu (cas « Table 01 ») : ses affiches
--                            continuent d'arriver sur cette table, on le montre au restaurateur.
-- Reprise, pour chaque restaurant déjà configuré (ligne qr_menu_settings existante) :
--  1. une table « À emporter » existe (active de préférence, sinon la plus ancienne) : le lien du menu
--     prend EXACTEMENT la valeur de son lien actuel, les affiches déjà imprimées deviennent des affiches
--     du menu et marchent quoi qu'il arrive ensuite à la table ;
--  2. le QR du menu d'aujourd'hui tombe sur une table normale : cette table est notée ;
--  3. sinon : un nouveau lien aléatoire est créé.
-- Les restaurants jamais ouverts (sans ligne qr_menu_settings) ne sont pas touchés : leur lien est créé
-- à la première ouverture, par l'application.
-- Aucune vente, caisse, stock, commande, table, droit ni abonnement n'est modifié.
-- =====================================================================

ALTER TABLE public.qr_menu_settings ADD COLUMN IF NOT EXISTS menu_token VARCHAR(96);
ALTER TABLE public.qr_menu_settings ADD COLUMN IF NOT EXISTS menu_token_changed_at TIMESTAMPTZ;
ALTER TABLE public.qr_menu_settings ADD COLUMN IF NOT EXISTS legacy_menu_table_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS uq_qr_menu_settings_menu_token
    ON public.qr_menu_settings (menu_token)
    WHERE menu_token IS NOT NULL;

-- 1. Lien actuel de la table « À emporter » (même règle de reconnaissance que l'application)
UPDATE public.qr_menu_settings qms
   SET menu_token = t.qr_token,
       menu_token_changed_at = NOW()
  FROM (
        SELECT DISTINCT ON (dt.company_id) dt.company_id, dt.qr_token
          FROM public.dining_tables dt
         WHERE dt.table_type = 'takeaway_qr' OR dt.code = 'EMPORTER'
         ORDER BY dt.company_id, dt.is_active DESC, dt.created_at ASC, dt.ctid ASC
       ) t
 WHERE t.company_id = qms.company_id
   AND qms.menu_token IS NULL;

-- 2. Cas « Table 01 » : le QR du menu d'aujourd'hui (règle de l'application jusqu'à la version 20261250)
--    est celui d'une table normale. Tables créées au même instant (tables par défaut) : la première
--    enregistrée, comme le renvoyait en pratique l'ancienne requête.
UPDATE public.qr_menu_settings qms
   SET legacy_menu_table_id = g.id
  FROM (
        SELECT DISTINCT ON (dt.company_id) dt.company_id, dt.id, dt.table_type, dt.code
          FROM public.dining_tables dt
         WHERE dt.is_active = TRUE
         ORDER BY dt.company_id,
                  (CASE WHEN dt.table_type = 'takeaway_qr' OR dt.code = 'EMPORTER' THEN 0 ELSE 1 END),
                  dt.created_at ASC, dt.ctid ASC
       ) g
 WHERE g.company_id = qms.company_id
   AND NOT (g.table_type = 'takeaway_qr' OR g.code = 'EMPORTER')
   AND qms.legacy_menu_table_id IS NULL;

-- 3. Nouveau lien aléatoire (64 caractères hexadécimaux) pour les autres
UPDATE public.qr_menu_settings
   SET menu_token = replace(gen_random_uuid()::TEXT, '-', '') || replace(gen_random_uuid()::TEXT, '-', ''),
       menu_token_changed_at = NOW()
 WHERE menu_token IS NULL;
