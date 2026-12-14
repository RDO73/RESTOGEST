/**
 * Étape 3 (E1) — masquage des données sensibles à la LECTURE du journal.
 *
 * Même règle que la fonction SQL public.app_audit_is_sensitive_key (migration 016), qui retire ces
 * clés à l'ÉCRITURE. Les anciennes lignes du journal (immuable, jamais réécrit) peuvent encore les
 * contenir : toute lecture du journal passe donc aussi par redactAuditValue.
 */
const EXPLICIT_KEYS = new Set([
  'pin_hash',
  'password_hash',
  'token_hash',
  'qr_token',
  'tracking_token',
  'hmac_secret',
  'proof_hash',
  'proofhash',
  'gateway_response',
  'gateway_transaction_id',
  'authorization',
  'token',
  'secret',
  'password',
]);
const SUFFIX = /(hash|token|secret)$/;
const CONTAINS = /(password|passwd|api_key|apikey|gateway_response|private_key|privatekey)/;

export function isSensitiveAuditKey(key: string): boolean {
  const k = String(key || '').toLowerCase();
  return EXPLICIT_KEYS.has(k) || SUFFIX.test(k) || CONTAINS.test(k);
}

export function redactAuditValue<T = unknown>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactAuditValue(v)) as unknown as T;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveAuditKey(k)) continue;
    clean[k] = redactAuditValue(v);
  }
  return clean as T;
}
