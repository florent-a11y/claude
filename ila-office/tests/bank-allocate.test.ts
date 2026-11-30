import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAccounts } from "../lib/coa";
import { suggestAccounts, usableName, wordingOf, wordingSimilarity, type AllocAccount, type AllocContext } from "../lib/bank-allocate";
import type { Account, BankAccount, BankTransaction } from "../lib/types";

/**
 * Account suggestions for bank statement lines: the rules (lib/bank-allocate.ts, pure) and the store side on the
 * file backend (lib/bank-allocate-services.ts: what the books teach, and the bulk booking). Synthetic data only.
 * lib/db.ts reads ILA_DATA_DIR when it is first loaded, so the temp directory is set before any store module is
 * imported (they are imported in `before`; lib/coa.ts and lib/bank-allocate.ts reach no store), and the Supabase
 * variables are removed so a developer's environment can never be written to.
 */

const DIR = mkdtempSync(path.join(os.tmpdir(), "ila-allocate-"));
process.env.ILA_DATA_DIR = DIR;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

let seq = 0;
const chart: Account[] = buildAccounts("ent-x", () => `acc-${++seq}`);
const code = (c: string, list: Account[] = chart) => list.find((a) => a.code === c)!;
const ctx = (over: Partial<AllocContext> = {}): AllocContext => ({ accounts: chart, examples: [], names: [], exclude: [code("1-1100").id, code("1-1110").id, code("1-1000").id], ...over });
const one = (description: string, amount: number, c: AllocContext = ctx()) => suggestAccounts([{ id: "t", description, amount }], c).get("t");
const codeOf = (id?: string) => chart.find((a) => a.id === id)?.code;

test("the wording of a line: no references, no figures, no month names", () => {
  assert.deepEqual(wordingOf("OVERBOOKING SI/Management Service October 2026 ref 00123-AB9"), ["OVERBOOKING", "SI", "MANAGEMENT", "SERVICE"]);
  assert.deepEqual(wordingOf("Iuran Keanggotaan Asosiasi Oktober"), wordingOf("IURAN keanggotaan asosiasi NOVEMBER"));
  assert.equal(wordingSimilarity(["A", "B", "C"], ["A", "B", "C"]), 1);
  assert.equal(wordingSimilarity(["A", "B", "C", "D"], ["A", "B", "C"]), 0.75);
  assert.equal(wordingSimilarity([], ["A"]), 0);
  assert.deepEqual([usableName("BUDI SANTOSO"), usableName("CONTOH"), usableName("PLN"), usableName("A B")], [true, true, false, false]);
});

test("bank wording goes to the account of the standard chart named for it", () => {
  const cases: Array<[string, number, string | undefined, string]> = [
    ["BIAYA ADM/ADMIN FEE", -15_000, "6-2000", "Bank charge"],
    ["BIAYA TRANSFER BI FAST", -2_500, "6-2000", "Bank charge"],
    ["JASA REKENING/ACCOUNT INTEREST", 12_256, "7-1000", "Interest received"],
    ["BUNGA GIRO/CURRENT ACCOUNT INTEREST", 150_400.33, "7-1000", "Interest received"],
    ["PAJAK/TAX", -2_451, "9-1100", "Tax on interest"],
    ["PAJAK BUNGA/INTEREST TAX", -30_080.07, "9-1100", "Tax on interest"],
    ["Transfer Keluar BI Fast/ Berita : salary oktober", -10_000_000, "6-1000", "Salary"],
    ["PEMBAYARAN BPJS KETENAGAKERJAAN 0012", -1_250_000, "2-1400", "BPJS"],
    ["Pembayaran Tagihan Listrik PLN 5512", -1_250_000.25, "6-1200", "Electricity"],
    ["INDIHOME 1122334455", -450_000, "6-1200", "Internet or phone"],
    ["SEWA KANTOR TERMIN 2", -40_000_000, "6-1100", "Rent"],
  ];
  for (const [description, amount, expected, why] of cases) {
    const s = one(description, amount);
    assert.deepEqual([codeOf(s?.accountId), s?.why, s?.confidence, s?.signal], [expected, why, "medium", "wording"], description);
  }
  // The direction matters: a charge refunded is not a bank charge, interest paid is not interest received.
  assert.equal(one("BIAYA ADM/ADMIN FEE", 15_000), undefined);
  assert.equal(one("BUNGA PINJAMAN/LOAN INTEREST", -500_000), undefined);
  // Nothing recognisable: no suggestion rather than a guess.
  assert.equal(one("OVERBOOKING SI/PT CONTOH KLIEN/INV 0042", 12_500_000), undefined);
  assert.equal(one("SETORAN TUNAI", 0), undefined);
});

