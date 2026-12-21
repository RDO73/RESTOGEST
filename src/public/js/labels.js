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
  // Lot D (D5) : tous les champs qui peuvent apparaître dans l'Historique, en français simple
  cancel_reason: "Motif d'annulation",
  cancelled_at: 'Annulé le',
  cancelled_by: 'Annulé par',
  suspension_reason: 'Motif de la suspension',
  rejection_reason: 'Motif du refus',
  failure_reason: "Motif de l'échec",
  refund_reason: 'Motif du remboursement',
  revoked_reason: 'Motif du retrait',
  quota_override_reason: 'Motif de la dérogation',
  note: 'Note',
  state: 'État',
  source: 'Origine',
  method: 'Moyen de paiement',
  roles: 'Postes',
  limits: 'Limites',
  overrides: 'Droits personnalisés',
  permission_overrides: 'Droits personnalisés',
  total: 'Total',
  price: 'Prix',
  paid_amount: 'Montant payé',
  gross_amount: 'Montant brut',
  remaining_amount: 'Reste à payer',
  expected_amount: 'Montant attendu',
  actual_amount: 'Montant compté',
  session_amount: 'Montant de la caisse',
  subtotal_amount: 'Sous-total',
  items_subtotal: 'Sous-total des articles',
  discount: 'Remise',
  discount_pct: 'Remise (%)',
  discount_override: 'Remise accordée',
  discount_over_cap: 'Remise au-delà du plafond',
  cap: 'Plafond',
  cap_pct: 'Plafond (%)',
  price_delta: 'Supplément',
  price_delta_snapshot: 'Supplément',
  base_unit_price: 'Prix de base',
  options_unit_price: 'Prix des options',
  options_total: 'Total des options',
  monthly_price: 'Prix mensuel',
  quarterly_price: 'Prix trimestriel',
  semiannual_price: 'Prix semestriel',
  yearly_price: 'Prix annuel',
  local_price: 'Prix local',
  reference_price: 'Prix de référence',
  subscription_price_snapshot: "Prix de l'abonnement",
  last_payment_amount: 'Dernier paiement',
  setup_fee_amount: 'Frais de mise en service',
  provider_fee_amount: "Frais de l'opérateur",
  net_expected_amount: 'Montant net attendu',
  net_settled_amount: 'Montant net versé',
  delivery_fee: 'Frais de livraison',
  delivery_fee_amount: 'Frais de livraison',
  refund_method: 'Moyen de remboursement',
  is_unavailable: 'Indisponible',
  sort_order: 'Ordre',
  inventory_valuation: 'Valeur du stock',
  customer_name: 'Nom du client',
  customer_phone: 'Téléphone du client',
  order_number: 'Numéro de commande',
  receipt_number: 'Numéro de reçu',
  change_due: 'Monnaie rendue',
  total_tax: 'Total des taxes',
  order_type: 'Type de commande',
  table_code: 'Table',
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
  // Lot D (D5) : commandes QR, tables, paiements d'abonnement, mouvements de stock, origine
  accepted: 'Acceptée',
  preparing: 'En préparation',
  ready: 'Prête',
  served: 'Servie',
  bill_requested: 'Addition demandée',
  paid: 'Payée',
  unpaid: 'Non payée',
  partial: 'Payée en partie',
  occupied: 'Occupée',
  inactive: 'Inactif',
  failed: 'Échoué',
  initiated: 'Commencé',
  settled: 'Versé',
  in_transit: 'En cours de versement',
  processing_gateway: 'En cours de traitement',
  recorded_accounting_only: 'Enregistré',
  resolved: 'Résolu',
  sale_reversal: "Retour d'annulation",
  sale_cancellation: 'Annulation de vente',
  dine_in: 'Sur place',
  takeaway: 'À emporter',
  delivery: 'Livraison',
  pastry_shop: 'Pâtisserie',
  trigger: 'Automatique',
  system: 'Automatique',
  other: 'Autre',
};

