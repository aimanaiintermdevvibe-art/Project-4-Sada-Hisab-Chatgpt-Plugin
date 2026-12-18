/**
 * adapter.ts: the TRANSLATOR between the POS and our report tools.
 *
 * The POS answers with its own records: database ids, flags, nested objects, amounts sometimes sent as text.
 * The report tools never see those raw answers: they only get this adapter (PosReports), which
 *   1. calls the POS (data-api.ts, with the question's data token),
 *   2. keeps only the fields the reports use; everything else (internal flags, user and branch ids, references,
 *      fields the POS may add later) is dropped,
 *   3. turns amounts sent as text ("1500.5") into numbers, times into local date-time text ("2026-12-18 14:30"),
 *      and journal codes (S, EXP) into words (Sale, Expense),
 *   4. refuses an answer that does not have the expected shape: the AI is told the data is unavailable, and is
 *      never given half-read figures (the details go into our diary, to fix the adapter).
 * Account ids are kept only to link rows (e.g. the banks under account 10103); forAi() leaves them out.
 */
import { z } from "zod";
import { localDateTimeOf } from "../db/time.js";
import { refTypeLabel } from "../tools/common.js";
import { PosApiError, UNAVAILABLE_MESSAGE, type PosApi } from "./data-api.js";

// ---------- Field rules ----------

/** Text that looks like a number becomes a number ("1500.5" -> 1500.5). */
const toNumber = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v);

/** A headline figure the POS must send (e.g. netProfit): a number or numeric text. Missing = the answer is refused. */
const figure = z.preprocess(toNumber, z.number());
/** A figure that may be missing (null). */
const maybeFigure = z.preprocess((v) => (v === undefined || v === null || v === "" ? null : toNumber(v)), z.number().nullable());
/** A row amount: missing = 0 (an account with no amount has nothing to add). */
const rowAmount = z.preprocess((v) => (v === undefined || v === null || v === "" ? 0 : toNumber(v)), z.number());
/** Text that may be missing (null). */
const maybeText = z.string().nullish().transform((v) => v ?? null);
const side = z.enum(["DEBIT", "CREDIT"]).nullish().transform((v) => v ?? null);

// ---------- Report account rows (profit and loss, balance sheet, trial balance) ----------

const AccountRowSchema = z
  .object({
    id: maybeText,
    parentId: maybeText,
    code: z.string(),
    name: z.string(),
    type: maybeText,
    isLedger: z.boolean().nullish(),
    balance: rowAmount,
    balanceType: side,
  })
  .transform((r) => ({
    /** Only to link rows (e.g. banks under 10103); never shown to the AI. */
    id: r.id,
    parentId: r.parentId,
    code: r.code,
    name: r.name,
    type: r.type,
    /** A group heading: its amount already includes the accounts under it. */
    heading: r.isLedger === false,
    amount: r.balance,
    /** Trial balance only: the side the amount is on. */
    side: r.balanceType,
  }));
export type AccountRow = z.output<typeof AccountRowSchema>;

const rows = z.array(AccountRowSchema).nullish().transform((v) => v ?? []);

const ProfitAndLossSchema = z.object({
  income: rows,
  expenses: rows,
  totalIncome: figure,
  totalExpense: figure,
  /** Negative = a loss. */
  netProfit: figure,
});
export type ProfitAndLoss = z.output<typeof ProfitAndLossSchema>;

const BalanceSheetSchema = z.object({
  assets: rows,
  liabilities: rows,
  equity: rows,
  retainedEarnings: maybeFigure,
  totalAssets: figure,
  totalLiabilities: figure,
  /** Already includes retainedEarnings. */
  totalEquity: figure,
});
export type BalanceSheet = z.output<typeof BalanceSheetSchema>;

const TrialBalanceSchema = z.array(AccountRowSchema);

// ---------- Chart of accounts (GET /account/search) ----------

const AccountSchema = z
  .object({
    id: z.string(),
    code: z.string(),
    name: z.string(),
    type: maybeText,
    nature: side,
    parentId: maybeText,
    isActive: z.boolean().nullish(),
    isLedger: z.boolean().nullish(),
    // Sub-accounts: read one by one below (each with this same schema)
    children: z.array(z.unknown()).nullish(),
  })
  .transform(({ children, ...a }) => ({ ...a, isActive: a.isActive !== false, isLedger: a.isLedger ?? null, children: children ?? [] }));
export type Account = Omit<z.output<typeof AccountSchema>, "children">;

const AccountSearchSchema = z.object({
  accounts: z.array(z.unknown()).nullish().transform((v) => v ?? []),
  pagination: z.object({ total: z.number().nullish() }).nullish(),
});

