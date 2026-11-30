/**
 * Store side of the account suggestions for bank statement lines (rules in lib/bank-allocate.ts): what the entity's
 * own books say about past lines and parties, the suggestion of each unmatched line, and booking the lines the user
 * confirmed, all in one pass.
 */
import { db } from "./db";
import { BooksError, entityAccounts } from "./books";
import { getFxRate } from "./fx";
import { bankJournalLines } from "./ledger";
import { toIDR } from "./money";
import { postJournalsBulk, type PostJournalInput } from "./posting";
import { nameKey, suggestAccounts, usableName, type AllocContext, type AllocExample, type AllocName, type Suggestion } from "./bank-allocate";
import type { Account, BankAccount, BankTransaction, JournalEntry } from "./types";

/** Journals whose other side is a customer or a supplier balance: they say nothing about the account of a bank line. */
const DOCUMENT_SOURCES = new Set(["invoice", "bill", "receipt", "disbursement"]);

/** GL accounts that are themselves money: the bank accounts' own, and every bank or cash account of the chart. */
export function moneyAccountIds(accounts: Account[], banks: Array<Pick<BankAccount, "accountId">>): Set<string> {
  return new Set([...banks.map((b) => b.accountId), ...accounts.filter((a) => a.subtype === "bank" || a.subtype === "cash").map((a) => a.id)]);
}

/**
 * What the books already know (pure, from loaded records):
 * - examples: statement lines that were booked straight to one account (an expense, a deposit, a quick posting), with
 *   their wording;
 * - names: the parties named on the lines of posted journals that move a bank or cash account, with the account the
 *   other side was booked to (QuickBooks history included).
 */
export function learnFromBooks(input: { accounts: Account[]; banks: Array<Pick<BankAccount, "accountId">>; transactions: BankTransaction[]; journals: JournalEntry[] }): { examples: AllocExample[]; names: AllocName[]; money: Set<string> } {
  const money = moneyAccountIds(input.accounts, input.banks);
  const posted = new Map(input.journals.filter((j) => j.status === "posted").map((j) => [j.id, j]));
  const examples: AllocExample[] = [];
  for (const t of input.transactions) {
    if (t.status !== "matched" || !t.matchedJournalId) continue;
    const j = posted.get(t.matchedJournalId);
    if (!j || DOCUMENT_SOURCES.has(j.source)) continue;
    const counter = [...new Set(j.lines.filter((l) => !money.has(l.accountId)).map((l) => l.accountId))];
    if (counter.length === 1) examples.push({ description: t.description, amount: t.amount, accountId: counter[0] });
  }
  const counts = new Map<string, AllocName>();
  for (const j of posted.values()) {
    if (DOCUMENT_SOURCES.has(j.source)) continue;
    const bankLines = j.lines.filter((l) => money.has(l.accountId));
    if (bankLines.length === 0) continue;
    const net = bankLines.reduce((s, l) => s + l.debit - l.credit, 0);
    if (Math.abs(net) < 0.005) continue; // a transfer between the entity's own accounts
    const moneyIn = net > 0;
    for (const l of j.lines) {
      if (money.has(l.accountId) || !l.counterpartyName) continue;
      const key = nameKey(l.counterpartyName);
      if (!usableName(key)) continue;
      const id = `${key}|${moneyIn ? "in" : "out"}|${l.accountId}`;
      const seen = counts.get(id);
      if (seen) seen.count++; else counts.set(id, { name: l.counterpartyName.trim(), in: moneyIn, accountId: l.accountId, count: 1 });
    }
  }
  return { examples, names: [...counts.values()], money };
}

export interface BankSuggestions { suggestions: Map<string, Suggestion>; accounts: Account[] }

/** The suggested account of each unmatched line of a bank account (lines without a clear answer are left out). */
export async function suggestForBank(entityId: string, bank: Pick<BankAccount, "id" | "accountId">, lines: BankTransaction[]): Promise<BankSuggestions> {
  const accounts = await entityAccounts(entityId);
  const unmatched = lines.filter((t) => t.status === "unmatched");
  if (unmatched.length === 0) return { suggestions: new Map(), accounts };
  const [banks, transactions, journals] = await Promise.all([
    db.list("bank_accounts", { where: { entityId } }), db.list("bank_transactions", { where: { entityId, status: "matched" } }), db.list("journal_entries", { where: { entityId, status: "posted" } }),
  ]);
  const learned = learnFromBooks({ accounts, banks, transactions, journals });
  const ctx: AllocContext = { accounts, examples: learned.examples, names: learned.names, exclude: learned.money };
  return { suggestions: suggestAccounts(unmatched.map((t) => ({ id: t.id, description: t.description, amount: t.amount })), ctx), accounts };
}

export interface AllocationPick { txId: string; accountId: string }
export interface AllocationResult { booked: number; failed: Array<{ txId: string; message: string }> }

/** Lines booked in one go at most: enough for a busy month, and well within one request. */
export const ALLOCATE_LIMIT = 300;

