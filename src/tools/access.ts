/**
 * access.ts: who may see what, by the user's role (read from the database on every request, auth/caller.ts).
 *
 *   ADMIN              the whole business: every figure, every report
 *   MANAGER, CASHIER   only the records THEY created (sales invoices, returns, purchases, expenses, ...);
 *                      business-wide accounting reports are for admins only (the tool is not offered at all)
 *
 * The rule is applied inside the SQL of every tool (onlyOwn), not left to the AI.
 */
import type { Caller } from "../auth/caller.js";

/** Admins see the whole business; every other role sees only the records they created. */
export const seesWholeBusiness = (caller: Caller): boolean => caller.role === "ADMIN";

/**
 * For non-admins, the SQL condition "<column> = this user" (adds one query parameter); for admins, nothing.
 * `column` is a fixed column name written in the tool, e.g. 'i."userId"'.
 */
export function onlyOwn(caller: Caller, column: string, add: (value: unknown) => string): string[] {
  return seesWholeBusiness(caller) ? [] : [`${column} = ${add(caller.userId)}`];
}

/** Added to tool results for non-admins, so the AI says the figures are the user's own. */
export function scopeNote(caller: Caller): { scope?: string } {
  return seesWholeBusiness(caller)
    ? {}
    : { scope: `Only records created by ${caller.fullName} (${caller.role}). Business-wide figures are for admins only.` };
}

/** How the user's access is described to the AI. */
export function accessSummary(caller: Caller): string {
  const branch = caller.branchName ? ` at the branch "${caller.branchName}"` : "";
  return seesWholeBusiness(caller)
    ? `${caller.fullName} is an ADMIN${branch}: show the whole business's figures.`
    : `${caller.fullName} is a ${caller.role}${branch}: every figure covers only the records ${caller.fullName} created. ` +
        "Business-wide reports (profit and loss, balance sheet, trial balance, ledgers, cash and bank balances, " +
        "account balances) are for admins only: if asked, say so politely and suggest asking an admin.";
}
