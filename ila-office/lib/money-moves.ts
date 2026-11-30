/**
 * Expenses and deposits: money paid or received straight from a bank or cash account with no bill or invoice
 * behind it. Expenses are bank charges, loan repayments, tax payments, owner drawings…; deposits are capital
 * contributions, loans received, interest income, refunds…
 *
 * - An expense posts Dr each line's account / Cr the bank GL account; a deposit posts Dr bank / Cr each line.
 * - A line may be negative (never zero): it posts on the opposite side and reduces what the bank pays or receives.
 *   This is how a withholding tax deducted from a payment is entered: professional fee 2,000,000 to an expense
 *   account and PPh 23 −40,000 to "PPh 23 payable" gives Dr expense 2,000,000 / Cr PPh 23 payable 40,000 /
 *   Cr bank 1,960,000. Mirrored for deposits: a bank charge −5,000 taken from money received posts Dr the charge
 *   account. The sum of the lines (the bank amount, `Payment.amount`) must stay positive and at least one line must
 *   be positive.
 * - Each one is a `Payment` row (kind "disbursement" for an expense, "receipt" for a deposit, no billId/invoiceId)
 *   that carries its own signed `lines`, plus a journal with `source: "bank"` and `sourceId` = the payment id.
 * - Voiding voids the journal, keeps the payment row as `status: "void"` for the audit trail and releases any
 *   statement line that was matched to the journal.
 * - Editing (`updateMoneyMove`) rewrites the payment and its journal in place: same journal number, the previous
 *   version kept under the journal's `revisions`. What the bank already settled is protected: a matched statement
 *   line fixes the bank account and the net amount, a signed-off reconciliation fixes them and the date.
 *
 * Everything above `recordMoneyMove` is pure (no database) so it can be unit-tested; see tests/money-moves.test.ts.
 */
import { db } from "./db";
import { assertPeriodOpen, postJournal, updateJournal, voidJournal } from "./posting";
import { accountById, jl } from "./ledger";
import { fmtMoney, roundMoney, toIDR } from "./money";
import { fmtDate } from "./dates";
import { BooksError, entityAccounts, linkBankTransaction } from "./books";
import { autoRegisterAssets, releaseAssetsOfJournal, syncAssetsAfterJournalEdit, type AutoRegisterOutcome } from "./asset-auto";
import type { Account, BankAccount, BankTransaction, FixedAsset, JournalEntry, JournalLine, Payment } from "./types";

export type MoneyMoveKind = "expense" | "deposit";
export const MONEY_MOVE_LABEL: Record<MoneyMoveKind, string> = { expense: "Expense", deposit: "Deposit" };

export interface MoneyMoveLineInput { accountId: string; description?: string; amount: number }

export interface MoneyMoveInput {
  kind: MoneyMoveKind;
  bankAccountId: string;
  date: string;
  /** The other party: payee of an expense, payer of a deposit. Free text. */
  payee?: string;
  memo: string;
  reference?: string;
  method?: Payment["method"];
  /** IDR per 1 unit of the bank account's currency; ignored for IDR accounts. */
  fxRate?: number;
  /** Amounts in the bank account's currency. */
  lines: MoneyMoveLineInput[];
  /** Statement line this entry explains: it is matched to the new journal. */
  bankTransactionId?: string;
}

/** A payment recorded through the Expenses or Deposits menu, as opposed to a bill payment, invoice receipt or transfer. */
export function isMoneyMove(p: Pick<Payment, "kind" | "billId" | "invoiceId">): boolean {
  return (p.kind === "disbursement" || p.kind === "receipt") && !p.billId && !p.invoiceId;
}

export function moneyMoveKindOf(p: Pick<Payment, "kind">): MoneyMoveKind {
  return p.kind === "receipt" ? "deposit" : "expense";
}

export interface MoneyMoveLinesInput {
  kind: MoneyMoveKind;
  /** The bank account's GL account. */
  bankGl: Account;
  lines: Array<{ account: Account; description?: string; amount: number }>;
  currency: string;
  fxRate: number;
  payee?: string;
  memo: string;
}

