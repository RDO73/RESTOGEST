import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Lot 2 du Super-Admin (nettoyage) : l'ancien module « Finances MyRestoGest » de l'application des restaurants
 * est retiré. Aucun profil ne pouvait l'ouvrir (droit __super_admin_only__ détenu par personne) ; le pilotage
 * des paiements se fait sur admin.myrestogest.com.
 */
const read = (p: string) => fs.readFileSync(path.resolve(p), 'utf8');

function listFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, exts));
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out;
}

describe('Ancien module « Finances MyRestoGest » retiré', () => {
  it('aucune trace dans l’application des restaurants', () => {
    const files = listFiles(path.resolve('src/public'), ['.js', '.html', '.css', '.json']);
    expect(files.length).toBeGreaterThan(10);
    const traces = /saas-admin|saasAdmin|SaasFinancesAdmin|__super_admin_only__|Finances MyRestoGest|\/api\/subscriptions\/admin\//;
    const hits = files.filter((f) => traces.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(process.cwd(), f));
    expect(hits).toEqual([]);
  });

  it('le tableau des droits des écrans est identique pour tous les autres écrans', () => {
    const app = read('src/public/js/app.js');
    const block = app.match(/const ROUTE_PERMISSIONS = \{([\s\S]*?)\n\};/);
    expect(block).not.toBeNull();
    const entries = Object.fromEntries(
      Array.from(block![1].matchAll(/^\s*'?([a-z-]+)'?:\s*\[([^\]]*)\],?\s*$/gm)).map((m) => [
        m[1],
        m[2].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean),
      ])
    );
    expect(entries).toEqual({
      overview: ['__owner_only__'],
      finance: ['finance:read'],
      audit: ['audit:read', 'staff:manage'],
      account: [],
      dashboard: ['dashboard:read', 'reports:read'],
      tables: ['tables:read', 'tables:write'],
      'qr-orders': ['qr_orders:read', 'qr_orders:write'],
      pos: ['pos:read', 'pos:write', 'pos:pay'],
      catalog: ['catalog:read', 'catalog:write', 'recipes:read', 'recipes:write'],
      inventory: ['inventory:read', 'inventory:write'],
      purchases: ['purchases:read', 'purchases:write'],
      cash: ['cash:read', 'cash:write', 'expenses:read', 'expenses:write', 'reports:read'],
      customers: ['customers:read', 'customers:write'],
      staff: ['staff:manage'],
      subscription: ['settings:manage', 'subscription:manage'],
    });
  });

  it('les écrans Tables, QR, Cuisine, Abonnement et la facture d’abonnement restent en place', () => {
    const ui = read('src/public/js/qr-and-saas-ui.js');
    for (const name of [
      'renderTablesAndQrModule',
      'bindTablesAndQrModule',
      'renderQrOrdersAndKdsModule',
      'bindQrOrdersAndKdsModule',
      'renderSubscriptionModuleV12',
      'bindSubscriptionModuleV12',
      'printSaasInvoiceModal',
      'printKitchenTicket',
      'printCustomerQrReceipt',
    ]) {
      expect(ui, name).toMatch(new RegExp(`export function ${name}\\(`));
    }
    const app = read('src/public/js/app.js');
    for (const route of ['tables', 'qr-orders', 'subscription']) {
      expect(app, route).toContain(`case '${route}':`);
    }
  });
});
