// Base chargée à la demande : importer ce module ne doit pas ouvrir de connexion.

/**
 * Messages des règles métier de la base (RAISE EXCEPTION) reformulés en français simple,
 * sans identifiant technique : chaque UUID de produit est remplacé par le nom du produit.
 * Lecture seule ; aucun calcul ni aucune règle n'est modifié, seul le texte affiché change.
 */

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const STATUS_LABELS: Record<string, string> = {
  draft: 'brouillon',
  pending: 'en attente',
  ordered: 'commandée',
  received: 'réceptionnée',
  partially_received: 'partiellement réceptionnée',
  completed: 'terminée',
  paid: 'payée',
  cancelled: 'annulée',
  canceled: 'annulée',
  refunded: 'remboursée',
  partially_refunded: 'partiellement remboursée',
  closed: 'clôturée',
};

function statusLabel(raw: string): string {
  const key = String(raw || '').trim().toLowerCase();
  return STATUS_LABELS[key] || 'dans un état qui ne le permet pas';
}

type Names = Map<string, string>;

function nameOf(names: Names, id: string, fallback = 'ce produit'): string {
  const n = names.get(id.toLowerCase());
  return n ? `« ${n} »` : fallback;
}

/** Règles de reformulation : `test` sur le message brut de la base, `render` avec les noms trouvés. */
const RULES: Array<{ test: RegExp; render: (m: RegExpMatchArray, names: Names) => string }> = [
  {
    test: /Stock insuffisant pour le produit\s+(\S+)\s+\(aucun stock initial\)/i,
    render: (m, n) => `Stock insuffisant pour ${nameOf(n, m[1])} : aucun stock n’est enregistré pour ce produit.`,
  },
  {
    test: /Stock insuffisant pour le produit\s+(\S+)/i,
    render: (m, n) => `Stock insuffisant pour ${nameOf(n, m[1])} : la quantité demandée dépasse le stock disponible.`,
  },
  {
    test: /suivi de stock est désactivé \(none\) pour le produit\s+(\S+)/i,
    render: (m, n) => `Le suivi de stock est désactivé pour ${nameOf(n, m[1])} : aucun mouvement de stock n’est possible pour ce produit.`,
  },
  {
    test: /Produit\s+(\S+)\s+introuvable pour mouvement de stock/i,
    render: () => 'Ce produit est introuvable : le mouvement de stock n’a pas été enregistré.',
  },
  {
    test: /Fiche technique active manquante pour le produit\s+(\S+)/i,
    render: (m, n) => `Aucune fiche recette active pour ${nameOf(n, m[1])} : créez ou réactivez sa recette avant de le vendre.`,
  },
  {
    test: /ne peut être son propre ingrédient/i,
    render: () => 'Un plat ne peut pas être son propre ingrédient.',
  },
  {
    test: /Cycle de recette interdit détecté ! Parcours : (.*)$/i,
    render: (m, n) => {
      const ids = (m[1].match(UUID_RE) || []) as string[];
      const chain = ids.map((id) => plainName(n, id)).filter(Boolean);
      return chain.length >= 2
        ? `Cette recette créerait une boucle (${chain.join(' → ')}) : un ingrédient ne peut pas contenir le plat lui-même.`
        : 'Cette recette créerait une boucle : un ingrédient ne peut pas contenir le plat lui-même.';
    },
  },
  {
    test: /Modification interdite : la vente\s+\S+\s+est clôturée/i,
    render: () => 'Modification impossible : cette vente est déjà clôturée.',
  },
  {
    test: /Modification interdite : l'achat\s+\S+\s+est clôturé \(statut: ([^)]*)\)/i,
    render: (m) => `Modification impossible : cet achat est déjà clôturé (${statusLabel(m[1])}).`,
  },
  {
    test: /Transition invalide depuis (draft|pending) vers\s+(\S+)/i,
    render: (m) => `Changement impossible : une commande ${statusLabel(m[1])} ne peut pas passer directement à l’état « ${statusLabel(m[2])} ».`,
  },
  {
    test: /Impossible de retirer un paiement sur une vente\s+(\S+)/i,
    render: (m) => `Impossible de retirer un paiement : cette vente est ${statusLabel(m[1])}.`,
  },
  {
    test: /Une vente ne peut être créée directement au statut\s+(\S+)/i,
    render: (m) => `Une vente ne peut pas être créée directement à l’état « ${statusLabel(m[1])} ».`,
  },
  {
    test: /Un achat ne peut être créé directement au statut\s+(\S+)/i,
    render: (m) => `Un achat ne peut pas être créé directement à l’état « ${statusLabel(m[1])} ».`,
  },
  {
    test: /Type de mouvement manuel non autorisé/i,
    render: () => 'Type de mouvement non autorisé : seuls la perte, l’ajustement et la production sont permis.',
  },
  {
    test: /preuves d'acceptation CGU\/CGV sont strictement immuables|historique des acceptations CGU\/CGV est strictement immuable/i,
    render: () => 'L’historique d’acceptation des conditions ne peut être ni modifié ni supprimé.',
  },
];

function plainName(n: Names, id: string): string {
  return n.get(id.toLowerCase()) || 'un produit';
}

/** Vrai si le message brut de la base fait partie de ceux que l'on reformule. */
export function isRewritableBusinessMessage(raw: string): boolean {
  return RULES.some((r) => r.test.test(raw));
}

/** Reformulation pure (testable) : message brut + noms de produits connus. */
export function rewriteBusinessMessage(raw: string, names: Names = new Map()): string | null {
  for (const rule of RULES) {
    const m = raw.match(rule.test);
    if (m) return rule.render(m, names);
  }
  return null;
}

/** Noms des produits cités dans le message (lecture seule, sous les droits du restaurant connecté). */
async function lookupProductNames(auth: any, raw: string): Promise<Names> {
  const ids = Array.from(new Set((raw.match(UUID_RE) || []).map((s) => s.toLowerCase())));
  const names: Names = new Map();
  if (!ids.length || !auth?.companyId) return names;
  try {
    const { withTenantContext } = await import('../db/tenant-context.js');
    await withTenantContext(auth, async (client) => {
      const r = await client.query(
        'SELECT id::text AS id, name FROM public.products WHERE id = ANY($1::uuid[]) AND company_id = $2',
        [ids, auth.companyId]
      );
      for (const row of r.rows) names.set(String(row.id).toLowerCase(), String(row.name));
    });
  } catch {
    // Nom introuvable : le message reste lisible avec « ce produit ».
  }
  return names;
}

/** Message reformulé sans identifiant technique, ou null si le message n'est pas concerné. */
export async function friendlyBusinessMessage(auth: any, raw: string): Promise<string | null> {
  if (!isRewritableBusinessMessage(raw)) return null;
  const names = await lookupProductNames(auth, raw);
  return rewriteBusinessMessage(raw, names);
}