/**
 * Expense: Dr each line / Cr bank. Deposit: Dr bank / Cr each line. A negative line posts on the other side
 * (an expense's withholding line is a credit, a deposit's charge line a debit) for its absolute value. Amounts are
 * in `currency`; each line is converted to IDR on its own and the bank line carries the signed sum of the rounded
 * lines, so the entry always balances even when converting the total would round differently. `fxAmount` is always
 * the absolute amount: the side is given by debit/credit.
 */
export function moneyMoveJournalLines(p: MoneyMoveLinesInput): JournalLine[] {
  const ccy = p.currency;
  const fx = (amount: number) => (ccy === "IDR" ? {} : { currency: ccy, fxAmount: roundMoney(Math.abs(amount), ccy), fxRate: p.fxRate });
  const cp = p.payee ? { counterpartyName: p.payee } : {};
  const counter: JournalLine[] = [];
  let total = 0;
  let totalIDR = 0;
  for (const l of p.lines) {
    const amount = roundMoney(l.amount, ccy);
    const idr = toIDR(amount, ccy, p.fxRate);
    total += amount;
    totalIDR += idr;
    const extra = { description: l.description?.trim() || p.memo, ...cp, ...fx(amount) };
    // Positive lines take the kind's own side; negative ones the opposite side for |amount|.
    const debitSide = (p.kind === "expense") === (amount > 0);
    counter.push(debitSide ? jl(l.account, Math.abs(idr), 0, extra) : jl(l.account, 0, Math.abs(idr), extra));
  }
  const bankExtra = { description: p.memo, ...cp, ...fx(total) };
  const bank = p.kind === "expense" ? jl(p.bankGl, 0, totalIDR, bankExtra) : jl(p.bankGl, totalIDR, 0, bankExtra);
  return p.kind === "expense" ? [...counter, bank] : [bank, ...counter];
}

/**
 * Describes the first problem with the input, or returns null when it can be posted. Lines may be negative
 * (withholding, deductions) but never zero once rounded to the bank's currency; at least one line must be positive
 * and the signed total, which is what the bank pays or receives, must be greater than zero.
 */
export function validateMoneyMove(input: Pick<MoneyMoveInput, "kind" | "lines" | "fxRate">, accounts: Account[], bank: Pick<BankAccount, "accountId" | "currency">): string | null {
  if (!input.lines || input.lines.length === 0) return "Add at least one line.";
  let total = 0;
  for (let i = 0; i < input.lines.length; i++) {
    const l = input.lines[i];
    const n = i + 1;
    if (!l.accountId) return `Line ${n}: pick an account.`;
    const a = accounts.find((x) => x.id === l.accountId);
    if (!a) return `Line ${n}: account not found.`;
    if (!a.active) return `Line ${n}: account ${a.code} ${a.name} is inactive.`;
    if (a.id === bank.accountId) return `Line ${n}: ${a.code} ${a.name} is the bank account's own GL account; pick the ${input.kind === "expense" ? "expense, liability or asset" : "income, liability or equity"} account instead.`;
    if (typeof l.amount !== "number" || !Number.isFinite(l.amount) || roundMoney(l.amount, bank.currency) === 0) return `Line ${n}: the amount must not be zero.`;
    total += roundMoney(l.amount, bank.currency);
  }
  if (!input.lines.some((l) => l.amount > 0)) return `Add at least one positive line: a negative line only records a deduction from the amount ${input.kind === "expense" ? "paid" : "received"}.`;
  if (roundMoney(total, bank.currency) <= 0) return `The total must be greater than zero (${input.kind === "expense" ? "withholding lines cannot exceed the amount paid" : "deductions cannot exceed the amount received"}).`;
  if (bank.currency !== "IDR" && !(typeof input.fxRate === "number" && Number.isFinite(input.fxRate) && input.fxRate > 0)) return `An FX rate (IDR per 1 ${bank.currency}) is required for a ${bank.currency} account.`;
  return null;
}

