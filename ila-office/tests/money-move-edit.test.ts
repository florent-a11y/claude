import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Account, BankAccount, Entity, JournalEntry, Payment } from "../lib/types";

/**
 * Editing an expense or deposit (lib/money-moves.ts `updateMoneyMove`) and the "generated" journal edit behind it
 * (lib/posting.ts), end to end on the file backend. Synthetic data only. lib/db.ts reads ILA_DATA_DIR when it is
 * first loaded, so the temp directory is set before any store module is imported (they are imported in `before`),
 * and the Supabase variables are removed so a developer's environment can never be written to.
 */

const DIR = mkdtempSync(path.join(os.tmpdir(), "ila-move-edit-"));
process.env.ILA_DATA_DIR = DIR;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

let db: typeof import("../lib/db").db;
let B: typeof import("../lib/books");
let M: typeof import("../lib/money-moves");
let P: typeof import("../lib/posting");
let accounts: Account[];
let idr: BankAccount;
let idr2: BankAccount;
let usd: BankAccount;

const ENTITY = "ent-edit";
const entity: Entity = {
  id: ENTITY, name: "PT Contoh Sunting", legalName: "PT Contoh Sunting", type: "pt_pma", country: "ID", isOwn: false, baseCurrency: "IDR", fiscalYearStartMonth: 1,
  tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: true, payroll: false }, status: "active", createdAt: "2026-01-01T00:00:00.000Z",
};
const code = (c: string) => accounts.find((a) => a.code === c)!;
const journalOf = async (p: Payment) => (await db.get("journal_entries", p.journalId!))!;
const side = (j: JournalEntry, accountCode: string, s: "debit" | "credit") => j.lines.filter((l) => l.accountCode === accountCode).reduce((t, l) => t + l[s], 0);
const balanced = (j: JournalEntry) => Math.abs(j.lines.reduce((t, l) => t + l.debit - l.credit, 0)) < 0.005;
const ME = { byUserId: "user-1", byName: "Tester" };

async function expense(date: string, amount: number, over: Partial<import("../lib/money-moves").MoneyMoveInput> = {}) {
  return M.recordMoneyMove(ENTITY, { kind: "expense", bankAccountId: idr.id, date, payee: "Toko Contoh", memo: "Office supplies", lines: [{ accountId: code("6-1300").id, amount }], ...over }, "user-1");
}

before(async () => {
  ({ db } = await import("../lib/db"));
  B = await import("../lib/books");
  M = await import("../lib/money-moves");
  P = await import("../lib/posting");
  const { buildAccounts } = await import("../lib/coa");
  await db.insert("entities", entity);
  accounts = buildAccounts(ENTITY, () => db.newId());
  await db.insertMany("accounts", accounts);
  idr = await B.createBankAccount(ENTITY, { name: "Bank Satu IDR", currency: "IDR", accountId: code("1-1100").id });
  usd = await B.createBankAccount(ENTITY, { name: "Bank Dua USD", currency: "USD", accountId: code("1-1110").id });
  idr2 = await B.createBankAccount(ENTITY, { name: "Kas Kecil", currency: "IDR", accountId: code("1-1000").id });
});
after(() => rmSync(DIR, { recursive: true, force: true }));

test("an expense is edited in place: date, amount, accounts, texts; the journal keeps its number and its previous version", async () => {
  const made = await expense("2026-03-10", 150_000);
  const edited = await M.updateMoneyMove(ENTITY, made.payment.id, {
    bankAccountId: idr.id, date: "2026-03-12", payee: "Toko Baru", memo: "Supplies and courier", reference: "INV-77", method: "transfer",
    lines: [{ accountId: code("6-1300").id, description: "Paper", amount: 120_000 }, { accountId: code("6-9000").id, amount: 45_500.5 }],
  }, ME);
  const j = edited.journal;
  assert.equal(j.id, made.journal.id);
  assert.equal(j.number, made.journal.number, "the entry keeps its number");
  assert.deepEqual([j.date, j.period, j.source, j.sourceId, j.status], ["2026-03-12", "2026-03", "bank", made.payment.id, "posted"]);
  assert.equal(j.memo, "Expense: Supplies and courier — Toko Baru");
  assert.ok(balanced(j));
  assert.equal(side(j, "6-1300", "debit"), 120_000);
  assert.equal(side(j, "6-9000", "debit"), 45_500.5, "rupiah keep their cents");
  assert.equal(side(j, "1-1100", "credit"), 165_500.5);
  for (const l of j.lines) assert.equal(l.counterpartyName, "Toko Baru");
  assert.equal(j.revisions?.length, 1);
  const rev = j.revisions![0];
  assert.deepEqual([rev.date, rev.memo, rev.byUserId, rev.byName], ["2026-03-10", made.journal.memo, "user-1", "Tester"]);
  assert.equal(rev.lines.reduce((s, l) => s + l.debit, 0), 150_000, "the revision holds the lines as they were");

  const p = (await db.get("payments", made.payment.id))!;
  assert.deepEqual([p.date, p.amount, p.payee, p.memo, p.reference, p.kind, p.status, p.updatedByUserId], ["2026-03-12", 165_500.5, "Toko Baru", "Supplies and courier", "INV-77", made.payment.kind, "posted", "user-1"]);
  assert.deepEqual(p.lines!.map((l) => [l.accountId, l.description, l.amount]), [[code("6-1300").id, "Paper", 120_000], [code("6-9000").id, undefined, 45_500.5]]);
  assert.ok(p.updatedAt);
});

