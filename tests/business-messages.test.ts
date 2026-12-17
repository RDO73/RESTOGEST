import { describe, expect, it } from 'vitest';
import { rewriteBusinessMessage } from '../src/middlewares/business-messages.js';

const A = '11111111-2222-4333-8444-555555555555';
const B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const names = new Map([[A, 'Farine'], [B, 'Pâte feuilletée']]);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/i;

describe('messages des règles métier sans identifiant technique', () => {
  it('stock insuffisant : nom du produit à la place de l’identifiant', () => {
    const msg = rewriteBusinessMessage(`Stock insuffisant pour le produit ${A}`, names)!;
    expect(msg).toContain('« Farine »');
    expect(msg).not.toMatch(UUID);
    const none = rewriteBusinessMessage(`Stock insuffisant pour le produit ${A} (aucun stock initial)`, names)!;
    expect(none).toContain('aucun stock');
    expect(none).not.toMatch(UUID);
  });

  it('nom inconnu : « ce produit », jamais l’identifiant', () => {
    const msg = rewriteBusinessMessage(`Stock insuffisant pour le produit ${A}`)!;
    expect(msg).toContain('ce produit');
    expect(msg).not.toMatch(UUID);
  });

  it('boucle de recette : noms des produits dans l’ordre', () => {
    const msg = rewriteBusinessMessage(`Cycle de recette interdit détecté ! Parcours : ${A} -> ${B} -> ${A}`, names)!;
    expect(msg).toContain('Farine → Pâte feuilletée → Farine');
    expect(msg).not.toMatch(UUID);
  });

  it('autres messages : statuts traduits, aucun identifiant', () => {
    const cases = [
      `Mouvement de stock interdit : le suivi de stock est désactivé (none) pour le produit ${A}`,
      `Produit ${A} introuvable pour mouvement de stock`,
      `Fiche technique active manquante pour le produit ${A}`,
      `Modification interdite : la vente ${A} est clôturée`,
      `Modification interdite : l'achat ${A} est clôturé (statut: received)`,
      'Transition invalide depuis draft vers received',
      'Impossible de retirer un paiement sur une vente completed',
      'Type de mouvement manuel non autorisé (sale) : seuls loss, adjustment et production_in sont permis',
      `Modification interdite : les preuves d'acceptation CGU/CGV sont strictement immuables (id=${A}).`,
    ];
    for (const raw of cases) {
      const msg = rewriteBusinessMessage(raw, names);
      expect(msg, raw).toBeTruthy();
      expect(msg!, raw).not.toMatch(UUID);
      expect(msg!, raw).not.toMatch(/\b(none|received|completed|draft|loss|adjustment|production_in)\b/);
    }
    expect(rewriteBusinessMessage(`Modification interdite : l'achat ${A} est clôturé (statut: received)`)).toContain('réceptionnée');
  });

  it('message non concerné : laissé tel quel (null)', () => {
    expect(rewriteBusinessMessage('Paiement insuffisant : perçu (10) < montant dû (20)')).toBeNull();
  });
});
