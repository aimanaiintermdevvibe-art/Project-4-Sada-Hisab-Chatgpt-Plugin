import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { ALL_TOOLS } from "../src/server.js";
import { runReadTool } from "../src/tools/framework.js";
import { connectAs, USER_A, type Session } from "./helpers.js";

// Role-based access, with three users of the same business (Demo Account) in the restored sh_db:
//   admin    ADMIN    sees the whole business
//   cashier  CASHIER  has a branch, created 88 of the business's invoices: sees only those
//   manager  MANAGER  created none: sees nothing of the business's figures
// Ground truth comes straight from the database.

const ALL = { from: "2000-01-01", to: "2100-12-31" };
const ADMIN_ONLY = ["list_accounts", "get_account_ledger", "get_cash_and_bank_balances", "get_trial_balance", "get_profit_and_loss", "get_balance_sheet"];

let admin: Session;
let cashier: Session;
let manager: Session;

async function scalar(sql: string, params: unknown[]): Promise<number> {
  const { rows } = await pool.query<Record<string, unknown>>(sql, params);
  return Number(Object.values(rows[0] ?? {})[0] ?? 0);
}
async function set(sql: string, params: unknown[]): Promise<Set<string>> {
  const { rows } = await pool.query<{ v: string }>(sql, params);
  return new Set(rows.map((r) => r.v));
}
/** Every sales invoice number the tool returns, page by page. */
async function allSalesInvoices(s: Session): Promise<Set<string>> {
  const seen = new Set<string>();
  for (let offset = 0; ; offset += 100) {
    const r = await s.call("list_sales_invoices", { status: "ALL", limit: 100, offset });
    expect(r.isError, r.text).toBe(false);
    for (const inv of r.data.invoices) seen.add(inv.invoiceNumber);
    if (!r.data.hasMore) return seen;
  }
}

beforeAll(async () => {
  [admin, cashier, manager] = [await connectAs(USER_A), await connectAs("cashier"), await connectAs("manager")];
  expect(cashier.caller.tenantId).toBe(admin.caller.tenantId);
  expect(manager.caller.tenantId).toBe(admin.caller.tenantId);
});
afterAll(async () => {
  for (const s of [admin, cashier, manager]) await s.close();
  await pool.end();
});

describe("role and branch come from the database", () => {
  it("each user's role, and the cashier's branch (which belongs to the same business)", async () => {
    expect([admin.caller.role, cashier.caller.role, manager.caller.role]).toEqual(["ADMIN", "CASHIER", "MANAGER"]);
    expect(cashier.caller.branchId).toBeTruthy();
    const branchTenant = await scalar(`SELECT count(*) FROM "Branch" WHERE id = $1 AND "tenantId" = $2`, [cashier.caller.branchId, cashier.caller.tenantId]);
    expect(branchTenant).toBe(1);
    expect(cashier.caller.branchName).toBeTypeOf("string");
  });

  it("the business profile says who is asking and what they may see", async () => {
    const r = (await cashier.call("get_business_profile")).data;
    expect(r.signedInUser).toEqual({ name: cashier.caller.fullName, role: "CASHIER", branch: cashier.caller.branchName });
    expect(r.access).toMatch(/Only the records this user created/);
    expect(r.counts.salesInvoices).toBe(
      await scalar(`SELECT count(*) FROM "Invoice" WHERE "userId" = $1 AND NOT "isDeleted" AND status = 'COMPLETE'`, [cashier.caller.userId]),
    );
    expect(r.dataCoverage.accounting).toBeUndefined();
    expect((await admin.call("get_business_profile")).data.dataCoverage.accounting).toBeDefined();
  });
});

describe("business-wide accounting reports are for admins only", () => {
  it("admins get all 16 questions; other roles do not get the 6 accounting reports", async () => {
    const names = async (s: Session) => (await s.client.listTools()).tools.map((t) => t.name);
    expect(await names(admin)).toHaveLength(16);
    for (const s of [cashier, manager]) {
      const tools = await names(s);
      expect(tools).toHaveLength(10);
      for (const n of ADMIN_ONLY) expect(tools).not.toContain(n);
    }
  });

  it("even when asked directly, an accounting report refuses to run for a non-admin", async () => {
    for (const name of ADMIN_ONLY) {
      const spec = ALL_TOOLS.find((t) => t.name === name)!;
      const r = await runReadTool(spec, cashier.caller, { from: ALL.from, to: ALL.to, as_of: ALL.to, account: "10101", limit: 1 });
      expect(r.isError, name).toBe(true);
      expect((r.content[0] as { text: string }).text).toMatch(/Only an admin/);
    }
    expect((await admin.call("get_profit_and_loss", ALL)).isError).toBe(false);
  });
});