// ---------- One account's ledger (POST /account/ledger/{id}) ----------

const LedgerEntrySchema = z
  .object({
    date: maybeText,
    refType: maybeText,
    narration: maybeText,
    debit: rowAmount,
    credit: rowAmount,
    balance: maybeFigure,
    branch: maybeText,
    user: maybeText,
  })
  .transform((e) => ({
    date: localDateTimeOf(e.date),
    type: e.refType ? refTypeLabel(e.refType) : null,
    narration: e.narration,
    debit: e.debit,
    credit: e.credit,
    /** The running balance after this line. */
    balance: e.balance,
    branch: e.branch,
    by: e.user,
  }));

const LedgerSchema = z.object({
  accountName: maybeText,
  accountCode: maybeText,
  accountNature: side,
  openingBalance: maybeFigure,
  entries: z.array(LedgerEntrySchema).nullish().transform((v) => v ?? []),
  /** Both include the opening balance (isOpeningBalance: true). */
  totalDebit: maybeFigure,
  totalCredit: maybeFigure,
  closingBalance: figure,
});
export type Ledger = z.output<typeof LedgerSchema>;

// ---------- Reading an answer ----------

/** The clean data from a raw POS answer, or "data unavailable" when its shape is not the expected one. */
function clean<S extends z.ZodType>(schema: S, raw: unknown, what: string): z.output<S> {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const where = result.error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "(answer)"}: ${i.message}`)
    .join("; ");
  throw new PosApiError(UNAVAILABLE_MESSAGE, 200, `unexpected ${what} answer: ${where}`);
}

/**
 * The POS reports, cleaned. The only way the report tools reach the POS: they never get the raw answers.
 * One per question, around that question's data token (data-api.ts).
 */
export class PosReports {
  constructor(private readonly pos: PosApi) {}

  /** True once the POS refused the data token (401): every later call stops too. */
  get expired(): boolean {
    return this.pos.expired;
  }

  /** POST /report/profit-loss: income and expense rows, and the POS's own totals. */
  async profitAndLoss(from: string, to: string): Promise<ProfitAndLoss> {
    return clean(ProfitAndLossSchema, await this.pos.post("/report/profit-loss", { dateFrom: from, dateTo: to }), "profit and loss");
  }

  /** POST /report/balance-sheet: as of the end of `date`. */
  async balanceSheet(date: string): Promise<BalanceSheet> {
    return clean(BalanceSheetSchema, await this.pos.post("/report/balance-sheet", { date }), "balance sheet");
  }

  /** POST /report/trial-balance: accounts with a balance, plus their parent headings. */
  async trialBalance(date: string): Promise<AccountRow[]> {
    return clean(TrialBalanceSchema, await this.pos.post("/report/trial-balance", { date }), "trial balance");
  }

  /** GET /account/search: matching accounts (no balances), sub-accounts included, each once, by code. */
  async accounts(search: string | undefined, limit: number): Promise<{ accounts: Account[]; total: number | null }> {
    const answer = clean(AccountSearchSchema, await this.pos.get("/account/search", { search, limit }), "account search");
    const seen = new Map<string, Account>();
    const walk = (list: unknown[]) => {
      for (const item of list) {
        const { children, ...account } = clean(AccountSchema, item, "account search");
        if (seen.has(account.id)) continue;
        seen.set(account.id, account);
        walk(children);
      }
    };
    walk(answer.accounts);
    return { accounts: [...seen.values()].sort((a, b) => a.code.localeCompare(b.code)), total: answer.pagination?.total ?? null };
  }

  /** POST /account/ledger/{id}, with the opening balance, so running and closing balances cover everything before. */
  async ledger(accountId: string, from: string, to: string): Promise<Ledger> {
    const raw = await this.pos.post(`/account/ledger/${encodeURIComponent(accountId)}`, { dateFrom: from, dateTo: to, isOpeningBalance: true });
    return clean(LedgerSchema, raw, "ledger");
  }
}

// ---------- What the AI sees ----------

/** Report rows as the AI sees them: code, name, amount, and heading: true for group headings. Empty rows left out. */
export const forAi = (list: AccountRow[]) =>
  list.filter((r) => r.amount !== 0).map((r) => ({ code: r.code, name: r.name, amount: r.amount, ...(r.heading ? { heading: true } : {}) }));

/** A trial balance row as a signed amount on the DEBIT side (a credit balance is negative). */
export const debitSide = (r: AccountRow): number => (r.side === "CREDIT" ? -r.amount : r.amount);

export const POS_BASIS = "From the Saada Hisaab POS reports: the same figures as the reports in the POS app.";
