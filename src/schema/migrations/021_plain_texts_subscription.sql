-- =====================================================================
-- Migration 021 : textes de l'abonnement en mots simples (lot D, après D5).
--
-- Migration de TEXTES seulement, réversible (rollback_021_plain_texts_subscription.sql) :
--  1. Noms des moyens de paiement de l'abonnement proposés aujourd'hui (les autres ne bougent pas) :
--     Sénégal : Wave, Orange Money, Carte bancaire ; Guinée : Orange Money, Carte bancaire,
--     Virement / Chèque. Aucun moyen ajouté, retiré, activé ou désactivé.
--  2. Compte Wave Sénégal : nom et consigne en mots simples. Le numéro enregistré ne change pas :
--     la consigne le reprend tel qu'il est enregistré (seulement espacé pour la lecture).
--  3. Guinée : compte Orange Money de MyRestoGest (+224 621 05 44 98, donné par le propriétaire
--     de MyRestoGest le 23/12/2026) avec sa consigne, sur le même modèle que Wave.
--  4. Avantages des formules (liste « highlights ») en mots simples. Les noms des formules
--     (écrits dans les CGV et les factures émises), les prix (y compris gnf_monthly et gnf_yearly),
--     les limites et les autres réglages ne changent pas.
-- Chaque texte n'est remplacé que s'il est encore exactement l'ancien : un texte déjà modifié
-- depuis l'espace d'administration est laissé tel quel.
-- Aucun abonnement, paiement, facture ou prix n'est modifié.
-- =====================================================================

-- 1. Noms des moyens de paiement (seulement ceux proposés aujourd'hui)
UPDATE public.saas_country_payment_methods SET method_label = 'Wave'
 WHERE country_code = 'SN' AND method_code = 'wave' AND is_active
   AND method_label = 'Wave Sénégal (Compte +221 78 897 93 42)';
UPDATE public.saas_country_payment_methods SET method_label = 'Orange Money'
 WHERE country_code = 'SN' AND method_code = 'orange_money' AND is_active
   AND method_label = 'Orange Money Sénégal';
UPDATE public.saas_country_payment_methods SET method_label = 'Carte bancaire'
 WHERE country_code = 'SN' AND method_code = 'card_visa_uba' AND is_active
   AND method_label = 'Carte Bancaire UBA / Visa';
UPDATE public.saas_country_payment_methods SET method_label = 'Orange Money'
 WHERE country_code = 'GN' AND method_code = 'orange_money' AND is_active
   AND method_label = 'Orange Money Guinée';
UPDATE public.saas_country_payment_methods SET method_label = 'Carte bancaire'
 WHERE country_code = 'GN' AND method_code = 'card_visa_uba' AND is_active
   AND method_label = 'Carte Bancaire UBA / Visa';
UPDATE public.saas_country_payment_methods SET method_label = 'Virement / Chèque'
 WHERE country_code = 'GN' AND method_code = 'bank_transfer' AND is_active
   AND method_label = 'Virement / Solution Mobile Locale Guinée';

-- 2. Compte Wave Sénégal : nom et consigne (numéro enregistré inchangé)
UPDATE public.saas_reception_accounts
   SET account_label = 'Compte Wave MyRestoGest',
       instructions = 'Envoyez le montant exact en FCFA au '
         || regexp_replace(merchant_number_or_iban, '^\+221\s*(\d{2})\s*(\d{3})\s*(\d{2})\s*(\d{2})$', '+221 \1 \2 \3 \4')
         || ' avec Wave, puis recopiez le numéro de la transaction reçu par SMS. MyRestoGest vérifie votre paiement, puis active votre abonnement.',
       updated_at = NOW()
 WHERE country_code = 'SN' AND method_code = 'wave' AND provider_code = 'wave'
   AND account_label = 'Compte Marchand Wave Sénégal — RestoGest'
   AND instructions = 'Envoyez le montant exact en XOF sur le compte Wave +221 78 897 93 42 puis saisissez votre référence de transaction. Activation après vérification manuelle par le Super-Administrateur.';

-- 3. Guinée : compte Orange Money de MyRestoGest
INSERT INTO public.saas_reception_accounts (
    country_code, provider_code, method_code, account_label,
    merchant_number_or_iban, currency_code, usage_scope, verification_status, instructions, is_active
)
VALUES (
    'GN', 'orange_money', 'orange_money', 'Compte Orange Money MyRestoGest',
    '+224621054498', 'GNF', 'abonnements MyRestoGest', 'manual_verification_required',
    'Envoyez le montant exact en GNF au +224 621 05 44 98 avec Orange Money, puis recopiez le numéro de la transaction reçu par SMS. MyRestoGest vérifie votre paiement, puis active votre abonnement.',
    TRUE
)
ON CONFLICT (country_code, provider_code, merchant_number_or_iban) DO NOTHING;

-- 4. Avantages des formules (liste « highlights » seulement ; prix et réglages gardés)
UPDATE public.subscription_plans
   SET features = jsonb_set(features, '{highlights}', '["Caisse sur écran tactile, sans limite de tickets","Suivi du stock, avec une alerte quand un produit manque","Clôture de caisse à imprimer ou à envoyer","Aide par WhatsApp"]'::jsonb)
 WHERE code = 'ESSENTIEL' AND jsonb_typeof(features) = 'object'
   AND features -> 'highlights' = '["Caisse POS tactile illimitée","Gestion des stocks & alertes ruptures","Rapport Z de caisse exportable","Support standard WhatsApp"]'::jsonb;
UPDATE public.subscription_plans
   SET features = jsonb_set(features, '{highlights}', '["Plan de salle : tables, terrasse, comptoir","Livraison et résumé envoyé sur WhatsApp","Recettes : le stock baisse tout seul à chaque vente, et coût de chaque plat","Paiement par Wave, Orange Money ou carte"]'::jsonb)
 WHERE code = 'PRO' AND jsonb_typeof(features) = 'object'
   AND features -> 'highlights' = '["Plan de salle visuel (Tables, Terrasse, Comptoir)","Livraison & Récap automatique WhatsApp","Fiches recettes anti-coulage & coût PMP","Paiements Wave, Orange Money & Carte"]'::jsonb;
UPDATE public.subscription_plans
   SET features = jsonb_set(features, '{highlights}', '["Caisses et serveurs sans limite","Qui a fait quoi, et contrôle des coûts","Formation de votre équipe sur place ou par vidéo","Aide en priorité, 7 jours sur 7, à Dakar et Conakry"]'::jsonb)
 WHERE code = 'ENTREPRISE' AND jsonb_typeof(features) = 'object'
   AND features -> 'highlights' = '["Postes et serveurs illimités","Journal d''audit bancaire & contrôle coûts","Onboarding équipe sur site / visio","Assistance prioritaire 7j/7 Dakar & Conakry"]'::jsonb;