test("a chart migrated from elsewhere: the account is found by its own name, and nothing is suggested when it has none", () => {
  const acc = (id: string, c: string, name: string, type: string): AllocAccount => ({ id, code: c, name, type, active: true });
  const other = [acc("b", "1000", "Bank Contoh", "asset"), acc("f", "6400", "Bank Fees & Charges", "expense"), acc("i", "7000", "Interest Earned", "revenue"), acc("x", "8100", "Interest Expense", "expense"), acc("p", "6000", "Payroll Expenses", "expense"), acc("r", "4100", "Rental Income", "revenue")];
  const c: AllocContext = { accounts: other, examples: [], names: [], exclude: ["b"] };
  assert.equal(one("MONTHLY FEE", -50_000, c)?.accountId, "f");
  assert.equal(one("JASA GIRO", 8_000, c)?.accountId, "i", "interest received is income, never the interest expense account");
  assert.equal(one("GAJI KARYAWAN", -9_000_000, c)?.accountId, "p");
  assert.equal(one("SEWA RUKO", -9_000_000, c), undefined, "this chart has a rental income account but no rent expense");
  assert.equal(one("PAJAK/TAX", -1_600, c), undefined);
  assert.equal(one("MONTHLY FEE", -50_000, { ...c, accounts: other.map((a) => (a.id === "f" ? { ...a, active: false } : a)) }), undefined, "an inactive account is never suggested");
});

test("lines booked before decide first: same wording, same direction", () => {
  const dues = code("6-9000").id, fees = code("6-2000").id;
  const examples = [
    { description: "IURAN KEANGGOTAAN ASOSIASI SEPTEMBER 0091", amount: -500_000, accountId: dues },
    { description: "IURAN KEANGGOTAAN ASOSIASI OKTOBER 0102", amount: -500_000, accountId: dues },
  ];
  const s = one("Iuran Keanggotaan Asosiasi November 0117", -500_000, ctx({ examples }));
  assert.deepEqual([s?.accountId, s?.confidence, s?.signal, s?.why], [dues, "high", "history", "Same wording booked here twice before"]);
  assert.equal(one("Iuran Keanggotaan Asosiasi November", 500_000, ctx({ examples })), undefined, "money in with the wording of money out is another kind of line");
  // History wins over the wording rule: this entity books its admin fee elsewhere.
  const own = one("BIAYA ADM/ADMIN FEE", -15_000, ctx({ examples: [{ description: "BIAYA ADM/ADMIN FEE", amount: -15_000, accountId: dues }] }));
  assert.deepEqual([own?.accountId, own?.signal, own?.why], [dues, "history", "Same wording booked here once before"]);
  // Booked to two accounts: the majority, and no longer "high".
  const mixed = one("IURAN KEANGGOTAAN ASOSIASI", -1, ctx({ examples: [...examples, { ...examples[0], accountId: dues }, { ...examples[0], accountId: fees }] }));
  assert.deepEqual([mixed?.accountId, mixed?.confidence], [dues, "medium"]);
  // Split evenly: no answer from history, and no wording rule applies either.
  assert.equal(one("IURAN KEANGGOTAAN ASOSIASI", -1, ctx({ examples: [examples[0], { ...examples[1], accountId: fees }] })), undefined);
  // An example on an account that may not be suggested (the bank's own) is ignored.
  assert.equal(one("IURAN KEANGGOTAAN ASOSIASI", -1, ctx({ examples: [{ ...examples[0], accountId: code("1-1100").id }] })), undefined);
});