test("removing the payee removes it from every line: nothing is inherited from the lines replaced", async () => {
  const made = await expense("2026-03-14", 80_000);
  const { journal } = await M.updateMoneyMove(ENTITY, made.payment.id, { bankAccountId: idr.id, date: "2026-03-14", memo: "Office supplies", lines: [{ accountId: code("6-1300").id, amount: 80_000 }] }, ME);
  assert.equal(journal.memo, "Expense: Office supplies");
  for (const l of journal.lines) assert.equal(l.counterpartyName, undefined, "same account and amount as before, yet the old payee does not come back");
  assert.equal((await db.get("payments", made.payment.id))!.payee, undefined);
});

test("a deposit stays a deposit, and can move to an account in another currency with its rate", async () => {
  const made = await M.recordMoneyMove(ENTITY, { kind: "deposit", bankAccountId: idr.id, date: "2026-03-15", payee: "Bank Satu", memo: "Interest", lines: [{ accountId: code("7-1000").id, amount: 1_600_000 }] }, "user-1");
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { bankAccountId: usd.id, date: "2026-03-15", memo: "Interest", lines: [{ accountId: code("7-1000").id, amount: 100 }] }, ME), /rate/i, "a foreign-currency account needs its rate");
  const { journal, payment } = await M.updateMoneyMove(ENTITY, made.payment.id, { bankAccountId: usd.id, date: "2026-03-15", payee: "Bank Dua", memo: "Interest", fxRate: 16_250.5, lines: [{ accountId: code("7-1000").id, amount: 100 }] }, ME);
  assert.equal(journal.memo, "Deposit: Interest — Bank Dua");
  assert.ok(balanced(journal));
  assert.equal(side(journal, "1-1110", "debit"), 1_625_050);
  assert.equal(side(journal, "1-1100", "debit") + side(journal, "1-1100", "credit"), 0, "nothing is left on the first bank account");
  assert.equal(side(journal, "7-1000", "credit"), 1_625_050);
  const bankLine = journal.lines.find((l) => l.accountCode === "1-1110")!;
  assert.deepEqual([bankLine.currency, bankLine.fxAmount, bankLine.fxRate], ["USD", 100, 16_250.5]);
  assert.deepEqual([payment.kind, payment.currency, payment.amount, payment.fxRate, payment.bankAccountId], [made.payment.kind, "USD", 100, 16_250.5, usd.id]);
  assert.equal(M.moneyMoveKindOf(payment), "deposit");
});

test("what cannot be edited: a void entry, a bill payment, an entry of another entity, bad input", async () => {
  const made = await expense("2026-03-16", 50_000);
  const same = { bankAccountId: idr.id, date: "2026-03-16", memo: "Office supplies", lines: [{ accountId: code("6-1300").id, amount: 50_000 }] };
  await assert.rejects(M.updateMoneyMove("ent-other", made.payment.id, same, ME), /not found/i);
  await assert.rejects(M.updateMoneyMove(ENTITY, "nope", same, ME), /not found/i);
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...same, memo: "  " }, ME), /memo is required/i);
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...same, date: "16/03/2026" }, ME), /date is required/i);
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...same, lines: [] }, ME), /at least one line/i);
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...same, lines: [{ accountId: code("1-1100").id, amount: 50_000 }] }, ME), /bank/i, "the bank's own account cannot be a line");
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...same, bankAccountId: "nope" }, ME), /bank account not found/i);
  assert.equal((await journalOf(made.payment)).revisions, undefined, "a refused edit leaves no trace");

  await M.voidMoneyMove(ENTITY, made.payment.id);
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, same, ME), /voided expense cannot be edited/i);

  const draft = await B.createBill(ENTITY, { vendor: { type: "other", name: "Toko Contoh" }, date: "2026-03-17", currency: "IDR", fxRate: 1, lines: [{ description: "Rent", amount: 900_000, accountId: code("6-1300").id, taxCode: "none", withholding: "none" }] });
  const bill = await B.postBill(ENTITY, draft.id);
  await B.recordDisbursement(ENTITY, { billId: bill.id, date: "2026-03-18", amount: 900_000, bankAccountId: idr.id });
  const [billPayment] = await db.list("payments", { where: { entityId: ENTITY, billId: bill.id } });
  await assert.rejects(M.updateMoneyMove(ENTITY, billPayment.id, same, ME), /belongs to an invoice or bill/i);
});

