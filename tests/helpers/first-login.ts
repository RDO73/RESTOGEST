/**
 * Étape 3 (E2) — un compte créé par le propriétaire ou le gérant reçoit un mot de passe PROVISOIRE :
 * à la première connexion, il doit le changer avant toute autre action.
 *
 * Les suites antérieures à l'étape 3 créent des employés puis les utilisent avec le mot de passe
 * choisi par le test. Ce relais reproduit le parcours réel de première connexion : après une
 * connexion qui signale `mustChangePassword`, l'employé change son mot de passe (vers un mot de
 * passe intermédiaire, puis de nouveau vers celui du test, que les suites réutilisent). La session
 * ouverte reste valide. Le refus avant changement est testé par tests/etape3-espaces-controle.integration.test.ts (MDP).
 */
type ApiFn = (path: string, opts?: { method?: string; token?: string; body?: any; [k: string]: any }) => Promise<{ status: number; body: any }>;

export function withFirstLogin<T extends ApiFn>(raw: T): T {
  const wrapped = async (path: string, opts: any = {}) => {
    const res = await raw(path, opts);
    const password = opts?.body?.password;
    if (path === '/api/auth/login' && res.status === 200 && res.body?.data?.mustChangePassword === true && typeof password === 'string') {
      const token = res.body.data.token;
      const intermediate = `${password}#premiere-connexion`;
      const first = await raw('/api/auth/change-password', {
        method: 'POST',
        token,
        body: { currentPassword: password, newPassword: intermediate, confirmPassword: intermediate },
      });
      const back = await raw('/api/auth/change-password', {
        method: 'POST',
        token,
        body: { currentPassword: intermediate, newPassword: password, confirmPassword: password },
      });
      if (first.status !== 200 || back.status !== 200) {
        throw new Error(`Première connexion impossible : ${first.status} ${JSON.stringify(first.body)} / ${back.status} ${JSON.stringify(back.body)}`);
      }
      res.body.data.mustChangePassword = false;
    }
    return res;
  };
  return wrapped as unknown as T;
}
