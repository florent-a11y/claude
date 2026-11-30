import type { BankAccount, BankTransaction, JournalEntry, JournalLine } from "./types";
import { lastDayOfMonth } from "./dates";

/**
 * Bank reconciliation for one account and one month, in the account's currency:
 *   balance per bank statement + ledger entries not yet on the statement = adjusted bank balance
 *   balance per books + statement lines not yet booked = adjusted book balance
 * Both must agree. Items dated on or before `bank.reconciledThrough` (the last sign-off) are settled and ignored.
 */

export interface ReconItem {
  id: string;
  date: string;
  ref: string;
  description: string;
  /** Signed from the bank's point of view: positive = money in. */
  amount: number;
  counterparty?: string;
  journalId?: string;
  txId?: string;
  approximate?: boolean;
}

export interface Reconciliation {
  period: string;
  endDate: string;
  currency: string;
  statementBalance: number | null;
  statementBalanceSource: "statement" | "manual" | "none";
  lastStatementDate?: string;
  ledgerBalance: number;
  ledgerApproximate: boolean;
  /** Entries in rupiah only on a foreign-currency account, not counted in the books balance (see `booksBalance`). */
  ledgerUnknown: number;
  /** The books balance starts from the account's opening balance at this date. */
  ledgerFrom?: string;
  unbookedStatement: ReconItem[];
  unpresentedLedger: ReconItem[];
  clearedLedger: ReconItem[];
  sumUnbooked: number;
  sumUnpresented: number;
  adjustedBank: number | null;
  adjustedBooks: number;
  difference: number | null;
  balanced: boolean;
  matchedCount: number;
  excludedCount: number;
}

/** Movement of one journal line on the bank's GL account, in the bank account's currency. */
export function bankLineAmount(line: JournalLine, currency: string): { amount: number; approximate: boolean; unknown?: boolean } {
  const idr = line.debit - line.credit;
  if (currency === "IDR") return { amount: idr, approximate: false };
  if (line.currency === currency && typeof line.fxAmount === "number") return { amount: (idr < 0 ? -1 : 1) * Math.abs(line.fxAmount), approximate: false };
  if (line.fxRate && line.fxRate > 0) return { amount: idr / line.fxRate, approximate: true };
  // Posted in rupiah only (a history migrated from QuickBooks): what it was in the account's currency is not known.
  // Counting the rupiah as if they were dollars would be plainly wrong, so it counts for nothing and is flagged.
  return { amount: 0, approximate: true, unknown: true };
}

export interface BooksBalance {
  amount: number;
  /** Some lines were converted from rupiah at their rate, or could not be counted at all. */
  approximate: boolean;
  /** Entries posted in rupiah only on a foreign-currency account: not counted. */
  unknown: number;
  /** The balance starts from the account's opening balance at this date (`openingBalance`, `openingDate`). */
  from?: string;
}

/**
 * What the books say a bank account holds, in its own currency, at a date. Rupiah accounts: every posted movement.
 * Foreign-currency accounts: each line in its currency. When the account's history is in rupiah only (a ledger
 * migrated from QuickBooks) the balance cannot be rebuilt from it: once the account has its opening balance in its
 * own currency at a date (`openingBalance`, `openingDate`), the books balance is that balance plus what was posted
 * after that date; until then the rupiah-only entries are left out and counted in `unknown`.
 */
export function booksBalance(bank: Pick<BankAccount, "accountId" | "currency" | "entityId" | "openingBalance" | "openingDate">, entries: JournalEntry[], endDate: string): BooksBalance {
  const ccy = bank.currency;
  const touching = entries.filter((e) => e.status === "posted" && e.entityId === bank.entityId && e.date <= endDate && e.lines.some((l) => l.accountId === bank.accountId));
  const of = (e: JournalEntry) => {
    let amount = 0, approximate = false, unknown = false;
    for (const l of e.lines) if (l.accountId === bank.accountId) { const a = bankLineAmount(l, ccy); amount += a.amount; approximate ||= a.approximate; unknown ||= Boolean(a.unknown); }
    return { date: e.date, amount, approximate, unknown };
  };
  const moves = touching.map(of);
  const opening = ccy !== "IDR" && typeof bank.openingBalance === "number" && bank.openingDate && bank.openingDate <= endDate ? bank.openingDate : undefined;
  // The opening balance stands in for a history that cannot be read in the account's currency, and only for that.
  const from = opening && moves.some((m) => m.unknown && m.date <= opening) ? opening : undefined;
  const counted = from ? moves.filter((m) => m.date > from) : moves;
  const amount = (from ? (bank.openingBalance as number) : 0) + counted.reduce((s, m) => s + m.amount, 0);
  return { amount: roundMoney(amount, ccy), approximate: counted.some((m) => m.approximate), unknown: counted.filter((m) => m.unknown).length, from };
}