/**
 * Posts the journal, stores the payment and, when a statement line was given, matches it to the new journal. An
 * expense line on a fixed-asset account registers the asset for review (lib/asset-auto.ts); they come back as `assets`.
 */
export async function recordMoneyMove(entityId: string, input: MoneyMoveInput, userId?: string): Promise<{ payment: Payment; journal: JournalEntry; assets: FixedAsset[] }> {
  const [bank, accounts] = await Promise.all([db.get("bank_accounts", input.bankAccountId), entityAccounts(entityId)]);
  if (!bank || bank.entityId !== entityId) throw new BooksError("Bank account not found.");
  if (!bank.active) throw new BooksError(`${bank.name} is inactive; reactivate it under Bank first.`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new BooksError("Date is required.");
  const memo = input.memo?.trim();
  if (!memo) throw new BooksError("A memo is required.");
  const problem = validateMoneyMove(input, accounts, bank);
  if (problem) throw new BooksError(problem);
  const currency = bank.currency;
  const fxRate = currency === "IDR" ? 1 : (input.fxRate as number);
  const bankGl = accountById(accounts, bank.accountId);
  const lines = input.lines.map((l) => ({ account: accountById(accounts, l.accountId), description: l.description?.trim() || undefined, amount: roundMoney(l.amount, currency) }));
  const amount = roundMoney(lines.reduce((s, l) => s + l.amount, 0), currency);
  if (amount <= 0) throw new BooksError("Amount must be positive.");
  const payee = input.payee?.trim() || undefined;
  let tx: BankTransaction | null = null;
  if (input.bankTransactionId) {
    tx = await db.get("bank_transactions", input.bankTransactionId);
    if (!tx || tx.entityId !== entityId) throw new BooksError("Bank statement line not found.");
    if (tx.status === "matched") throw new BooksError("This bank statement line is already matched.");
    if (tx.bankAccountId !== bank.id) throw new BooksError("The statement line belongs to another bank account; pick that account.");
    if (input.kind === "expense" ? tx.amount >= 0 : tx.amount <= 0) throw new BooksError(input.kind === "expense" ? "This statement line is money in; record it as a deposit." : "This statement line is money out; record it as an expense.");
  }
  const paymentId = db.newId();
  const label = MONEY_MOVE_LABEL[input.kind];
  const journal = await postJournal(entityId, {
    date: input.date, memo: `${label}: ${memo}${payee ? ` — ${payee}` : ""}`, source: "bank", sourceId: paymentId,
    lines: moneyMoveJournalLines({ kind: input.kind, bankGl, lines, currency, fxRate, payee, memo }), createdByUserId: userId,
  });
  const payment: Payment = {
    id: paymentId, entityId, kind: input.kind === "expense" ? "disbursement" : "receipt", date: input.date, amount, currency, fxRate, bankAccountId: bank.id, journalId: journal.id,
    bankTransactionId: tx?.id, reference: input.reference?.trim() || undefined, method: input.method ?? (bankGl.subtype === "cash" ? "cash" : "transfer"),
    payee, memo, lines: lines.map((l) => ({ accountId: l.account.id, description: l.description, amount: l.amount })), status: "posted", createdByUserId: userId, createdAt: new Date().toISOString(),
  };
  await db.insert("payments", payment);
  if (tx) await linkBankTransaction(entityId, tx.id, journal.id);
  // A problem in the register never undoes the posting: `autoRegisterAssets` does not throw.
  const assets = input.kind === "expense" ? (await autoRegisterAssets(entityId, journal, { paymentId }, accounts)).created : [];
  return { payment, journal, assets };
}

export type MoneyMoveEdit = Omit<MoneyMoveInput, "kind" | "bankTransactionId">;

/** What an edit would change on the bank side: the account, the date or the net amount. */
function bankSideChanges(p: Pick<Payment, "bankAccountId" | "date" | "amount" | "currency">, next: { bankAccountId: string; date: string; amount: number }): { account: boolean; date: boolean; amount: boolean } {
  return { account: next.bankAccountId !== p.bankAccountId, date: next.date !== p.date, amount: Math.abs(roundMoney(next.amount - p.amount, p.currency)) >= 0.005 };
}

/**
 * Edits an expense or deposit in place: date, bank account, other party, memo, reference, method, rate and lines.
 * The journal keeps its number and gets the new lines, its previous version going to `revisions`; the payment row
 * follows. An expense stays an expense. Refused when:
 * - the entry is void, or its journal is not posted;
 * - the period of the current date or of the new one is locked (`updateJournal`);
 * - a bank statement line is matched to it and the bank account or the net amount would change: the statement is a
 *   fact, so only the split between accounts, the texts and the date may change (unmatch the line to go further);
 * - the reconciliation of the bank account (the current one, or the one it moves to) is signed off through the
 *   entry's date and the bank account, the date or the net amount would change.
 * Reconciliation ticks are dropped when the bank line changes (`applyJournalEdit`), and assets registered from an
 * expense follow its lines (lib/asset-auto.ts).
 */
export async function updateMoneyMove(entityId: string, paymentId: string, input: MoneyMoveEdit, meta: { byUserId?: string; byName?: string } = {}): Promise<{ payment: Payment; journal: JournalEntry; assets: AutoRegisterOutcome }> {
  const p = await db.get("payments", paymentId);
  if (!p || p.entityId !== entityId) throw new BooksError("Payment not found.");
  if (!isMoneyMove(p)) throw new BooksError("This payment belongs to an invoice or bill; change it from that document.");
  const kind = moneyMoveKindOf(p);
  const label = MONEY_MOVE_LABEL[kind];
  if (p.status === "void") throw new BooksError(`A voided ${label.toLowerCase()} cannot be edited.`);
  const before = p.journalId ? await db.get("journal_entries", p.journalId) : null;
  if (!before || before.entityId !== entityId || before.status !== "posted") throw new BooksError(`The journal entry of this ${label.toLowerCase()} is not posted, so it cannot be edited: void it and record it again.`);
  const [bank, oldBank, accounts] = await Promise.all([db.get("bank_accounts", input.bankAccountId), db.get("bank_accounts", p.bankAccountId), entityAccounts(entityId)]);
  if (!bank || bank.entityId !== entityId) throw new BooksError("Bank account not found.");
  if (!bank.active && bank.id !== p.bankAccountId) throw new BooksError(`${bank.name} is inactive; reactivate it under Bank first.`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new BooksError("Date is required.");
  const memo = input.memo?.trim();
  if (!memo) throw new BooksError("A memo is required.");
  // An account deactivated since the entry was posted may stay on it.
  const already = new Set((p.lines ?? []).map((l) => l.accountId));
  const problem = validateMoneyMove({ ...input, kind }, accounts.map((a) => (already.has(a.id) ? { ...a, active: true } : a)), bank);
  if (problem) throw new BooksError(problem);
  const currency = bank.currency;
  const fxRate = currency === "IDR" ? 1 : (input.fxRate as number);
  const bankGl = accountById(accounts, bank.accountId);
  const lines = input.lines.map((l) => ({ account: accountById(accounts, l.accountId), description: l.description?.trim() || undefined, amount: roundMoney(l.amount, currency) }));
  const amount = roundMoney(lines.reduce((s, l) => s + l.amount, 0), currency);
  if (amount <= 0) throw new BooksError("Amount must be positive.");
  const payee = input.payee?.trim() || undefined;
  const changes = bankSideChanges(p, { bankAccountId: bank.id, date: input.date, amount });

  // A statement line matched to the journal fixes what the bank paid or received, and where.
  const matched = await db.list("bank_transactions", { where: { entityId, status: "matched", matchedJournalId: before.id } });
  if (matched.length > 0 && (changes.account || changes.amount)) {
    const statement = roundMoney(matched.reduce((s, t) => s + Math.abs(t.amount), 0), p.currency);
    throw new BooksError(changes.account
      ? `This ${label.toLowerCase()} explains a bank statement line of ${oldBank?.name ?? "its bank account"}: the bank account cannot change. Unmatch the statement line under Bank first.`
      : `This ${label.toLowerCase()} explains a bank statement line of ${fmtMoney(statement, p.currency)}: the net amount must stay ${fmtMoney(p.amount, p.currency)} (it would become ${fmtMoney(amount, currency)}). Change the split between the lines, or unmatch the statement line under Bank first.`);
  }
  // A signed-off reconciliation settles everything up to its date on that account.
  if (changes.account || changes.date || changes.amount) {
    const settled = (b: BankAccount | null, date: string) => (b?.reconciledThrough && date <= b.reconciledThrough ? b : null);
    const blocking = settled(oldBank, p.date) ?? settled(bank, input.date);
    if (blocking) throw new BooksError(`The reconciliation of ${blocking.name} is signed off through ${fmtDate(blocking.reconciledThrough)}: the bank account, the date and the net amount of an entry up to that date cannot change. Undo that sign-off under Bank, Reconcile first; the accounts and the texts can be changed as they are.`);
  }

  const journal = await updateJournal(entityId, before.id, {
    date: input.date, memo: `${label}: ${memo}${payee ? ` — ${payee}` : ""}`, source: before.source,
    lines: moneyMoveJournalLines({ kind, bankGl, lines, currency, fxRate, payee, memo }),
  }, meta, { generated: true });
  const payment = (await db.update("payments", p.id, {
    date: input.date, amount, currency, fxRate, bankAccountId: bank.id, reference: input.reference?.trim() || undefined, method: input.method ?? p.method,
    payee, memo, lines: lines.map((l) => ({ accountId: l.account.id, description: l.description, amount: l.amount })), updatedAt: journal.updatedAt ?? new Date().toISOString(), updatedByUserId: meta.byUserId,
  }))!;
  // Assets registered from an expense follow its lines; a problem there never undoes the edit.
  const none: AutoRegisterOutcome = { created: [], updated: 0, removed: 0, flagged: 0, reopened: 0 };
  const assets = kind === "expense" ? await syncAssetsAfterJournalEdit(entityId, before, journal) : none;
  return { payment, journal, assets };
}

/**
 * Voids an expense or deposit: the journal is voided, the payment row stays as "void", and every statement line
 * matched to that journal goes back to "unmatched" so it can be explained again. The statement line is released
 * here directly rather than through `unmatchBankTransaction`, which voids the payments linked to a line and would
 * call back into this function.
 */
export async function voidMoneyMove(entityId: string, paymentId: string): Promise<Payment> {
  const p = await db.get("payments", paymentId);
  if (!p || p.entityId !== entityId) throw new BooksError("Payment not found.");
  if (!isMoneyMove(p)) throw new BooksError("This payment belongs to an invoice or bill; reverse it from that document.");
  if (p.status === "void") return p;
  await assertPeriodOpen(entityId, p.date);
  const journal = p.journalId ? await db.get("journal_entries", p.journalId) : null;
  if (journal && journal.status === "posted") await voidJournal(entityId, journal.id);
  const updated = (await db.update("payments", p.id, { status: "void", voidedAt: new Date().toISOString() }))!;
  if (p.journalId) {
    const linked = await db.list("bank_transactions", { where: { entityId, status: "matched", matchedJournalId: p.journalId } });
    for (const tx of linked) await db.update("bank_transactions", tx.id, { status: "unmatched", matchedJournalId: undefined, matchedDocument: undefined });
    // Assets registered from this expense leave the register, or are flagged when depreciation was already posted.
    if (p.kind === "disbursement") await releaseAssetsOfJournal(entityId, p.journalId, "expense");
  }
  return updated;
}
