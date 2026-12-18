/**
 * pos-helpers.ts: small helpers for the report questions' `api` work (answers from the POS data API, pos/data-api.ts).
 * Rules from the POS team's notes (ai-tools.openapi.yaml):
 *   - some amounts arrive as TEXT ("1500.5"), others as numbers: convert first,
 *   - totals the POS returns are used as given, never recalculated,
 *   - a missing headline figure is "unavailable", never a made-up 0.
 */
import { ToolError } from "./framework.js";

/** A number from the POS (text or number). Missing or not a number = null (never 0: that would be a guess). */
export function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * A headline figure the POS must return (e.g. netProfit). If it is missing, the data is treated as unavailable:
 * a made-up 0 would be a wrong answer.
 */
export function figure(value: unknown, name: string): number {
  const n = num(value);
  if (n === null) throw new ToolError(`The POS report did not include ${name}. Tell the user the figure is unavailable; never guess it.`);
  return n;
}

/** The POS's paging block (most lists: data.pagination). */
export interface Paging {
  page?: number;
  limit?: number;
  total?: number;
  pages?: number;
  hasNext?: boolean;
}

/** An account row of the POS reports (profit and loss, balance sheet, trial balance). */
export interface PosReportAccount {
  id: string;
  parentId?: string | null;
  code: string;
  name: string;
  type?: string;
  nature?: string;
  /** false = a group heading: its balance already includes the accounts under it. */
  isLedger?: boolean;
  balance?: number | string;
  /** Trial balance only: the side the balance is on. */
  balanceType?: "DEBIT" | "CREDIT";
}

/** A trial balance row's balance as a signed amount on the DEBIT side (a credit balance is negative). */
export const debitSide = (r: PosReportAccount): number => (r.balanceType === "CREDIT" ? -1 : 1) * (num(r.balance) ?? 0);

export const POS_BASIS = "From the Saada Hisaab POS reports: the same figures as the reports in the POS app.";