test("an account deactivated since may stay on the entry, but cannot be added to it", async () => {
  const made = await expense("2026-03-19", 60_000);
  await db.update("accounts", code("6-1300").id, { active: false });
  await db.update("accounts", code("6-9000").id, { active: false });
  try {
    const kept = await M.updateMoneyMove(ENTITY, made.payment.id, { bankAccountId: idr.id, date: "2026-03-19", memo: "Corrected text", lines: [{ accountId: code("6-1300").id, amount: 61_000 }] }, ME);
    assert.equal(side(kept.journal, "6-1300", "debit"), 61_000);
    await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { bankAccountId: idr.id, date: "2026-03-19", memo: "Corrected text", lines: [{ accountId: code("6-9000").id, amount: 61_000 }] }, ME), /inactive/i);
  } finally {
    await db.update("accounts", code("6-1300").id, { active: true });
    await db.update("accounts", code("6-9000").id, { active: true });
  }
});

test("a matched statement line fixes the bank account and the net amount; the split, the texts and the date stay free", async () => {
  const made = await expense("2026-04-02", 250_000);
  await db.insert("bank_transactions", { id: db.newId(), entityId: ENTITY, bankAccountId: idr.id, date: "2026-04-02", description: "TRSF KELUAR", amount: -250_000, hash: "synthetic-1", status: "matched", matchedJournalId: made.journal.id, createdAt: "2026-04-03T00:00:00.000Z" });
  const base = { bankAccountId: idr.id, date: "2026-04-02", memo: "Office supplies", payee: "Toko Contoh" };
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...base, lines: [{ accountId: code("6-1300").id, amount: 260_000 }] }, ME), /explains a bank statement line of .*250[.,]000.*net amount must stay/i);
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...base, bankAccountId: idr2.id, lines: [{ accountId: code("6-1300").id, amount: 250_000 }] }, ME), /bank account cannot change.*unmatch/i);
  const { journal } = await M.updateMoneyMove(ENTITY, made.payment.id, { ...base, date: "2026-04-03", memo: "Supplies and bank fee", lines: [{ accountId: code("6-1300").id, amount: 243_500 }, { accountId: code("6-2000").id, amount: 6_500 }] }, ME);
  assert.equal(side(journal, "1-1100", "credit"), 250_000, "the bank side is what the statement says");
  assert.deepEqual([side(journal, "6-1300", "debit"), side(journal, "6-2000", "debit"), journal.date], [243_500, 6_500, "2026-04-03"]);
  const [line] = await db.list("bank_transactions", { where: { entityId: ENTITY, matchedJournalId: made.journal.id } });
  assert.equal(line.status, "matched", "the statement line stays matched to the same entry");
});

test("a signed-off reconciliation fixes bank account, date and net amount up to its date; accounts and texts can still change", async () => {
  const made = await expense("2026-05-05", 300_000);
  const later = await expense("2026-06-10", 75_000);
  await db.update("bank_accounts", idr.id, { reconciledThrough: "2026-05-31" });
  try {
    const base = { bankAccountId: idr.id, date: "2026-05-05", memo: "Office supplies", payee: "Toko Contoh" };
    await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...base, lines: [{ accountId: code("6-1300").id, amount: 310_000 }] }, ME), /signed off through.*2026|signed off through/i);
    await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...base, date: "2026-05-06", lines: [{ accountId: code("6-1300").id, amount: 300_000 }] }, ME), /signed off/i);
    await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...base, bankAccountId: idr2.id, lines: [{ accountId: code("6-1300").id, amount: 300_000 }] }, ME), /signed off/i);
    // An entry after the sign-off cannot be moved back into the settled period either.
    await assert.rejects(M.updateMoneyMove(ENTITY, later.payment.id, { bankAccountId: idr.id, date: "2026-05-20", memo: "Office supplies", lines: [{ accountId: code("6-1300").id, amount: 75_000 }] }, ME), /signed off/i);
    const ok = await M.updateMoneyMove(ENTITY, made.payment.id, { ...base, memo: "Printer paper", lines: [{ accountId: code("6-9000").id, amount: 300_000 }] }, ME);
    assert.equal(side(ok.journal, "6-9000", "debit"), 300_000);
    assert.equal(ok.journal.memo, "Expense: Printer paper — Toko Contoh");
    // After the sign-off date the entry is free.
    const free = await M.updateMoneyMove(ENTITY, later.payment.id, { bankAccountId: idr.id, date: "2026-06-11", memo: "Office supplies", lines: [{ accountId: code("6-1300").id, amount: 80_000 }] }, ME);
    assert.equal(side(free.journal, "1-1100", "credit"), 80_000);
  } finally {
    await db.update("bank_accounts", idr.id, { reconciledThrough: undefined });
  }
});

