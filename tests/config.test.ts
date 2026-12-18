import { execFileSync } from "node:child_process";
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

// Settings exactly as they come from a .env file: the server is started in a separate process with these values.

function loadSettings(values: Record<string, string>): { PG_SSL: string; PORT: number; POS_API_URL?: string } {
  const out = execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      "import('./src/config.ts').then(({ config }) => console.log(JSON.stringify({ PG_SSL: config.PG_SSL, PORT: config.PORT, POS_API_URL: config.POS_API_URL })))",
    ],
    { env: { ...process.env, ENV_FILE: "__none__", ...values }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

describe("settings from .env", () => {
  it("an empty value (KEY=) means the default", () => {
    expect(loadSettings({ PG_SSL: "", PORT: "" })).toEqual({ PG_SSL: "disable", PORT: 3000 });
  });

  it("PG_SSL ignores case, spaces and Windows line ends, and accepts true/false and verify-full", () => {
    expect(loadSettings({ PG_SSL: " Require\r" }).PG_SSL).toBe("require");
    expect(loadSettings({ PG_SSL: "true" }).PG_SSL).toBe("require");
    expect(loadSettings({ PG_SSL: "false" }).PG_SSL).toBe("disable");
    expect(loadSettings({ PG_SSL: "verify-full", PG_SSL_CA_FILE: "ca.pem" }).PG_SSL).toBe("verify");
  });

  it("an unknown PG_SSL stops the server with a clear message", () => {
    let message = "";
    try {
      loadSettings({ PG_SSL: "prefer" });
    } catch (err) {
      message = String((err as { stderr?: string }).stderr);
    }
    expect(message).toContain("PG_SSL: use disable, require or verify");
  });

  it("POS_API_URL: empty = off (SQL); a trailing slash is removed; only http(s) addresses", () => {
    expect(loadSettings({ POS_API_URL: "" }).POS_API_URL).toBeUndefined();
    expect(loadSettings({ POS_API_URL: "https://pos.example.com/api/ai/data/" }).POS_API_URL).toBe("https://pos.example.com/api/ai/data");
    let message = "";
    try {
      loadSettings({ POS_API_URL: "ftp://pos.example.com/api/ai/data" });
    } catch (err) {
      message = String((err as { stderr?: string }).stderr);
    }
    expect(message).toContain("POS_API_URL: must start with http:// or https://");
  });
});