test("the other party named in the description points to the account it was booked to", () => {
  const consulting = code("6-1300").id, salary = code("6-1000").id, revenue = code("4-1000").id;
  const names = [
    { name: "Budi Santoso", in: false, accountId: salary, count: 6 },
    { name: "Budi Santoso", in: false, accountId: consulting, count: 1 },
    { name: "PT Contoh Klien", in: true, accountId: revenue, count: 3 },
    { name: "Toko", in: false, accountId: consulting, count: 9 },
    { name: "Siti Rahma", in: false, accountId: consulting, count: 1 },
  ];
  const s = one("Transfer Keluar BI Fast/ Berita : BUDI SANTOSO/cost reimbursement", -5_000_000, ctx({ names }));
  assert.deepEqual([s?.accountId, s?.signal, s?.confidence, s?.why], [salary, "name", "medium", "Budi Santoso was booked here 6 times"]);
  assert.equal(one("OVERBOOKING SI/PT CONTOH KLIEN/INV 0042", 12_500_000, ctx({ names }))?.accountId, revenue);
  assert.equal(one("OVERBOOKING SI/PT CONTOH KLIEN/REFUND", -12_500_000, ctx({ names })), undefined, "the same party paying out says nothing about money in");
  assert.equal(one("TOKO BANGUNAN JAYA", -100_000, ctx({ names })), undefined, "a short single word is not a name to go by");
  assert.equal(one("TRANSFER SITI RAHMA", -100_000, ctx({ names })), undefined, "seen once is not a habit");
  assert.equal(one("TRANSFER BUDI SANTOSOWATI", -100_000, ctx({ names })), undefined, "the name must stand as whole words");
});

// ---------- Store side ----------

let db: typeof import("../lib/db").db;
let B: typeof import("../lib/books");
let M: typeof import("../lib/money-moves");
let S: typeof import("../lib/bank-allocate-services");
let accounts: Account[];
let bank: BankAccount;
const ENTITY = "ent-allocate";
const acct = (c: string) => accounts.find((a) => a.code === c)!;
let n = 0;
const line = (date: string, description: string, amount: number, over: Partial<BankTransaction> = {}): Promise<BankTransaction> =>
  db.insert("bank_transactions", { id: db.newId(), entityId: ENTITY, bankAccountId: bank.id, date, description, amount, hash: `synthetic-${++n}`, status: "unmatched", createdAt: "2026-11-01T00:00:00.000Z", ...over });

before(async () => {
  ({ db } = await import("../lib/db"));
  B = await import("../lib/books");
  M = await import("../lib/money-moves");
  S = await import("../lib/bank-allocate-services");
  await db.insert("entities", { id: ENTITY, name: "PT Contoh Alokasi", legalName: "PT Contoh Alokasi", type: "pt_pma", country: "ID", isOwn: false, baseCurrency: "IDR", fiscalYearStartMonth: 1, tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: true, payroll: false }, status: "active", createdAt: "2026-01-01T00:00:00.000Z" } as never);
  accounts = buildAccounts(ENTITY, () => db.newId());
  await db.insertMany("accounts", accounts);
  bank = await B.createBankAccount(ENTITY, { name: "Bank Contoh IDR", currency: "IDR", accountId: acct("1-1100").id });
});
after(() => rmSync(DIR, { recursive: true, force: true }));

