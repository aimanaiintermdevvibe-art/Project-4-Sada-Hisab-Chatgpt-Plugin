import { pool } from "../db/pool.js";

/**
 * The signed-in Saada Hisaab user a request acts as, read from the database on every request.
 * All tool queries are scoped to `tenantId`; what else the user may see depends on `role` (tools/access.ts).
 */
export interface Caller {
  userId: string;
  username: string;
  fullName: string;
  /** ADMIN sees the whole business; MANAGER and CASHIER see only the records they created. */
  role: "ADMIN" | "MANAGER" | "CASHIER";
  tenantId: string;
  businessName: string;
  /** The user's branch, if any (it always belongs to the user's own business: checked here). */
  branchId: string | null;
  branchName: string | null;
}

export class AuthError extends Error {}

interface UserRow {
  id: string;
  username: string;
  fullName: string;
  role: string;
  tenantId: string;
  branchId: string | null;
  branchName: string | null;
  branchOk: boolean;
  isEnabled: boolean;
  isDeleted: boolean;
  businessName: string;
  tenantEnabled: boolean;
}

/** Looks up a user by login name (sign-in, and the dev shortcut). */
export const resolveCallerByUsername = (username: string) => loadCaller("username", username);

/** Looks up a user by id (the `sub` of an OAuth access token or a POS token). */
export const resolveCallerById = (userId: string) => loadCaller("id", userId);

/**
 * Looks up a user, their tenant and their branch, and checks the account may be used. This identity lookup is
 * the only query that is not tenant-scoped, because it is how the tenant is found.
 */
async function loadCaller(by: "username" | "id", value: string): Promise<Caller> {
  const column = by === "id" ? "u.id" : "u.username"; // one of two fixed strings
  const { rows } = await pool.query<UserRow>(
    `SELECT u.id, u.username, u."fullName", u.role::text AS role, u."tenantId", u."branchId",
            u."isEnabled", u."isDeleted", t."businessName", t."isEnabled" AS "tenantEnabled",
            br.name AS "branchName", (u."branchId" IS NULL OR br.id IS NOT NULL) AS "branchOk"
       FROM "User" u
       JOIN "Tenant" t ON t.id = u."tenantId"
       LEFT JOIN "Branch" br ON br.id = u."branchId" AND br."tenantId" = u."tenantId"
      WHERE ${column} = $1`,
    [value],
  );
  const u = rows[0];
  if (!u || u.isDeleted) throw new AuthError("Unknown Saada Hisaab user.");
  if (!u.isEnabled || !u.tenantEnabled) throw new AuthError("This Saada Hisaab account is disabled.");
  if (u.role !== "ADMIN" && u.role !== "MANAGER" && u.role !== "CASHIER") {
    throw new AuthError("This account type cannot use the ChatGPT app.");
  }
  // A branch that is missing or belongs to another business: refuse rather than guess.
  if (!u.branchOk) throw new AuthError("This account's branch does not belong to its business.");
  return {
    userId: u.id,
    username: u.username,
    fullName: u.fullName,
    role: u.role,
    tenantId: u.tenantId,
    businessName: u.businessName,
    branchId: u.branchId,
    branchName: u.branchName,
  };
}
