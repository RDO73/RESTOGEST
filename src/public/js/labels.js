// =====================================================================
// Table de traduction unique : noms de champs et valeurs techniques → français simple.
// Utilisée partout où un détail brut peut s'afficher (Historique, Abonnement, statuts).
// =====================================================================

/** Noms de champs (clés des détails enregistrés) */
export const FIELD_LABELS = {
  status: 'Statut',
  reason: 'Motif',
  role: 'Poste',
  roleName: 'Poste',
  role_name: 'Poste',
  roleCode: 'Poste',
  role_code: 'Poste',
  is_primary: 'Poste principal',
  name: 'Nom',
  full_name: 'Nom',
  fullName: 'Nom',
  email: 'E-mail',
  phone: 'Téléphone',
  whatsapp_phone: 'WhatsApp',
  description: 'Description',
  notes: 'Notes',
  reference: 'Référence',
  code: 'Code',
  // Ventes et paiements
  subtotal: 'Sous-total',
  tax_amount: 'Taxes',
  discount_amount: 'Remise',
  total_amount: 'Montant total',
  amount: 'Montant',
  change_amount: 'Monnaie rendue',
  tendered_amount: 'Montant reçu',
  payment_method: 'Moyen de paiement',
  unit_price: 'Prix unitaire',
  quantity: 'Quantité',
  // Catalogue et stock
  selling_price: 'Prix de vente',
  sellingPrice: 'Prix de vente',
  cost_price: 'Coût unitaire',
  costPrice: 'Coût unitaire',
  unit_cost: 'Coût unitaire',
  unit: 'Unité',
  product_type: 'Type de produit',
  inventory_tracking: 'Suivi du stock',
  min_stock_alert: "Seuil d'alerte",
  quantity_delta: 'Quantité',
  movement_type: 'Mouvement',
  output_quantity: 'Portions',
  dish: 'Plat',
  ingredients: 'Ingrédients',
  steps: 'Étapes',
  invoice_number: 'Ticket',
  // Caisse
  opening_amount: 'Fond de caisse',
  closing_amount: 'Montant de clôture',
  expected_closing_amount: 'Montant attendu',
  actual_closing_amount: 'Montant compté',
  difference_amount: 'Écart',
  // Tables
  seats: 'Places',
  zone: 'Zone',
  table_type: 'Type de table',
  // Abonnement
  plan_code: 'Formule',
  plan_name: 'Formule',
  billing_period: 'Période',
  billing_cycle: 'Période',
  currency: 'Devise',
  country: 'Pays',
  // Équipe et accès
  self: 'Son propre compte',
  establishments: 'Établissements',
  permissions: 'Droits',
  grant: 'Droits ajoutés',
  deny: 'Droits retirés',
  max_discount_pct: 'Plafond de remise (%)',
  maxDiscountPct: 'Plafond de remise (%)',
  is_active: 'Actif',
  scope: 'Portée',
  count: 'Nombre',
  wasTemporary: 'Mot de passe provisoire',
  // Lot C
  category: 'Catégorie',
  stock_rule: 'Si le stock manque',
};

/** Valeurs techniques (statuts, périodes, types) */
export const VALUE_LABELS = {
  // Statuts
  open: 'Ouverte',
  closed: 'Clôturée',
  pending: 'En attente',
  pending_payment: 'Paiement en attente',
  completed: 'Validée',
  cancelled: 'Annulée',
  ordered: 'Commandée',
  received: 'Réceptionnée',
  draft: 'Brouillon',
  confirmed: 'Confirmé',
  rejected: 'Refusé',
  refunded: 'Remboursé',
  abandoned: 'Abandonné',
  trial: 'Essai gratuit',
  active: 'Actif',
  past_due: 'Impayé',
  expired: 'Expiré',
  suspended: 'Suspendu',
  // Périodes d'abonnement
  monthly: 'Mensuel',
  quarterly: 'Trimestriel',
  semiannual: 'Semestriel',
  yearly: 'Annuel',
  // Produits
  raw_material: 'Matière première',
  semi_finished: 'Préparation intermédiaire',
  finished_good: 'Produit à vendre',
  service: 'Service',
  direct: 'Stock direct',
  recipe_on_sale: 'Par fiche recette',
  none: 'Sans suivi',
  // Paiement
  cash: 'Espèces',
  card: 'Carte bancaire',
  mobile_money: 'Mobile Money',
  transfer: 'Virement',
  check: 'Chèque',
  // Portée
  establishment: 'Établissement',
  organization: 'Organisation',
};

/** Nom de champ en français ; à défaut, la clé rendue lisible (« some_key » → « Some key »), jamais brute. */
export function fieldLabel(key) {
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  const words = String(key ?? '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : '';
}

/** Valeur technique en français (statut, période…), sinon la valeur telle quelle. */
export function valueLabel(value) {
  if (typeof value === 'string' && Object.prototype.hasOwnProperty.call(VALUE_LABELS, value)) return VALUE_LABELS[value];
  return value;
}
