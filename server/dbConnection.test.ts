import { describe, expect, it } from "vitest";
import { normalizePostgresConnectionString } from "./dbConnection";

describe("PostgreSQL connection-string TLS mode", () => {
  it.each(["prefer", "require", "verify-ca"])("pins URI sslmode=%s to verify-full", (sslMode) => {
    const input = "postgresql://app:placeholder@ep-example.neon.tech/fintel?sslmode=" + sslMode + "&channel_binding=require";
    const normalized = new URL(normalizePostgresConnectionString(input));

    expect(normalized.searchParams.get("sslmode")).toBe("verify-full");
    expect(normalized.searchParams.get("channel_binding")).toBe("require");
    expect(normalized.hostname).toBe("ep-example.neon.tech");
    expect(normalized.pathname).toBe("/fintel");
  });

  it.each(["verify-full", "disable"])("preserves explicit URI sslmode=%s", (sslMode) => {
    const input = "postgres://app:placeholder@localhost/fintel?sslmode=" + sslMode;
    expect(normalizePostgresConnectionString(input)).toBe(input);
  });

  it("leaves URIs without sslmode unchanged", () => {
    const input = "postgres://app:placeholder@localhost/fintel";
    expect(normalizePostgresConnectionString(input)).toBe(input);
  });

  it.each(["prefer", "require", "verify-ca"])("pins keyword sslmode=%s to verify-full", (sslMode) => {
    const input = "host=localhost dbname=fintel user=app sslmode=" + sslMode;
    expect(normalizePostgresConnectionString(input)).toBe(
      "host=localhost dbname=fintel user=app sslmode=verify-full"
    );
  });

  it("normalizes quoted and case-insensitive keyword SSL modes", () => {
    const input = "host=localhost dbname=fintel SSLMODE = 'REQUIRE'";
    expect(normalizePostgresConnectionString(input)).toBe(
      "host=localhost dbname=fintel SSLMODE = 'verify-full'"
    );
  });

  it("does not rewrite sslmode text inside another quoted keyword value", () => {
    const input = "host=localhost password='keep sslmode=require as text' sslmode=verify-full";
    expect(normalizePostgresConnectionString(input)).toBe(input);
  });

  it("preserves explicit keyword sslmode values", () => {
    const input = "host=localhost dbname=fintel user=app sslmode=verify-full";
    expect(normalizePostgresConnectionString(input)).toBe(input);
  });

  it("leaves keyword DSNs without sslmode unchanged", () => {
    const input = "host=localhost dbname=fintel user=app";
    expect(normalizePostgresConnectionString(input)).toBe(input);
  });
});
