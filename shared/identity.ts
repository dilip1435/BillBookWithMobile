// Login identifiers: a username, an email address or an Indian mobile number. Runtime-neutral (server, phone, UI).

export const normalizeEmail = (s: string) => s.trim().toLowerCase();

export const isEmail = (s: string) => s.length <= 254 && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(s.trim());

/** "+91 98765-43210", "09876543210", "919876543210" -> "9876543210"; null when it is not a valid Indian mobile. */
export function normalizeMobile(raw: string): string | null {
  let d = raw.trim().replace(/[\s\-().]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (!/^\d+$/.test(d)) return null;
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

/** Every value a typed login identifier could mean; used to look the account up by username, email or mobile. */
export function identifierKeys(identifier: string) {
  const text = identifier.trim();
  return { username: text, email: isEmail(text) ? normalizeEmail(text) : null, mobile: normalizeMobile(text) };
}

export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  const [host = '', ...rest] = domain.split('.');
  const hide = (s: string) => (s.length <= 1 ? s : `${s[0]}${'*'.repeat(Math.min(s.length - 1, 5))}`);
  return `${hide(local)}@${hide(host)}.${rest.join('.')}`;
}
