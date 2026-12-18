import { todayLocal, yearStartLocal } from "../db/time.js";
import {
  CODES,
  integrityWarning,
  loadAccounts,
  unbalancedEntries,
  type AccountRow,
  type AccountType,
} from "./accounting-data.js";
import { checkRange, currency, fromDate, round2, toDate } from "./common.js";
import { defineTool } from "./framework.js";
import { debitSide, figure, num, POS_BASIS, type PosReportAccount } from "./pos-helpers.js";

const JOURNAL_BASIS =
  "Built from posted journal entries (the accounting books). Invoice-based figures from get_sales_summary " +
  "can differ, e.g. for invoices recorded before accounting postings were enabled.";

const HEADINGS_NOTE =
  "Rows with heading: true are group headings whose amount already includes the accounts listed under them: " +
  "never add them to those accounts.";

/** A POS report's account rows for the AI: accounts with an amount, group headings marked. */
function reportRows(rows: PosReportAccount[] | undefined) {
  return (rows ?? [])
    .filter((r) => (num(r.balance) ?? 0) !== 0)
    .map((r) => ({ code: r.code, name: r.name, amount: num(r.balance), ...(r.isLedger === false ? { heading: true } : {}) }));
}

interface Line {
  code: string;
  name: string;
  amount: number;
}

/** Groups accounts by their second-level heading, keeping accounts with a non-zero amount. */
function grouped(accounts: AccountRow[], amountOf: (a: AccountRow) => number) {
  const groups = new Map<string, Line[]>();
  for (const a of accounts) {
    const amount = round2(amountOf(a));
    if (amount === 0) continue;
    const list = groups.get(a.group) ?? [];
    list.push({ code: a.code, name: a.name, amount });
    groups.set(a.group, list);
  }
  const result = [...groups.entries()].map(([group, lines]) => ({
    group,
    total: round2(lines.reduce((s, l) => s + l.amount, 0)),
    accounts: lines,
  }));
  return { total: round2(result.reduce((s, g) => s + g.total, 0)), groups: result };
}

const ownDebitSide = (a: AccountRow) => a.ownDebit - a.ownCredit;
const ownCreditSide = (a: AccountRow) => a.ownCredit - a.ownDebit;
const ofType = (accounts: AccountRow[], type: AccountType) => accounts.filter((a) => a.type === type);
const isCogs = (a: AccountRow) => a.codePath.includes(CODES.COGS) || /cost of goods|^cogs$/i.test(a.name);

const getTrialBalance = defineTool({
  name: "get_trial_balance",
  adminOnly: true, // business-wide figures: admins only (access.ts)
  title: "Get trial balance",
  description:
    "Returns the trial balance as of a date: each account's net debit or credit balance, and the debit and " +
    "credit totals, which should be equal. Use it to check the books, or when an accountant asks for a trial balance.",
  input: {
    as_of: toDate("Defaults to today."),
  },
  async run(args, db) {
    const asOf = args.as_of ?? todayLocal();
    const accounts = await loadAccounts(db, { to: asOf });
    const rows = accounts
      .map((a) => {
        const net = round2(a.ownDebit - a.ownCredit);
        return { code: a.code, name: a.name, type: a.type, debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0 };
      })
      .filter((r) => r.debit !== 0 || r.credit !== 0);
    const totalDebit = round2(rows.reduce((s, r) => s + r.debit, 0));
    const totalCredit = round2(rows.reduce((s, r) => s + r.credit, 0));
    const difference = round2(totalDebit - totalCredit);
    const warning = integrityWarning(await unbalancedEntries(db, { to: asOf }));
    return {
      asOf,
      currency: currency(),
      accounts: rows,
      totalDebit,
      totalCredit,
      difference,
      isBalanced: difference === 0,
      ...(warning ? { warning } : {}),
      basis: JOURNAL_BASIS,
    };
  },
  // POS: POST /report/trial-balance. Rows are accounts with a balance plus their parent headings;
  // the totals add up the posting accounts only (headings already include them).
  async api(args, pos) {
    const asOf = args.as_of ?? todayLocal();
    const rows = (await pos.post<PosReportAccount[]>("/report/trial-balance", { date: asOf })) ?? [];
    const accounts = rows
      .map((r) => {
        const net = round2(debitSide(r));
        return {
          code: r.code,
          name: r.name,
          type: r.type,
          debit: net > 0 ? net : 0,
          credit: net < 0 ? -net : 0,
          ...(r.isLedger === false ? { heading: true } : {}),
        };
      })
      .filter((r) => r.debit !== 0 || r.credit !== 0);
    const posting = accounts.filter((r) => !r.heading);
    const totalDebit = round2(posting.reduce((s, r) => s + r.debit, 0));
    const totalCredit = round2(posting.reduce((s, r) => s + r.credit, 0));
    const difference = round2(totalDebit - totalCredit);
    return {
      asOf,
      currency: currency(),
      accounts,
      totalDebit,
      totalCredit,
      difference,
      isBalanced: difference === 0,
      note: `${HEADINGS_NOTE} totalDebit and totalCredit add up the other rows only.`,
      basis: POS_BASIS,
    };
  },
});

