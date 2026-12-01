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
