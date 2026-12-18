import { createApp } from "./app.js";
import { resolveCallerByUsername } from "./auth/caller.js";
import { config } from "./config.js";
import { pool } from "./db/pool.js";

async function main(): Promise<void> {
  // Fail fast if the database is not reachable.
  await pool.query("SELECT 1");
  // The login should be the read-only one (db/sql/readonly-role.sql). Queries run read-only anyway; this is a reminder.
  const { rows } = await pool.query<{ default_transaction_read_only: string }>("SHOW default_transaction_read_only");
  if (rows[0]?.default_transaction_read_only !== "on") {
    console.error(
      `WARNING: the database login "${config.DB_READONLY_USER}" is not read-only. Use the sh_mcp_readonly login (db/sql/readonly-role.sql).`,
    );
  }

  if (config.LOGIN_MODE === "dev") {
    console.error("WARNING: LOGIN_MODE=dev: any Saada Hisaab username + DEV_LOGIN_PASSWORD signs in. Dummy data only.");
  }
  let devShortcut = "off";
  if (config.DEV_ACCESS_KEY && config.DEV_USERNAME) {
    const devUser = await resolveCallerByUsername(config.DEV_USERNAME);
    devShortcut = `on: /mcp/<DEV_ACCESS_KEY> (${config.DEV_ACCESS_KEY.slice(0, 4)}…) acts as "${devUser.username}" of "${devUser.businessName}"`;
    console.error("WARNING: dev shortcut enabled (no sign-in). Remove DEV_ACCESS_KEY to turn it off.");
  }

  const app = createApp();
  // Express 5 calls this callback with an error too (e.g. port already in use).
  const httpServer = app.listen(config.PORT, config.HOST, (error?: Error) => {
    if (error) {
      const inUse = (error as NodeJS.ErrnoException).code === "EADDRINUSE";
      console.error(
        inUse
          ? `Failed to start: port ${config.PORT} is already in use. Stop the other server (or change PORT in .env).`
          : `Failed to start: ${error.message}`,
      );
      process.exit(1);
    }
    console.error(`Saada Hisaab MCP server listening on ${config.HOST}:${config.PORT}`);
    console.error(`  MCP endpoint (OAuth): ${config.PUBLIC_BASE_URL}/mcp`);
    console.error(`  Sign-in: ${config.LOGIN_MODE === "api" ? "Saada Hisaab login API" : "dev password"}`);
    console.error(`  Dev shortcut: ${devShortcut}`);
    console.error(
      `  Chat page: ${
        config.AI
          ? `${config.PUBLIC_BASE_URL}/chat (AI: ${config.AI.provider}, ${[config.AI.model, ...config.AI.fallbackModels].join(" -> ")})`
          : "off (set AI_API_KEY to turn it on)"
      }`,
    );
    console.error(
      `  Chat API for the POS server: ${
        config.AI_SERVICE_SECRET
          ? `on, POST ${config.PUBLIC_BASE_URL}/api/agent/message and /api/agent/message/stream with a Bearer token (kid v1)`
          : "tokens refused (set AI_SERVICE_SECRET)"
      }`,
    );
    console.error(
      `  POS data API: ${
        config.POS_API_URL
          ? `on, ${config.POS_API_URL} (report tools, for questions with an X-POS-Data-Token; the rest use SQL)`
          : "off (set POS_API_URL): every tool uses SQL"
      }`,
    );
    if (config.POS_API_URL?.startsWith("http://") && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(config.POS_API_URL)) {
      console.error("WARNING: POS_API_URL is not https: data tokens and business data travel unencrypted.");
    }
    console.error(
      `  Database: ${config.PG_HOST}/${config.DB_NAME} (ssl: ${config.PG_SSL})${config.DATABASE_URL ? " from DATABASE_URL" : ""}`,
    );
    console.error(`  Allowed hosts: ${config.ALLOWED_HOSTS.join(", ")}`);
  });

  const shutdown = () => {
    httpServer.close(() => void pool.end().finally(() => process.exit(0)));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(`Failed to start: ${(err as Error).message}`);
  process.exit(1);
});