const getProfitAndLoss = defineTool({
  name: "get_profit_and_loss",
  adminOnly: true, // business-wide figures: admins only (access.ts)
  title: "Get profit and loss",
  description:
    "Returns the profit and loss (income statement) for a period: income by account, cost of goods sold, " +
    "gross profit, other expenses by account, and net profit. Use it for 'did I make a profit', 'what are " +
    "my expenses', or 'P&L for last month'.",
  input: {
    from: fromDate("Defaults to the start of the current year."),
    to: toDate("Defaults to today."),
  },
  async run(args, db) {
    const from = args.from ?? yearStartLocal();
    const to = args.to ?? todayLocal();
    checkRange(from, to);
    const accounts = await loadAccounts(db, { from, to });

    // Income: credits increase it. Contra accounts (Sale Returns, Sales Discount) net off naturally.
    const income = grouped(ofType(accounts, "INCOME"), ownCreditSide);
    const expenseAccounts = ofType(accounts, "EXPENSE");
    const cogs = grouped(expenseAccounts.filter(isCogs), ownDebitSide);
    const otherExpenses = grouped(expenseAccounts.filter((a) => !isCogs(a)), ownDebitSide);
    const grossProfit = round2(income.total - cogs.total);
    const warning = integrityWarning(await unbalancedEntries(db, { from, to }));

    return {
      period: { from, to },
      currency: currency(),
      income,
      costOfGoodsSold: cogs,
      grossProfit,
      expenses: otherExpenses,
      netProfit: round2(grossProfit - otherExpenses.total),
      ...(warning ? { warning } : {}),
      basis: JOURNAL_BASIS,
    };
  },
  // POS: POST /report/profit-loss. totalIncome, totalExpense and netProfit are used exactly as the POS gives them
  // (adding up the rows can differ: some rows are group headings).
  async api(args, pos) {
    const from = args.from ?? yearStartLocal();
    const to = args.to ?? todayLocal();
    checkRange(from, to);
    const d = await pos.post<{ income?: PosReportAccount[]; expenses?: PosReportAccount[]; totalIncome?: number; totalExpense?: number; netProfit?: number }>(
      "/report/profit-loss",
      { dateFrom: from, dateTo: to },
    );
    const netProfit = figure(d?.netProfit, "netProfit");
    return {
      period: { from, to },
      currency: currency(),
      income: reportRows(d?.income),
      totalIncome: figure(d?.totalIncome, "totalIncome"),
      expenses: reportRows(d?.expenses),
      totalExpense: figure(d?.totalExpense, "totalExpense"),
      netProfit,
      result: netProfit < 0 ? "loss" : "profit",
      note: HEADINGS_NOTE,
      basis: POS_BASIS,
    };
  },
});

const getBalanceSheet = defineTool({
  name: "get_balance_sheet",
  adminOnly: true, // business-wide figures: admins only (access.ts)
  title: "Get balance sheet",
  description:
    "Returns the balance sheet as of a date: assets, liabilities and equity grouped by heading (e.g. Current " +
    "Assets), with profit to date shown under equity. Use it for 'what do I own and owe' or 'financial position'.",
  input: {
    as_of: toDate("Defaults to today."),
  },
  async run(args, db) {
    const asOf = args.as_of ?? todayLocal();
    const accounts = await loadAccounts(db, { to: asOf });

    const assets = grouped(ofType(accounts, "ASSET"), ownDebitSide);
    const liabilities = grouped(ofType(accounts, "LIABILITY"), ownCreditSide);
    const equityAccounts = grouped(ofType(accounts, "EQUITY"), ownCreditSide);

    // Income and expense accounts are not closed into equity in Saada Hisaab, so add profit to date.
    const profitToDate = round2(
      ofType(accounts, "INCOME").reduce((s, a) => s + ownCreditSide(a), 0) -
        ofType(accounts, "EXPENSE").reduce((s, a) => s + ownDebitSide(a), 0),
    );
    const equity = {
      total: round2(equityAccounts.total + profitToDate),
      groups: equityAccounts.groups,
      profitToDate,
    };
    const liabilitiesAndEquity = round2(liabilities.total + equity.total);
    const difference = round2(assets.total - liabilitiesAndEquity);
    const warning = integrityWarning(await unbalancedEntries(db, { to: asOf }));

    return {
      asOf,
      currency: currency(),
      assets,
      liabilities,
      equity,
      totalAssets: assets.total,
      totalLiabilitiesAndEquity: liabilitiesAndEquity,
      difference,
      isBalanced: difference === 0,
      ...(warning ? { warning } : {}),
      basis: JOURNAL_BASIS,
    };
  },
  // POS: POST /report/balance-sheet. totalEquity already includes retainedEarnings.
  async api(args, pos) {
    const asOf = args.as_of ?? todayLocal();
    const d = await pos.post<{
      assets?: PosReportAccount[];
      liabilities?: PosReportAccount[];
      equity?: PosReportAccount[];
      retainedEarnings?: number;
      totalAssets?: number;
      totalLiabilities?: number;
      totalEquity?: number;
    }>("/report/balance-sheet", { date: asOf });
    const totalAssets = figure(d?.totalAssets, "totalAssets");
    const totalLiabilities = figure(d?.totalLiabilities, "totalLiabilities");
    const totalEquity = figure(d?.totalEquity, "totalEquity");
    const liabilitiesAndEquity = round2(totalLiabilities + totalEquity);
    const difference = round2(totalAssets - liabilitiesAndEquity);
    return {
      asOf,
      currency: currency(),
      assets: reportRows(d?.assets),
      liabilities: reportRows(d?.liabilities),
      equity: reportRows(d?.equity),
      retainedEarnings: num(d?.retainedEarnings),
      totalAssets,
      totalLiabilities,
      totalEquity,
      totalLiabilitiesAndEquity: liabilitiesAndEquity,
      difference,
      isBalanced: difference === 0,
      note: `totalEquity already includes retainedEarnings (profit to date). ${HEADINGS_NOTE}`,
      basis: POS_BASIS,
    };
  },
});

export const reportTools = [getTrialBalance, getProfitAndLoss, getBalanceSheet];