/** Lot D (D5) : mots anglais d'un nom de champ inconnu, traduits un à un (jamais d'anglais à l'écran). */
const FIELD_WORDS = {
  cancel: 'annulation', cancelled: 'annulé', canceled: 'annulé', reason: 'motif', price: 'prix', amount: 'montant',
  total: 'total', subtotal: 'sous-total', discount: 'remise', paid: 'payé', unpaid: 'non payé', due: 'dû', balance: 'solde',
  cost: 'coût', unit: 'unité', quantity: 'quantité', qty: 'quantité', count: 'nombre', name: 'nom', status: 'statut',
  state: 'état', date: 'date', at: 'le', by: 'par', is: '', has: 'avec', max: 'maximum', min: 'minimum', pct: '(%)',
  percent: '(%)', rate: 'taux', fee: 'frais', fees: 'frais', delivery: 'livraison', tax: 'taxe', net: 'net', gross: 'brut',
  expected: 'attendu', actual: 'compté', opening: 'ouverture', closing: 'clôture', difference: 'écart', method: 'moyen',
  payment: 'paiement', refund: 'remboursement', refunded: 'remboursé', note: 'note', notes: 'notes', type: 'type',
  source: 'origine', reference: 'référence', active: 'actif', primary: 'principal', role: 'poste', roles: 'postes',
  table: 'table', seats: 'places', zone: 'zone', order: 'commande', orders: 'commandes', customer: 'client', phone: 'téléphone',
  email: 'e-mail', address: 'adresse', product: 'produit', products: 'produits', category: 'catégorie', stock: 'stock',
  alert: 'alerte', rule: 'règle', supplier: 'fournisseur', purchase: 'achat', sale: 'vente', sales: 'ventes', ticket: 'ticket',
  invoice: 'ticket', number: 'numéro', code: 'code', plan: 'formule', period: 'période', billing: 'facturation', currency: 'devise',
  country: 'pays', local: 'local', base: 'de base', options: 'options', option: 'option', snapshot: '', override: 'dérogation',
  overrides: 'dérogations', permissions: 'droits', permission: 'droit', limits: 'limites', cap: 'plafond', setup: 'mise en service',
  provider: 'opérateur', settled: 'versé', last: 'dernier', remaining: 'reste', session: 'session', cash: 'espèces',
  available: 'disponible', unavailable: 'indisponible', sort: 'ordre', color: 'couleur', description: 'description',
  rejection: 'refus', failure: 'échec', suspension: 'suspension', revoked: 'retiré', quota: 'quota', items: 'articles',
  item: 'article', label: 'nom', value: 'valeur', values: 'valeurs', group: 'groupe', required: 'obligatoire',
  temporary: 'provisoire', was: '', self: 'soi', scope: 'portée', expires: 'expire', expired: 'expiré', start: 'début',
  end: 'fin', starts: 'début', ends: 'fin', created: 'créé', updated: 'modifié', deleted: 'supprimé', user: 'utilisateur',
  full: 'complet', first: 'premier', photo: 'photo', image: 'photo', url: 'lien', output: 'portions', dish: 'plat',
  steps: 'étapes', ingredients: 'ingrédients', tracking: 'suivi', inventory: 'stock', valuation: 'valeur', delta: 'écart',
  change: 'monnaie', tendered: 'reçu', sellable: 'à vendre', visible: 'visible', menu: 'menu', qr: 'QR', pin: 'PIN',
};

/** Nom de champ en français ; à défaut, ses mots traduits un à un (« cancel_reason » → « Motif annulation »), jamais en anglais. */
export function fieldLabel(key) {
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  const snake = String(key ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  if (FIELD_LABELS[snake]) return FIELD_LABELS[snake];
  const parts = snake.split(/[_\s]+/).filter(Boolean);
  // Ordre français : « cancel reason » → « motif annulation » (le mot principal anglais est à la fin).
  const words = parts.map((w) => (Object.prototype.hasOwnProperty.call(FIELD_WORDS, w) ? FIELD_WORDS[w] : w)).filter(Boolean);
  if (words.length > 1 && /^(motif|prix|montant|total|nombre|date|statut|frais|remise)$/.test(words[words.length - 1])) {
    words.unshift(words.pop());
  }
  const text = words.join(' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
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