describe("non-admins see only the records they created", () => {
  it("sales invoices: the cashier gets exactly their own; the admin gets the whole business", async () => {
    expect(await allSalesInvoices(cashier)).toEqual(
      await set(`SELECT "invoiceNumber" AS v FROM "Invoice" WHERE "tenantId" = $1 AND "userId" = $2 AND NOT "isDeleted"`, [cashier.caller.tenantId, cashier.caller.userId]),
    );
    expect(await allSalesInvoices(admin)).toEqual(
      await set(`SELECT "invoiceNumber" AS v FROM "Invoice" WHERE "tenantId" = $1 AND NOT "isDeleted"`, [admin.caller.tenantId]),
    );
    const r = await cashier.call("list_sales_invoices", { limit: 1 });
    expect(r.data.scope).toMatch(/Only records created by/);
    expect((await admin.call("list_sales_invoices", { limit: 1 })).data.scope).toBeUndefined();
  });

  it("sales summary totals are the cashier's own sales", async () => {
    const r = await cashier.call("get_sales_summary", { ...ALL, group_by: "month", limit: 100 });
    const own = await scalar(
      `SELECT COALESCE(sum("netAmount"), 0) FROM "Invoice" WHERE "userId" = $1 AND NOT "isDeleted" AND status = 'COMPLETE'`,
      [cashier.caller.userId],
    );
    expect(r.data.totals.netAmount).toBeCloseTo(own, 2);
    const business = (await admin.call("get_sales_summary", { ...ALL, group_by: "month", limit: 100 })).data.totals.netAmount;
    expect(business).toBeGreaterThan(r.data.totals.netAmount);
  });

  it("the cashier can open their own invoice but not one someone else created", async () => {
    const mine = [...(await set(`SELECT "invoiceNumber" AS v FROM "Invoice" WHERE "userId" = $1 AND NOT "isDeleted"`, [cashier.caller.userId]))][0]!;
    const other = [...(await set(`SELECT "invoiceNumber" AS v FROM "Invoice" WHERE "tenantId" = $1 AND "userId" <> $2 AND NOT "isDeleted"`, [cashier.caller.tenantId, cashier.caller.userId]))][0]!;
    expect((await cashier.call("get_sales_invoice", { invoice_number: mine })).isError).toBe(false);
    const refused = await cashier.call("get_sales_invoice", { invoice_number: other });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/among the invoices you created/);
    expect((await admin.call("get_sales_invoice", { invoice_number: other })).isError).toBe(false);
  });

  it("customer totals and amounts owed come only from the cashier's own invoices", async () => {
    const r = await cashier.call("search_parties", { kind: "customer", limit: 100 });
    const sum = r.data.customers.reduce((t: number, c: { totalSales: number }) => t + Number(c.totalSales), 0);
    const own = await scalar(
      `SELECT COALESCE(sum("netAmount"), 0) FROM "Invoice" WHERE "userId" = $1 AND "buyerId" IS NOT NULL AND NOT "isDeleted" AND status = 'COMPLETE'`,
      [cashier.caller.userId],
    );
    expect(sum).toBeCloseTo(own, 2);

    const owed = await cashier.call("get_outstanding_invoices", { kind: "sales", limit: 200 });
    const ownNumbers = await set(`SELECT "invoiceNumber" AS v FROM "Invoice" WHERE "userId" = $1`, [cashier.caller.userId]);
    for (const inv of owed.data.invoices) expect(ownNumbers.has(inv.invoiceNumber)).toBe(true);
  });

  it("expenses and purchases: only the user's own", async () => {
    const own = await set(`SELECT "expenseNo" AS v FROM "Expense" WHERE "userId" = $1`, [cashier.caller.userId]);
    const r = await cashier.call("list_expenses", ALL);
    expect(new Set(r.data.expenses.map((e: { expenseNo: string }) => e.expenseNo))).toEqual(own);
    const bills = await cashier.call("list_purchase_invoices", { status: "ALL", limit: 100 });
    expect(bills.data.totals.invoices).toBe(await scalar(`SELECT count(*) FROM "PurchaseInvoice" WHERE "userId" = $1 AND NOT "isDeleted"`, [cashier.caller.userId]));
  });

  it("a manager who created nothing sees no business figures", async () => {
    expect((await manager.call("get_sales_summary", { ...ALL })).data.totals.invoices).toBe(0);
    expect((await manager.call("list_sales_invoices", { status: "ALL" })).data.totals.invoices).toBe(0);
  });

  it("products and stock are the same for everyone", async () => {
    const a = (await admin.call("search_products", { include_disabled: true, limit: 100 })).data;
    const c = (await cashier.call("search_products", { include_disabled: true, limit: 100 })).data;
    expect(c.totalMatching).toBe(a.totalMatching);
  });
});
