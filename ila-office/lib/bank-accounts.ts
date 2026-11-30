import { db } from "./db";
import { BooksError } from "./books";
import { chartBanksToLink } from "./bank-from-chart";
import { canChangeBankCurrency } from "./bank-sections";
import type { Account, BankAccount, JournalEntry } from "./types";

export interface BankAccountPatch { name?: string; bankName?: string; accountNumber?: string; currency?: string; /** Balance in the account's currency at `openingDate`; null removes it. */ openingBalance?: number | null; openingDate?: string | null }

/**
 * Corrects the details of a bank or cash account: name, bank, account number and currency. The currency can only
 * change while the account has no statement line and no signed-off reconciliation (everything stored on it is in
 * that currency); the GL account is not changed here. Used by the "Edit details" form of the account and by the
 * statement import, which switches an account named for a currency ("… USD") but saved in another one.
 */
export async function updateBankAccountDetails(entityId: string, id: string, patch: BankAccountPatch): Promise<BankAccount> {
  const bank = await db.get("bank_accounts", id);
  if (!bank || bank.entityId !== entityId) throw new BooksError("Bank account not found.");
  const next: Partial<BankAccount> = {};
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    if (!name) throw new BooksError("The bank account needs a name.");
    next.name = name;
  }
  if (patch.bankName !== undefined) next.bankName = patch.bankName.trim() || undefined;
  if (patch.accountNumber !== undefined) next.accountNumber = patch.accountNumber.trim() || undefined;
  if (patch.currency !== undefined) {
    const currency = patch.currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new BooksError("Currency is a three-letter code (IDR, USD, EUR…).");
    if (currency !== bank.currency.toUpperCase()) {
      const lines = (await db.list("bank_transactions", { where: { entityId, bankAccountId: id } })).length;
      if (!canChangeBankCurrency(lines) || (bank.reconciliations?.length ?? 0) > 0) throw new BooksError(`This account already holds ${lines} statement line${lines === 1 ? "" : "s"} in ${bank.currency}: its currency can no longer be changed. Create a ${currency} bank account instead.`);
      next.currency = currency;
    }
  }
  if (patch.openingDate !== undefined) {
    if (patch.openingDate && !/^\d{4}-\d{2}-\d{2}$/.test(patch.openingDate)) throw new BooksError("The opening date is a date (YYYY-MM-DD).");
    next.openingDate = patch.openingDate || undefined;
  }
  if (patch.openingBalance !== undefined) {
    if (patch.openingBalance !== null && !Number.isFinite(patch.openingBalance)) throw new BooksError("The opening balance is an amount.");
    next.openingBalance = patch.openingBalance ?? undefined;
  }
  if ("openingBalance" in next && next.openingBalance !== undefined && !(next.openingDate ?? bank.openingDate)) throw new BooksError("Give the date of the opening balance.");
  if (Object.keys(next).length === 0) return bank;
  return (await db.update("bank_accounts", id, next))!;
}

/**
 * Gives a bank account record to every bank or cash account of the chart that is in use and has none (rules in
 * lib/bank-from-chart.ts), so the accounts of a chart migrated from QuickBooks show under Bank and Reconciliation
 * without being created a second time. Called when those pages open and after an import; records it creates are
 * returned. Safe to call again and again: an account that has a record, active or not, is left alone, and the id
 * is derived from the GL account so two calls at the same moment cannot make two records.
 * `loaded` passes what the caller already read; the journal entries are read only when some account is still without
 * a record.
 */
export async function linkChartBanks(entityId: string, loaded: { accounts?: Account[]; banks?: BankAccount[]; entries?: JournalEntry[]; baseCurrency?: string } = {}): Promise<BankAccount[]> {
  const [accounts, banks] = await Promise.all([loaded.accounts ?? db.list("accounts", { where: { entityId } }), loaded.banks ?? db.list("bank_accounts", { where: { entityId } })]);
  const linked = new Set(banks.map((b) => b.accountId));
  if (!accounts.some((a) => a.active && (a.subtype === "bank" || a.subtype === "cash") && !linked.has(a.id))) return [];
  const entries = loaded.entries ?? (await db.list("journal_entries", { where: { entityId, status: "posted" } }));
  const created: BankAccount[] = [];
  for (const c of chartBanksToLink({ accounts, banks, entries, baseCurrency: loaded.baseCurrency })) {
    const bank: BankAccount = { id: `chart-${c.accountId}`, entityId, accountId: c.accountId, name: c.name, bankName: c.bankName, accountNumber: c.accountNumber, currency: c.currency, active: true, fromChart: true };
    // A second call that got here first has made it already: nothing to do.
    if (await db.get("bank_accounts", bank.id)) continue;
    try { created.push(await db.insert("bank_accounts", bank)); } catch { /* made by a call running at the same moment */ }
  }
  return created;
}
