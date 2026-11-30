import { describe, expect, it } from "vitest";
import { normalizePostgresConnectionString } from "./dbConnection";

describe("PostgreSQL connection-string TLS mode", () => {
  it.each(["prefer", "require", "verify-ca"])("pins legacy sslmode=%s to verify-full", (sslMode) => {
    const input = \`postgresql://app:placeholder@ep-example.neon.tech/fintel?sslmode=\${sslMode}&channel_binding=require\`;
    const normalized = new URL(normalizePostgresConnectionString(input));

    expect(normalized.searchParams.get("sslmode")).toBe("verify-full");
    expect(normalized.searchParams.get("channel_binding")).toBe("require");
    expect(normalized.hostname).toBe("ep-example.neon.tech");
    expect(normalized.pathname).toBe("/fintel");
  });

  it.each(["verify-full", "disable"])("preserves explicit sslmode=%s", (sslMode) => {
    const input = \`postgres://app:placeholder@localhost/fintel?sslmode=\${sslMode}\`;
    expect(normalizePostgresConnectionString(input)).toBe(input);
  });

  it("leaves URIs without sslmode unchanged", () => {
    const input = "postgres://app:placeholder@localhost/fintel";
    expect(normalizePostgresConnectionString(input)).toBe(input);
  });

  it("leaves keyword/value DSNs unchanged", () => {
    const input = "host=localhost dbname=fintel user=app sslmode=require";
    expect(normalizePostgresConnectionString(input)).toBe(input);
  });
});
