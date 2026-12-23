-- =====================================================================
-- Rollback Migration 021 : remet les anciens textes de l'abonnement.
--
-- Ordre imposé : revenir D'ABORD au code précédent (il fonctionne sur une base en 021, seuls des
-- textes changent) ; n'exécuter ce script que si la migration elle-même pose problème.
-- Chaque texte n'est remis que s'il est encore exactement le texte de la 021.
-- Le compte Orange Money Guinée ajouté par la 021 est retiré. Aucun abonnement, paiement,
-- facture ou prix n'est touché.
-- =====================================================================

UPDATE public.saas_country_payment_methods SET method_label = 'Wave Sénégal (Compte +221 78 897 93 42)'
 WHERE country_code = 'SN' AND method_code = 'wave' AND method_label = 'Wave';
UPDATE public.saas_country_payment_methods SET method_label = 'Orange Money Sénégal'
 WHERE country_code = 'SN' AND method_code = 'orange_money' AND method_label = 'Orange Money';
UPDATE public.saas_country_payment_methods SET method_label = 'Carte Bancaire UBA / Visa'
 WHERE country_code = 'SN' AND method_code = 'card_visa_uba' AND method_label = 'Carte bancaire';
UPDATE public.saas_country_payment_methods SET method_label = 'Orange Money Guinée'
 WHERE country_code = 'GN' AND method_code = 'orange_money' AND method_label = 'Orange Money';
UPDATE public.saas_country_payment_methods SET method_label = 'Carte Bancaire UBA / Visa'
 WHERE country_code = 'GN' AND method_code = 'card_visa_uba' AND method_label = 'Carte bancaire';
UPDATE public.saas_country_payment_methods SET method_label = 'Virement / Solution Mobile Locale Guinée'
 WHERE country_code = 'GN' AND method_code = 'bank_transfer' AND method_label = 'Virement / Chèque';

UPDATE public.saas_reception_accounts
   SET account_label = 'Compte Marchand Wave Sénégal — RestoGest',
       instructions = 'Envoyez le montant exact en XOF sur le compte Wave +221 78 897 93 42 puis saisissez votre référence de transaction. Activation après vérification manuelle par le Super-Administrateur.',
       updated_at = NOW()
 WHERE country_code = 'SN' AND method_code = 'wave' AND provider_code = 'wave'
   AND account_label = 'Compte Wave MyRestoGest';

DELETE FROM public.saas_reception_accounts
 WHERE country_code = 'GN' AND provider_code = 'orange_money' AND merchant_number_or_iban = '+224621054498'
   AND account_label = 'Compte Orange Money MyRestoGest';

UPDATE public.subscription_plans
   SET features = jsonb_set(features, '{highlights}', '["Caisse POS tactile illimitée","Gestion des stocks & alertes ruptures","Rapport Z de caisse exportable","Support standard WhatsApp"]'::jsonb)
 WHERE code = 'ESSENTIEL' AND jsonb_typeof(features) = 'object'
   AND features -> 'highlights' = '["Caisse sur écran tactile, sans limite de tickets","Suivi du stock, avec une alerte quand un produit manque","Clôture de caisse à imprimer ou à envoyer","Aide par WhatsApp"]'::jsonb;
UPDATE public.subscription_plans
   SET features = jsonb_set(features, '{highlights}', '["Plan de salle visuel (Tables, Terrasse, Comptoir)","Livraison & Récap automatique WhatsApp","Fiches recettes anti-coulage & coût PMP","Paiements Wave, Orange Money & Carte"]'::jsonb)
 WHERE code = 'PRO' AND jsonb_typeof(features) = 'object'
   AND features -> 'highlights' = '["Plan de salle : tables, terrasse, comptoir","Livraison et résumé envoyé sur WhatsApp","Recettes : le stock baisse tout seul à chaque vente, et coût de chaque plat","Paiement par Wave, Orange Money ou carte"]'::jsonb;
UPDATE public.subscription_plans
   SET features = jsonb_set(features, '{highlights}', '["Postes et serveurs illimités","Journal d''audit bancaire & contrôle coûts","Onboarding équipe sur site / visio","Assistance prioritaire 7j/7 Dakar & Conakry"]'::jsonb)
 WHERE code = 'ENTREPRISE' AND jsonb_typeof(features) = 'object'
   AND features -> 'highlights' = '["Caisses et serveurs sans limite","Qui a fait quoi, et contrôle des coûts","Formation de votre équipe sur place ou par vidéo","Aide en priorité, 7 jours sur 7, à Dakar et Conakry"]'::jsonb;

DELETE FROM public.schema_migrations WHERE filename = '021_plain_texts_subscription.sql';