/**
 * Books statement lines straight to the account chosen for each (Dr/Cr the bank account against it, dated as the
 * line, described as the line) and matches each line to its entry: the bulk form of "post to an account" on the
 * Match page. Every journal goes through `postJournalsBulk` (validated, numbered in order, refused in a locked
 * period); a foreign-currency account takes Bank Indonesia's rate of each line's date. A line that cannot be booked
 * is reported and left unmatched; the others are booked.
 */
export async function allocateBankLines(entityId: string, bankAccountId: string, picks: AllocationPick[], userId?: string): Promise<AllocationResult> {
  const bank = await db.get("bank_accounts", bankAccountId);
  if (!bank || bank.entityId !== entityId) throw new BooksError("Bank account not found.");
  const wanted = new Map(picks.slice(0, ALLOCATE_LIMIT).map((p) => [p.txId, p.accountId]));
  if (wanted.size === 0) return { booked: 0, failed: [] };
  const [accounts, banks, txs] = await Promise.all([entityAccounts(entityId), db.list("bank_accounts", { where: { entityId } }), db.getMany("bank_transactions", [...wanted.keys()])]);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const money = moneyAccountIds(accounts, banks);
  const bankGl = byId.get(bank.accountId);
  if (!bankGl) throw new BooksError("The bank account has no GL account.");
  const failed: AllocationResult["failed"] = [];
  const ready: Array<{ tx: BankTransaction; counter: Account }> = [];
  for (const [txId, accountId] of wanted) {
    const tx = txs.get(txId);
    const counter = byId.get(accountId);
    if (!tx || tx.entityId !== entityId || tx.bankAccountId !== bank.id) failed.push({ txId, message: "Statement line not found." });
    else if (tx.status !== "unmatched") failed.push({ txId, message: `${tx.date}: already ${tx.status}.` });
    else if (!counter || !counter.active) failed.push({ txId, message: `${tx.date}: the account is not an active account of this chart.` });
    else if (money.has(counter.id)) failed.push({ txId, message: `${tx.date}: ${counter.code} is a bank or cash account; a movement between two accounts is recorded as a transfer.` });
    else if (!tx.amount) failed.push({ txId, message: `${tx.date}: the line has no amount.` });
    else ready.push({ tx, counter });
  }
  // One rate per date for a foreign-currency account.
  const rates = new Map<string, number>();
  if (bank.currency !== "IDR") {
    for (const date of new Set(ready.map((r) => r.tx.date))) {
      const found = await getFxRate(bank.currency, date).catch(() => null);
      if (found?.rate.mid) rates.set(date, found.rate.mid);
    }
  }
  const inputs: PostJournalInput[] = [];
  const posting: typeof ready = [];
  for (const r of ready) {
    const fxRate = bank.currency === "IDR" ? 1 : rates.get(r.tx.date) ?? 0;
    if (fxRate <= 0) { failed.push({ txId: r.tx.id, message: `${r.tx.date}: no ${bank.currency} exchange rate for that date; book the line from Match with its rate.` }); continue; }
    const amountIDR = r.tx.amount >= 0 ? toIDR(r.tx.amount, bank.currency, fxRate) : -toIDR(-r.tx.amount, bank.currency, fxRate);
    inputs.push({
      date: r.tx.date, memo: r.tx.description, source: "bank", sourceId: r.tx.id, createdByUserId: userId,
      lines: bankJournalLines({ bankAccount: bankGl, counterAccount: r.counter, amountIDR, description: r.tx.description, currency: bank.currency, fxAmount: r.tx.amount, fxRate }),
    });
    posting.push(r);
  }
  if (inputs.length === 0) return { booked: 0, failed };
  const result = await postJournalsBulk(entityId, inputs, { createdByUserId: userId });
  const refused = new Map(result.errors.map((e) => [e.index, e.message]));
  posting.forEach((r, i) => { if (refused.has(i)) failed.push({ txId: r.tx.id, message: `${r.tx.date}: ${refused.get(i)}` }); });
  // The entries just posted, found again by the line they were posted for.
  const ok = posting.filter((_, i) => !refused.has(i));
  const okIds = new Set(ok.map((r) => r.tx.id));
  const journals = (await db.list("journal_entries", { where: { entityId, source: "bank", status: "posted" } })).filter((j) => j.sourceId && okIds.has(j.sourceId));
  const journalOf = new Map<string, JournalEntry>();
  for (const j of journals) { const seen = journalOf.get(j.sourceId!); if (!seen || j.createdAt > seen.createdAt) journalOf.set(j.sourceId!, j); }
  let booked = 0;
  for (let i = 0; i < ok.length; i += 10) {
    await Promise.all(ok.slice(i, i + 10).map(async ({ tx, counter }) => {
      const journal = journalOf.get(tx.id);
      if (!journal) { failed.push({ txId: tx.id, message: `${tx.date}: the entry could not be stored.` }); return; }
      await db.update("bank_transactions", tx.id, { status: "matched", matchedJournalId: journal.id, matchedDocument: { type: "journal", id: journal.id } });
      booked++;
      // A line booked to a fixed-asset account is a purchase: the asset is registered for review; a problem there never undoes the posting.
      if (counter.subtype === "fixed_asset") await (await import("./asset-auto")).autoRegisterAssets(entityId, journal, {}, accounts).catch(() => undefined);
    }));
  }
  return { booked, failed };
}
