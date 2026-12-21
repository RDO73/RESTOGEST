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
  cost_price: 'PMP',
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
  // Lot D
  availability: 'Disponibilité',
  available_quantity: 'Quantité disponible',
  order: 'Ordre',
  color: 'Couleur',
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
  // Source d'une dépense ou d'un paiement d'achat (lot C)
  wave: 'Wave',
  orange_money: 'Orange Money',
  free_money: 'Free Money',
  mtn_momo: 'MTN MoMo',
  bank: 'Banque',
  manager_pocket: 'Poche du gérant',
  unknown: 'Source non renseignée',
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

// =====================================================================
// Moyens de paiement par pays (décision du 20/12/2026), même liste partout :
// POS, encaissement QR, Z (écran, WhatsApp, e-mail, .TXT), tableau de bord, ticket.
// =====================================================================

/** Pays de l'établissement : code enregistré, sinon déduit de la monnaie (GNF → Guinée). */
export function companyCountry(company, currency) {
  const code = String(company?.country_code || '').toUpperCase();
  if (code === 'SN' || code === 'GN') return code;
  return String(currency || company?.currency || '').toUpperCase() === 'GNF' ? 'GN' : 'SN';
}

const CHANNELS = {
  cash: { id: 'cash', apiMethod: 'cash', label: 'Espèces', ref: 'Espèces' },
  wave: { id: 'wave', apiMethod: 'mobile_money', label: 'Wave', ref: 'Wave' },
  orange_money: { id: 'orange_money', apiMethod: 'mobile_money', label: 'Orange Money', ref: 'Orange Money' },
  free_money: { id: 'free_money', apiMethod: 'mobile_money', label: 'Free Money', ref: 'Free Money' },
  mtn_momo: { id: 'mtn_momo', apiMethod: 'mobile_money', label: 'MTN MoMo', ref: 'MTN MoMo' },
  card: { id: 'card', apiMethod: 'card', label: 'Carte bancaire', ref: 'Carte bancaire' },
  transfer: { id: 'transfer', apiMethod: 'transfer', label: 'Virement / Chèque', ref: 'Virement' },
};
const COUNTRY_CHANNELS = {
  SN: ['cash', 'wave', 'orange_money', 'free_money', 'card', 'transfer'],
  GN: ['cash', 'orange_money', 'mtn_momo', 'card', 'transfer'],
};

/** Moyens de paiement proposés à l'encaissement, dans l'ordre, pour le pays. */
export function paymentChannelsFor(country) {
  return (COUNTRY_CHANNELS[country] || COUNTRY_CHANNELS.SN).map((id) => CHANNELS[id]);
}

/** Nom lisible d'un code de moyen (commande QR : wave, mtn_momo…), sinon du paiement enregistré. */
export function paymentCodeLabel(code, reference = '') {
  const named = { wave: 'Wave', orange_money: 'Orange Money', free_money: 'Free Money', mtn_momo: 'MTN MoMo' }[String(code || '')];
  return named || paymentMethodLabel(code, reference);
}

/** Nom lisible d'un paiement enregistré (anciennes ventes comprises : elles gardent leur moyen). */
export function paymentMethodLabel(method, reference = '') {
  if (method === 'mobile_money') {
    const low = String(reference || '').toLowerCase();
    // MTN MoMo d'abord : « momo » contient « om » (ancienne abréviation d'Orange Money).
    if (low.includes('mtn') || low.includes('momo')) return 'MTN MoMo';
    if (low.includes('free')) return 'Free Money';
    if (low.includes('wave')) return 'Wave';
    if (low.includes('orange') || low.includes('om')) return 'Orange Money';
    return 'Mobile Money';
  }
  return (
    { cash: 'Espèces', card: 'Carte bancaire', transfer: 'Virement', check: 'Chèque', other: 'Autre' }[method] || method
  );
}

/**
 * Lignes de la ventilation par moyen de paiement pour le pays : les moyens du pays toujours, ceux d'un
 * autre pays ou « autre mobile money » seulement s'ils ont un montant (anciennes ventes), pour que le
 * total reste juste. `especes` peut valoir null (montant masqué avant clôture).
 */
export function paymentBreakdownRows(pb, country) {
  const p = pb || {};
  const g = country === 'GN' ? 'GN' : 'SN';
  const rows = [
    { key: 'especes', label: 'Espèces', value: p.especes === null ? null : Number(p.especes || 0), always: true },
    { key: 'wave', label: 'Wave', value: Number(p.wave || 0), always: g === 'SN' },
    { key: 'orangeMoney', label: 'Orange Money', value: Number(p.orangeMoney || 0), always: true },
    { key: 'freeMoney', label: 'Free Money', value: Number(p.freeMoney || 0), always: g === 'SN' },
    { key: 'mtnMomo', label: 'MTN MoMo', value: Number(p.mtnMomo || 0), always: g === 'GN' },
    { key: 'otherMobileMoney', label: 'Autre mobile money', value: Number(p.otherMobileMoney || 0), always: false },
    { key: 'carteBancaire', label: 'Carte bancaire', value: Number(p.carteBancaire || 0), always: true },
    {
      key: 'virement',
      label: 'Virement / Chèque',
      value: Number(p.virementChequeAutres ?? p.autres ?? 0),
      always: true,
    },
  ];
  return rows.filter((r) => r.always || (r.value !== null && r.value > 0));
}

// =====================================================================
// Lot C, étape 2 : d'où sort l'argent d'une dépense ou d'un paiement d'achat (décision du 19/12/2026).
// Sénégal : Caisse, Wave, Orange Money, Free Money, Banque, Poche du gérant, Autre.
// Guinée  : Caisse, Orange Money, MTN MoMo, Banque, Poche du gérant, Autre.
// =====================================================================
const EXPENSE_SOURCE_LABELS = {
  cash: 'Caisse',
  wave: 'Wave',
  orange_money: 'Orange Money',
  free_money: 'Free Money',
  mtn_momo: 'MTN MoMo',
  bank: 'Banque',
  manager_pocket: 'Poche du gérant',
  other: 'Autre',
  unknown: 'Source non renseignée',
};
const COUNTRY_EXPENSE_SOURCES = {
  SN: ['cash', 'wave', 'orange_money', 'free_money', 'bank', 'manager_pocket', 'other'],
  GN: ['cash', 'orange_money', 'mtn_momo', 'bank', 'manager_pocket', 'other'],
};

/** Sources proposées pour une dépense ou un paiement d'achat, dans l'ordre, pour le pays. */
export function expenseSourcesFor(country) {
  return (COUNTRY_EXPENSE_SOURCES[country] || COUNTRY_EXPENSE_SOURCES.SN).map((id) => ({ id, label: EXPENSE_SOURCE_LABELS[id] }));
}

/** Nom lisible d'une source (anciennes dépenses : « Caisse »). */
export function expenseSourceLabel(code) {
  return EXPENSE_SOURCE_LABELS[String(code || 'cash')] || String(code || '');
}

/** Catégories proposées pour une dépense (on peut toujours en écrire une autre). */
export const EXPENSE_CATEGORY_SUGGESTIONS = [
  'Marché / Ingrédients',
  'Boissons',
  'Gaz / Charbon',
  'Glace',
  'Transport',
  'Électricité',
  'Eau',
  'Emballages',
  'Produits d’entretien',
  'Réparation',
  'Avance sur salaire',
  'Loyer',
];