test("a locked period refuses the edit, for the entry's own month and for the month it would move to", async () => {
  const made = await expense("2026-07-08", 40_000);
  const same = { bankAccountId: idr.id, memo: "Office supplies", lines: [{ accountId: code("6-1300").id, amount: 41_000 }] };
  await B.lockPeriod(ENTITY, "2026-08");
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...same, date: "2026-08-01" }, ME), /locked|closed/i);
  await B.lockPeriod(ENTITY, "2026-07");
  await assert.rejects(M.updateMoneyMove(ENTITY, made.payment.id, { ...same, date: "2026-07-09" }, ME), /locked|closed/i);
  const j = await journalOf(made.payment);
  assert.deepEqual([j.date, j.revisions, side(j, "1-1100", "credit")], ["2026-07-08", undefined, 40_000]);
  assert.equal((await db.get("payments", made.payment.id))!.amount, 40_000, "the payment did not move either");
});

test("reconciliation ticks: kept when only the expense side changes, dropped when the bank line changes", async () => {
  const made = await expense("2026-09-03", 90_000);
  await db.update("journal_entries", made.journal.id, { bankCleared: { [code("1-1100").id]: "2026-09-30" } as never });
  const texts = await M.updateMoneyMove(ENTITY, made.payment.id, { bankAccountId: idr.id, date: "2026-09-03", memo: "Stationery", lines: [{ accountId: code("6-9000").id, amount: 90_000 }] }, ME);
  assert.ok(texts.journal.bankCleared, "the bank line did not change: the tick stays");
  const amount = await M.updateMoneyMove(ENTITY, made.payment.id, { bankAccountId: idr.id, date: "2026-09-03", memo: "Stationery", lines: [{ accountId: code("6-9000").id, amount: 95_000 }] }, ME);
  assert.equal(amount.journal.bankCleared, undefined, "the statement movement is no longer the same");
  assert.equal((await db.get("journal_entries", made.journal.id))!.bankCleared, undefined, "and the stored entry lost the tick too");
  assert.equal(amount.journal.revisions?.length, 2);
});

test("an asset registered from an expense follows the edited line", async () => {
  const made = await M.recordMoneyMove(ENTITY, { kind: "expense", bankAccountId: idr.id, date: "2026-10-02", payee: "Toko Komputer", memo: "Laptop", lines: [{ accountId: code("1-2300").id, description: "Laptop kantor", amount: 18_000_000 }] }, "user-1");
  assert.equal(made.assets.length, 1);
  const edited = await M.updateMoneyMove(ENTITY, made.payment.id, { bankAccountId: idr.id, date: "2026-10-04", payee: "Toko Komputer", memo: "Laptop", lines: [{ accountId: code("1-2300").id, description: "Laptop kantor", amount: 18_500_000 }] }, ME);
  assert.equal(edited.assets.updated, 1);
  const asset = (await db.get("fixed_assets", made.assets[0].id))!;
  assert.deepEqual([asset.cost, asset.acquisitionDate], [18_500_000, "2026-10-04"]);
});

test("journal rules: a bank entry is not editable from the journal form; only its document rewrites it, keeping its source", async () => {
  const made = await expense("2026-11-03", 30_000);
  const j = await journalOf(made.payment);
  assert.match(P.editProblem(j) ?? "", /./, "the journal's own edit refuses a generated entry");
  const input = { date: j.date, memo: "Changed", source: j.source, lines: j.lines };
  await assert.rejects(P.updateJournal(ENTITY, j.id, input, ME), /./);
  assert.throws(() => P.applyJournalEdit(j, { ...input, source: "manual" }, { at: "2026-11-04T00:00:00.000Z" }, { generated: true }), /keeps its source/i);
  assert.throws(() => P.applyJournalEdit({ ...j, status: "void" }, input, { at: "2026-11-04T00:00:00.000Z" }, { generated: true }), /voided/i);
  assert.throws(() => P.applyJournalEdit(j, { ...input, lines: [{ ...j.lines[0], debit: j.lines[0].debit + 1 }, ...j.lines.slice(1)] }, { at: "2026-11-04T00:00:00.000Z" }, { generated: true }), /./, "an unbalanced rewrite is refused");
  const next = P.applyJournalEdit(j, input, { at: "2026-11-04T00:00:00.000Z", byName: "Tester" }, { generated: true });
  assert.deepEqual([next.source, next.memo, next.number, next.revisions?.length], ["bank", "Changed", j.number, 1]);
  assert.equal(j.revisions, undefined, "the entry passed in is not mutated");
});