test("ticked lines are booked in one pass: entries dated and worded as the lines, each line matched", async () => {
  const fee = await line("2026-10-25", "BIAYA ADM/ADMIN FEE", -15_000);
  const interest = await line("2026-10-25", "JASA REKENING/ACCOUNT INTEREST", 12_256.5);
  const dues = await line("2026-10-28", "IURAN KEANGGOTAAN ASOSIASI OKTOBER 0102", -500_000);
  const r = await S.allocateBankLines(ENTITY, bank.id, [{ txId: fee.id, accountId: acct("6-2000").id }, { txId: interest.id, accountId: acct("7-1000").id }, { txId: dues.id, accountId: acct("6-9000").id }], "user-1");
  assert.deepEqual(r, { booked: 3, failed: [] });
  const stored = await db.getMany("bank_transactions", [fee.id, interest.id, dues.id]);
  for (const t of stored.values()) assert.deepEqual([t.status, t.matchedDocument?.type, Boolean(t.matchedJournalId)], ["matched", "journal", true]);
  const j = (await db.get("journal_entries", stored.get(fee.id)!.matchedJournalId!))!;
  assert.deepEqual([j.date, j.memo, j.source, j.sourceId, j.status, j.createdByUserId], ["2026-10-25", "BIAYA ADM/ADMIN FEE", "bank", fee.id, "posted", "user-1"]);
  assert.deepEqual(j.lines.map((l) => [l.accountCode, l.debit, l.credit]), [["6-2000", 15_000, 0], ["1-1100", 0, 15_000]], "money out: Dr the account / Cr the bank");
  const ji = (await db.get("journal_entries", stored.get(interest.id)!.matchedJournalId!))!;
  assert.deepEqual(ji.lines.map((l) => [l.accountCode, l.debit, l.credit]), [["1-1100", 12_256.5, 0], ["7-1000", 0, 12_256.5]], "money in: Dr the bank / Cr the account, cents kept");
  assert.match(j.number, /^JE-2026-\d{4}$/);
});

test("what cannot be booked is reported and left unmatched; the rest is booked", async () => {
  const good = await line("2026-11-03", "BIAYA ADM/ADMIN FEE", -15_000);
  const done = await line("2026-11-03", "SUDAH DICOCOKKAN", -1_000, { status: "matched" });
  const toBank = await line("2026-11-04", "PINDAH DANA", -2_000_000);
  const locked = await line("2026-08-04", "BIAYA ADM/ADMIN FEE", -15_000);
  const inactive = await line("2026-11-05", "LAIN LAIN", -5_000);
  await B.lockPeriod(ENTITY, "2026-08");
  await db.update("accounts", acct("8-1000").id, { active: false });
  const r = await S.allocateBankLines(ENTITY, bank.id, [
    { txId: good.id, accountId: acct("6-2000").id }, { txId: done.id, accountId: acct("6-2000").id }, { txId: toBank.id, accountId: acct("1-1000").id },
    { txId: locked.id, accountId: acct("6-2000").id }, { txId: inactive.id, accountId: acct("8-1000").id }, { txId: "nope", accountId: acct("6-2000").id },
  ]);
  assert.equal(r.booked, 1);
  const why = Object.fromEntries(r.failed.map((f) => [f.txId, f.message]));
  assert.match(why[done.id], /already matched/);
  assert.match(why[toBank.id], /bank or cash account.*transfer/);
  assert.match(why[locked.id], /2026-08 is locked/);
  assert.match(why[inactive.id], /not an active account/);
  assert.match(why.nope, /not found/);
  const after = await db.getMany("bank_transactions", [good.id, toBank.id, locked.id, inactive.id]);
  assert.deepEqual([good.id, toBank.id, locked.id, inactive.id].map((id) => after.get(id)!.status), ["matched", "unmatched", "unmatched", "unmatched"]);
  assert.deepEqual(await S.allocateBankLines(ENTITY, bank.id, []), { booked: 0, failed: [] });
  await assert.rejects(S.allocateBankLines("ent-other", bank.id, [{ txId: good.id, accountId: acct("6-2000").id }]), /bank account not found/i);
});

