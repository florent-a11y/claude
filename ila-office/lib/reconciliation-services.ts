/**
 * Signing a month's bank reconciliation off (the store side of lib/reconciliation.ts): shared by the reconciliation
 * page and by a program holding an API key that works as an administrator (lib/bot-tools.ts).
 */
import { db } from "./db";
import { BooksError } from "./books";
import { buildReconciliation } from "./reconciliation";
import type { BankAccount, BankReconciliation } from "./types";

/**
 * Signs the month off: only when the statement balance is known and agrees with the books once the outstanding items
 * are listed. Items dated up to the month's end are then settled. Signing the same month again replaces its record.
 */
export async function signOffReconciliation(entityId: string, bankAccountId: string, input: { period: string; statementBalance?: number; note?: string }, by: { id?: string; name?: string }): Promise<{ bank: BankAccount; reconciliation: BankReconciliation }> {
  const bank = await db.get("bank_accounts", bankAccountId);
  if (!bank || bank.entityId !== entityId) throw new BooksError("Bank account not found.");
  if (!/^\d{4}-\d{2}$/.test(input.period)) throw new BooksError("Pick a month.");
  if (input.statementBalance !== undefined && !Number.isFinite(input.statementBalance)) throw new BooksError("The statement balance is an amount.");
  const [transactions, entries] = await Promise.all([db.list("bank_transactions", { where: { bankAccountId } }), db.list("journal_entries", { where: { entityId, status: "posted" } })]);
  const r = buildReconciliation({ bank, transactions, entries, period: input.period, statementBalance: input.statementBalance });
  if (r.statementBalance === null) throw new BooksError("Enter the closing balance shown on the bank statement first.");
  if (!r.balanced) throw new BooksError("Not balanced yet: book or exclude the statement lines, and tick the ledger entries that appear on the statement.");
  const rec: BankReconciliation = {
    period: input.period, endDate: r.endDate, statementBalance: r.statementBalance, ledgerBalance: r.ledgerBalance, difference: r.difference ?? 0,
    unbookedCount: r.unbookedStatement.length, unpresentedCount: r.unpresentedLedger.length, note: input.note?.trim() || undefined, at: new Date().toISOString(), byUserId: by.id, byName: by.name,
  };
  const list = (bank.reconciliations ?? []).filter((x) => x.period !== input.period).concat(rec).sort((a, b) => a.period.localeCompare(b.period));
  const updated = (await db.update("bank_accounts", bankAccountId, { reconciliations: list, reconciledThrough: list[list.length - 1].endDate }))!;
  return { bank: updated, reconciliation: rec };
}
