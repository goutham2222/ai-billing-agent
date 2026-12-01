/**
 * Normalizes PostgreSQL connection string by handling bracketed passwords
 * and properly encoding special URI characters.
 */
export function normalizeDatabaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      let pw = decodeURIComponent(parsed.password);
      if (pw.startsWith('[') && pw.endsWith(']')) {
        pw = pw.slice(1, -1);
      }
      parsed.password = encodeURIComponent(pw);
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * Derives a READONLY_DATABASE_URL from an ADMIN_DATABASE_URL and a readonly_user password,
 * preserving Supabase's `<user>.<project_ref>` pooler username format if present.
 */
export function deriveReadonlyDatabaseUrl(adminUrl: string, readonlyPassword: string): string {
  const parsed = new URL(normalizeDatabaseUrl(adminUrl));
  const currentUser = decodeURIComponent(parsed.username || 'postgres');
  const dotIdx = currentUser.indexOf('.');
  const readonlyUser =
    dotIdx !== -1 ? `readonly_user${currentUser.slice(dotIdx)}` : 'readonly_user';

  parsed.username = readonlyUser;
  parsed.password = encodeURIComponent(readonlyPassword);
  return parsed.toString();
}
