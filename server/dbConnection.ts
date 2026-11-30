/**
 * Pin PostgreSQL URI modes that the current pg-connection-string release
 * treats as aliases for verify-full. This avoids a future major-version
 * change silently weakening TLS hostname/certificate verification.
 *
 * Other URI options and non-URI DSNs are left unchanged.
 */
export function normalizePostgresConnectionString(connectionString: string): string {
  if (!/^postgres(?:ql)?:\/\//i.test(connectionString)) return connectionString;

  try {
    const parsed = new URL(connectionString);
    const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
    if (sslMode && ["prefer", "require", "verify-ca"].includes(sslMode)) {
      parsed.searchParams.set("sslmode", "verify-full");
      return parsed.toString();
    }
  } catch {
    // Leave malformed or non-standard values to node-postgres to reject with
    // its normal connection-string validation error.
  }

  return connectionString;
}