test("the books teach the next import: lines booked before, and the parties of past journals", async () => {
  // An expense recorded from a statement line (a money move), and manual journals that name a party.
  const paid = await line("2026-10-10", "Transfer Keluar BI Fast/ Berita : ANDI WIJAYA/jasa konsultan", -3_000_000);
  await M.recordMoneyMove(ENTITY, { kind: "expense", bankAccountId: bank.id, date: "2026-10-10", payee: "Andi Wijaya", memo: "Consultant", lines: [{ accountId: acct("6-1300").id, amount: 3_000_000 }], bankTransactionId: paid.id }, "user-1");
  const P = await import("../lib/posting");
  for (const date of ["2026-07-28", "2026-09-28"]) {
    await P.postJournal(ENTITY, { date, memo: "Salary Rina Kusuma", source: "manual", lines: [
      { accountId: acct("6-1000").id, accountCode: "6-1000", debit: 8_000_000, credit: 0, counterpartyName: "Rina Kusuma" },
      { accountId: acct("1-1100").id, accountCode: "1-1100", debit: 0, credit: 8_000_000, counterpartyName: "Rina Kusuma" },
    ] });
  }
  // A receipt on an invoice says nothing about the account of a bank line: it is not learned.
  const draft = await B.createInvoice(ENTITY, { customer: { type: "other", name: "PT Klien Contoh" }, date: "2026-10-02", dueDate: "2026-10-16", currency: "IDR", fxRate: 1, lines: [{ description: "Advisory", qty: 1, unitPrice: 2_000_000, accountId: acct("4-1000").id, taxCode: "none" }] } as never);
  const inv = await B.postInvoice(ENTITY, draft.id);
  const received = await line("2026-10-12", "OVERBOOKING SI/PT KLIEN CONTOH/INV", 2_000_000);
  await B.recordReceipt(ENTITY, { invoiceId: inv.id, bankAccountId: bank.id, date: "2026-10-12", amount: 2_000_000, bankTransactionId: received.id });

  const learned = S.learnFromBooks({ accounts, banks: [bank], transactions: await db.list("bank_transactions", { where: { entityId: ENTITY } }), journals: await db.list("journal_entries", { where: { entityId: ENTITY } }) });
  assert.ok(learned.examples.some((e) => /ANDI WIJAYA/.test(e.description) && e.accountId === acct("6-1300").id), "the expense recorded from a statement line");
  assert.ok(learned.examples.some((e) => e.description === "IURAN KEANGGOTAAN ASOSIASI OKTOBER 0102" && e.accountId === acct("6-9000").id), "the lines booked in bulk earlier");
  assert.equal(learned.examples.some((e) => /KLIEN CONTOH/.test(e.description)), false, "an invoice receipt is not an example");
  assert.deepEqual(learned.names.filter((x) => x.name === "Rina Kusuma").map((x) => [x.in, x.accountId, x.count]), [[false, acct("6-1000").id, 2]]);
  assert.ok(learned.money.has(acct("1-1100").id) && learned.money.has(acct("1-1000").id));

  // The next statement: each new line gets its account from what was learned.
  const next = [
    await line("2026-11-25", "BIAYA ADM/ADMIN FEE", -15_000),
    await line("2026-11-28", "Iuran Keanggotaan Asosiasi November 0117", -500_000),
    await line("2026-11-28", "Transfer Keluar BI Fast/ Berita : RINA KUSUMA/november", -8_000_000),
    await line("2026-11-29", "Transfer Keluar BI Fast/ Berita : ANDI WIJAYA/jasa konsultan", -3_500_000),
    await line("2026-11-30", "SETORAN TIDAK DIKENAL 7781", 1_234_567),
  ];
  const { suggestions } = await S.suggestForBank(ENTITY, bank, next);
  const got = (i: number) => { const s = suggestions.get(next[i].id); return s ? [accounts.find((a) => a.id === s.accountId)?.code, s.signal, s.confidence] : undefined; };
  assert.deepEqual(got(0), ["6-2000", "history", "high"], "booked twice before with the same wording");
  assert.deepEqual(got(1), ["6-9000", "history", "high"]);
  assert.deepEqual(got(2), ["6-1000", "name", "medium"]);
  assert.deepEqual(got(3), ["6-1300", "history", "high"]);
  assert.equal(got(4), undefined, "nothing says where an unknown deposit goes");
  assert.equal((await S.suggestForBank(ENTITY, bank, [])).suggestions.size, 0);
});
