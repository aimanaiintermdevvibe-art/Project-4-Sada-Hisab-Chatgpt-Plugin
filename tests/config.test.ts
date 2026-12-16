import { describe, expect, it } from "vitest";
import { parseDatabaseUrl } from "../src/config.js";

// DATABASE_URL: one string for the database login (switch databases by changing only this).

describe("DATABASE_URL", () => {
  it("splits a connection string into the database settings (%-encoded password)", () => {
    expect(parseDatabaseUrl("postgresql://sh_mcp_readonly:p%40ss%2Fw%23rd@db.example.com:6543/sadahisab?sslmode=require")).toEqual({
      PG_HOST: "db.example.com",
      PG_PORT: "6543",
      DB_NAME: "sadahisab",
      DB_READONLY_USER: "sh_mcp_readonly",
      DB_READONLY_PASSWORD: "p@ss/w#rd",
      PG_SSL: "require",
    });
  });

  it("keeps a Supabase pooler user name and maps verify-full to verify", () => {
    const s = parseDatabaseUrl("postgres://sh_mcp_readonly.abcdef:pw@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=verify-full");
    expect(s.DB_READONLY_USER).toBe("sh_mcp_readonly.abcdef");
    expect(s.PG_SSL).toBe("verify");
  });

  it("sslmode disable is kept; prefer leaves PG_SSL as configured; no port means the default", () => {
    expect(parseDatabaseUrl("postgresql://u:p@localhost/db?sslmode=disable").PG_SSL).toBe("disable");
    const s = parseDatabaseUrl("postgresql://u:p@localhost/db?sslmode=prefer");
    expect(s.PG_SSL).toBeUndefined();
    expect(s.PG_PORT).toBeUndefined();
  });

  it("an IPv6 address loses its brackets", () => {
    expect(parseDatabaseUrl("postgresql://u:p@[::1]:5432/db").PG_HOST).toBe("::1");
  });

  it("rejects other databases and broken strings with a clear message", () => {
    expect(() => parseDatabaseUrl("mysql://u:p@host/db")).toThrow(/postgresql:\/\//);
    expect(() => parseDatabaseUrl("not a connection string")).toThrow(/not a valid connection string/);
  });
});