/** Two decimals in every currency: rupiah statements carry cents too. */
export function roundMoney(n: number, _currency: string): number {
  const v = Math.sign(n) * Math.round(Math.abs(n) * 100 * (1 + 2 * Number.EPSILON)) / 100;
  return v === 0 ? 0 : v;
}

export function buildReconciliation(input: { bank: BankAccount; transactions: BankTransaction[]; entries: JournalEntry[]; period: string; statementBalance?: number }): Reconciliation {
  const { bank, period } = input;
  const ccy = bank.currency;
  const endDate = lastDayOfMonth(period);
  const settled = bank.reconciledThrough;
  const inWindow = (d: string) => d <= endDate && (!settled || d > settled);
  const round = (n: number) => roundMoney(n, ccy);

  // Books side: every posted movement on the bank's GL account up to the period end.
  const posted = input.entries.filter((e) => e.status === "posted" && e.entityId === bank.entityId && e.date <= endDate);
  let ledger = 0;
  let ledgerApproximate = false;
  const movement = (e: JournalEntry) => {
    let amount = 0; let approximate = false;
    for (const l of e.lines) if (l.accountId === bank.accountId) { const a = bankLineAmount(l, ccy); amount += a.amount; approximate ||= a.approximate; }
    return { amount: round(amount), approximate };
  };
  const books = booksBalance(bank, posted, endDate);
  // Entries the opening balance already stands for are not open items of the reconciliation.
  const touching = posted.filter((e) => e.lines.some((l) => l.accountId === bank.accountId) && (!books.from || e.date > books.from));
  ledger = books.amount;
  ledgerApproximate = books.approximate;

  // Statement side.
  const txs = input.transactions.filter((t) => t.bankAccountId === bank.id);
  const upTo = txs.filter((t) => t.date <= endDate).sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt));
  const lastWithBalance = [...upTo].reverse().find((t) => typeof t.balance === "number");
  let statementBalance: number | null = null;
  let statementBalanceSource: Reconciliation["statementBalanceSource"] = "none";
  if (typeof input.statementBalance === "number" && Number.isFinite(input.statementBalance)) { statementBalance = round(input.statementBalance); statementBalanceSource = "manual"; }
  else if (lastWithBalance) { statementBalance = round(lastWithBalance.balance as number); statementBalanceSource = "statement"; }

  const unbookedStatement: ReconItem[] = txs
    .filter((t) => t.status === "unmatched" && inWindow(t.date))
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((t) => ({ id: t.id, date: t.date, ref: t.reference ?? "", description: t.description, amount: round(t.amount), txId: t.id }));

  const matchedJournalIds = new Set(txs.filter((t) => t.status === "matched" && t.matchedJournalId).map((t) => t.matchedJournalId as string));
  const unpresentedLedger: ReconItem[] = [];
  const clearedLedger: ReconItem[] = [];
  for (const e of touching) {
    if (!inWindow(e.date) || matchedJournalIds.has(e.id)) continue;
    const m = movement(e);
    const item: ReconItem = { id: e.id, date: e.date, ref: e.number, description: e.memo, amount: m.amount, counterparty: e.lines.find((l) => l.counterpartyName)?.counterpartyName, journalId: e.id, approximate: m.approximate };
    (e.bankCleared?.[bank.id] ? clearedLedger : unpresentedLedger).push(item);
  }
  unpresentedLedger.sort((a, b) => a.date.localeCompare(b.date));
  clearedLedger.sort((a, b) => a.date.localeCompare(b.date));

  const sumUnbooked = round(unbookedStatement.reduce((s, i) => s + i.amount, 0));
  const sumUnpresented = round(unpresentedLedger.reduce((s, i) => s + i.amount, 0));
  const adjustedBooks = round(ledger + sumUnbooked);
  const adjustedBank = statementBalance === null ? null : round(statementBalance + sumUnpresented);
  const difference = adjustedBank === null ? null : round(adjustedBank - adjustedBooks);
  // Exact to the cent in every currency.
  const tolerance = 0.005;
  return {
    period, endDate, currency: ccy, statementBalance, statementBalanceSource, lastStatementDate: upTo.at(-1)?.date,
    ledgerBalance: ledger, ledgerApproximate, ledgerUnknown: books.unknown, ledgerFrom: books.from, unbookedStatement, unpresentedLedger, clearedLedger, sumUnbooked, sumUnpresented,
    adjustedBank, adjustedBooks, difference, balanced: difference !== null && Math.abs(difference) <= tolerance,
    matchedCount: txs.filter((t) => t.status === "matched" && t.date <= endDate).length, excludedCount: txs.filter((t) => t.status === "excluded" && t.date <= endDate).length,
  };
}
