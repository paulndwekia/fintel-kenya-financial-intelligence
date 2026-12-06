const LEGACY_SSL_MODES = new Set(["prefer", "require", "verify-ca"]);

function normalizeKeywordValueDsn(connectionString: string): string {
  let index = 0;
  let output = "";

  while (index < connectionString.length) {
    const whitespaceStart = index;
    while (index < connectionString.length && /\s/.test(connectionString[index])) index += 1;
    output += connectionString.slice(whitespaceStart, index);
    if (index >= connectionString.length) break;

    const tokenStart = index;
    while (index < connectionString.length && !/[\s=]/.test(connectionString[index])) index += 1;
    const key = connectionString.slice(tokenStart, index);

    while (index < connectionString.length && /\s/.test(connectionString[index])) index += 1;
    if (connectionString[index] !== "=") {
      output += connectionString.slice(tokenStart, index);
      continue;
    }

    index += 1;
    while (index < connectionString.length && /\s/.test(connectionString[index])) index += 1;
    const valueStart = index;
    const quote = connectionString[index] === "'" || connectionString[index] === '"'
      ? connectionString[index]
      : null;

    if (quote) {
      index += 1;
      const contentStart = index;
      let escaped = false;
      while (index < connectionString.length) {
        const character = connectionString[index];
        if (escaped) {
          escaped = false;
          index += 1;
          continue;
        }
        if (character === "\\") {
          escaped = true;
          index += 1;
          continue;
        }
        if (character === quote) break;
        index += 1;
      }

      const contentEnd = index;
      const rawValue = connectionString.slice(contentStart, contentEnd).replace(/\\(.)/gs, "$1");
      if (connectionString[index] === quote) index += 1;
      const tokenEnd = index;

      if (key.toLowerCase() === "sslmode" && LEGACY_SSL_MODES.has(rawValue.toLowerCase())) {
        output += connectionString.slice(tokenStart, valueStart) + quote + "verify-full" + quote;
      } else {
        output += connectionString.slice(tokenStart, tokenEnd);
      }
      continue;
    }

    while (index < connectionString.length && !/\s/.test(connectionString[index])) index += 1;
    const rawValue = connectionString.slice(valueStart, index);
    if (key.toLowerCase() === "sslmode" && LEGACY_SSL_MODES.has(rawValue.toLowerCase())) {
      output += connectionString.slice(tokenStart, valueStart) + "verify-full";
    } else {
      output += connectionString.slice(tokenStart, index);
    }
  }

  return output;
}

/**
 * Pin legacy PostgreSQL SSL modes to verify-full for both URI and libpq
 * keyword/value connection strings. Other options and explicit modes are
 * preserved without exposing or logging connection-string contents.
 */
export function normalizePostgresConnectionString(connectionString: string): string {
  if (/^postgres(?:ql)?:\/\//i.test(connectionString)) {
    try {
      const parsed = new URL(connectionString);
      const sslModeKey = [...parsed.searchParams.keys()].find((key) => key.toLowerCase() === "sslmode");
      if (sslModeKey) {
        const sslMode = parsed.searchParams.get(sslModeKey)?.toLowerCase();
        if (sslMode && LEGACY_SSL_MODES.has(sslMode)) {
          parsed.searchParams.set(sslModeKey, "verify-full");
          return parsed.toString();
        }
      }
      return connectionString;
    } catch {
      // Leave malformed or non-standard URI values to node-postgres to reject.
      return connectionString;
    }
  }

  return normalizeKeywordValueDsn(connectionString);
}
