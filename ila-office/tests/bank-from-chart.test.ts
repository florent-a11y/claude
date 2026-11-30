import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAccounts } from "../lib/coa";
import { bankDetailsFromName, chartBanksToLink } from "../lib/bank-from-chart";
import type { Account, JournalEntry } from "../lib/types";

/**
 * Bank accounts that are already in the chart of accounts (a chart migrated from QuickBooks) get their place under
 * Bank and Reconciliation by themselves: the rules (lib/bank-from-chart.ts, pure) and the store side on the file
 * backend (lib/bank-accounts.ts `linkChartBanks`). Synthetic data only. lib/db.ts reads ILA_DATA_DIR when it is
 * first loaded, so the temp directory is set before any store module is imported (they are imported in `before`;
 * lib/coa.ts and lib/bank-from-chart.ts reach no store), and the Supabase variables are removed so a developer's
 * environment can never be written to.
 */

const DIR = mkdtempSync(path.join(os.tmpdir(), "ila-chart-banks-"));
process.env.ILA_DATA_DIR = DIR;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

let seq = 0;
const ENTITY = "ent-chart";
/** The standard chart, plus accounts as a QuickBooks migration adds them. */
function chart(): Account[] {
  const standard = buildAccounts(ENTITY, () => `acc-${++seq}`);
  const like = standard.find((a) => a.code === "1-1100")!;
  const add = (code: string, name: string, over: Partial<Account> = {}): Account => ({ ...like, id: `acc-${++seq}`, code, name, nameId: undefined, qboName: name, ...over });
  return [
    ...standard,
    add("1-1010", "Cash and cash equivalents", { subtype: "cash" }),
    add("1-1120", "Mandiri 1450016808475"), add("1-1130", "OCBC - USD"), add("1-1140", "Bank OCBC (EUR)"), add("1-1150", "Shareholder Receivable"),
    add("1-1160", "BRI Valas"), add("1-1170", "Bank Lama", { active: false }), add("1-1180", "Bank Contoh Baru", { qboName: undefined }),
  ];
}
const entry = (accountId: string, n = 1, currency?: string): JournalEntry[] => Array.from({ length: n }, (_, i) => ({
  id: `je-${accountId}-${i}-${++seq}`, entityId: ENTITY, number: `JE-${seq}`, date: "2026-10-05", period: "2026-10", memo: "x", source: "manual", status: "posted", createdAt: "2026-10-05T00:00:00Z",
  lines: [{ accountId, accountCode: "x", debit: 100, credit: 0, ...(currency ? { currency, fxAmount: 1, fxRate: 100 } : {}) }, { accountId: "other", accountCode: "y", debit: 0, credit: 100 }],
} as JournalEntry));

test("which accounts of the chart are bank accounts in use", () => {
  const accounts = chart();
  const id = (code: string) => accounts.find((a) => a.code === code)!.id;
  const plan = chartBanksToLink({ accounts, banks: [], entries: [...entry(id("1-1160"), 5, "USD"), ...entry(id("1-1160"), 2)] });
  assert.deepEqual(plan.map((p) => [p.name, p.currency]), [
    ["Mandiri 1450016808475", "IDR"], ["OCBC - USD", "USD"], ["Bank OCBC (EUR)", "EUR"], ["BRI Valas", "USD"], ["Bank Contoh Baru", "IDR"],
  ], "the banks of the imported chart and the one added by hand, in code order; the currency from the name, else from what was posted");
  const mandiri = plan[0];
  assert.deepEqual([mandiri.accountId, mandiri.bankName, mandiri.accountNumber], [id("1-1120"), "Mandiri", "1450016808475"]);
  const names = plan.map((p) => p.name);
  for (const out of ["Bank IDR", "Bank USD", "Cash on hand", "Cash and cash equivalents", "Shareholder Receivable", "Bank Lama"]) assert.equal(names.includes(out), false, `${out} is left out`);
});

test("the standard placeholders and the cash accounts come in once something was posted on them", () => {
  const accounts = chart();
  const id = (code: string) => accounts.find((a) => a.code === code)!.id;
  const entries = [...entry(id("1-1000")), ...entry(id("1-1010"), 3), ...entry(id("1-1110"))];
  const plan = chartBanksToLink({ accounts, banks: [], entries, baseCurrency: "IDR" });
  const got = Object.fromEntries(plan.map((p) => [p.name, p.currency]));
  assert.deepEqual([got["Cash on hand"], got["Cash and cash equivalents"], got["Bank USD"], got["Bank IDR"]], ["IDR", "IDR", "USD", undefined]);
  // A draft or a void entry is not use.
  const draft = entry(id("1-1100")).map((e) => ({ ...e, status: "void" as const }));
  assert.equal(chartBanksToLink({ accounts, banks: [], entries: draft }).some((p) => p.name === "Bank IDR"), false);
  // Mostly rupiah lines with a few foreign ones: the account stays in the entity's currency.
  const mixed = chartBanksToLink({ accounts, banks: [], entries: [...entry(id("1-1160"), 1, "USD"), ...entry(id("1-1160"), 4)] }).find((p) => p.name === "BRI Valas");
  assert.equal(mixed?.currency, "IDR");
});

test("an account that has its bank account record, active or not, is not proposed again", () => {
  const accounts = chart();
  const id = (code: string) => accounts.find((a) => a.code === code)!.id;
  const plan = chartBanksToLink({ accounts, banks: [{ accountId: id("1-1120") }, { accountId: id("1-1130") }], entries: [] });
  assert.deepEqual(plan.map((p) => p.name), ["Bank OCBC (EUR)", "BRI Valas", "Bank Contoh Baru"]);
  assert.deepEqual(chartBanksToLink({ accounts: accounts.filter((a) => a.subtype !== "bank" && a.subtype !== "cash"), banks: [], entries: [] }), []);
});

test("the bank and the account number carried by a name", () => {
  assert.deepEqual(bankDetailsFromName("Mandiri 1450016808475"), { bankName: "Mandiri", accountNumber: "1450016808475" });
  assert.deepEqual(bankDetailsFromName("BANK OCBC - IDR"), { bankName: "OCBC", accountNumber: undefined });
  assert.deepEqual(bankDetailsFromName("Danamon - EUR 003612345678"), { bankName: "Danamon", accountNumber: "003612345678" });
  assert.deepEqual(bankDetailsFromName("Petty cash 2026"), { bankName: undefined, accountNumber: undefined }, "a year is not an account number");
  assert.deepEqual(bankDetailsFromName("Brilliant savings"), { bankName: undefined, accountNumber: undefined }, "BRI inside a word is not the bank");
});

// ---------- Store side ----------

let db: typeof import("../lib/db").db;
let K: typeof import("../lib/bank-accounts");
let I: typeof import("../lib/invoice-settings-services");
let B: typeof import("../lib/books");
let accounts: Account[];
const code = (c: string) => accounts.find((a) => a.code === c)!;

before(async () => {
  ({ db } = await import("../lib/db"));
  K = await import("../lib/bank-accounts");
  I = await import("../lib/invoice-settings-services");
  B = await import("../lib/books");
  await db.insert("entities", { id: ENTITY, name: "PT Contoh Migrasi", legalName: "PT Contoh Migrasi", type: "pt_pma", country: "ID", isOwn: false, baseCurrency: "IDR", fiscalYearStartMonth: 1, tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: true, payroll: false }, status: "active", createdAt: "2026-01-01T00:00:00.000Z" } as never);
  accounts = chart();
  await db.insertMany("accounts", accounts);
});
after(() => rmSync(DIR, { recursive: true, force: true }));

test("the banks of the chart get their record once, tied to the account that was already there", async () => {
  const made = await K.linkChartBanks(ENTITY);
  assert.deepEqual(made.map((b) => [b.name, b.currency, b.accountId, b.active, b.fromChart]), [
    ["Mandiri 1450016808475", "IDR", code("1-1120").id, true, true], ["OCBC - USD", "USD", code("1-1130").id, true, true], ["Bank OCBC (EUR)", "EUR", code("1-1140").id, true, true],
    ["BRI Valas", "IDR", code("1-1160").id, true, true], ["Bank Contoh Baru", "IDR", code("1-1180").id, true, true],
  ]);
  assert.equal(made[0].id, `chart-${code("1-1120").id}`);
  assert.equal((await db.list("accounts", { where: { entityId: ENTITY } })).length, accounts.length, "no account was added to the chart");
  assert.deepEqual(await K.linkChartBanks(ENTITY), [], "a second call makes nothing");
  assert.equal((await db.list("bank_accounts", { where: { entityId: ENTITY } })).length, 5);

  // Deactivated by the team (not a bank account after all): it is not connected again.
  await db.update("bank_accounts", made[4].id, { active: false });
  assert.deepEqual(await K.linkChartBanks(ENTITY), []);
  // An account created by hand on a GL account of the chart is respected too.
  const cash = await B.createBankAccount(ENTITY, { name: "Kas kecil", currency: "IDR", accountId: code("1-1000").id });
  assert.deepEqual(await K.linkChartBanks(ENTITY), []);
  assert.equal((await db.list("bank_accounts", { where: { entityId: ENTITY } })).filter((b) => b.accountId === cash.accountId).length, 1);
  // The audit trail shows the connection like any other creation.
  assert.equal((await db.list("audit_log", { where: (e) => e.table === "bank_accounts" && e.action === "create" && e.docId === made[0].id })).length, 1);
});

test("on invoices, an account taken from the chart is printed once it has an account number", async () => {
  const listed = (await I.invoiceBanks(ENTITY)).map((b) => b.name).sort();
  assert.deepEqual(listed, ["Kas kecil", "Mandiri 1450016808475"], "the one with a number, and the one typed in by hand; not the deactivated one, nor those without a number");
  await db.update("bank_accounts", `chart-${code("1-1130").id}`, { accountNumber: "0098765432" });
  assert.ok((await I.invoiceBanks(ENTITY)).some((b) => b.name === "OCBC - USD"));
});

// ---------- A foreign-currency account whose history is in rupiah ----------

test("the books balance of a foreign-currency account: rupiah-only history is not read as dollars; an opening balance stands in for it", async () => {
  const { booksBalance, buildReconciliation } = await import("../lib/reconciliation");
  const usd = { id: "bank-usd", entityId: ENTITY, accountId: "gl-usd", name: "OCBC - USD", currency: "USD", active: true };
  const je = (id: string, date: string, idr: number, fx?: { fxAmount: number; fxRate: number }): JournalEntry => ({
    id, entityId: ENTITY, number: id, date, period: date.slice(0, 7), memo: id, source: "manual", status: "posted", createdAt: `${date}T00:00:00Z`,
    lines: [{ accountId: "gl-usd", accountCode: "1-1130", debit: Math.max(idr, 0), credit: Math.max(-idr, 0), ...(fx ? { currency: "USD", ...fx } : {}) }, { accountId: "other", accountCode: "3-1000", debit: Math.max(-idr, 0), credit: Math.max(idr, 0) }],
  } as JournalEntry);
  const history = [je("h1", "2026-08-10", 160_000_000), je("h2", "2026-09-12", -32_000_000), je("h3", "2026-10-20", 8_000_000)];
  assert.deepEqual(booksBalance(usd, history, "2026-10-31"), { amount: 0, approximate: true, unknown: 3, from: undefined }, "nothing is known in dollars, and nothing is invented");

  const withOpening = { ...usd, openingBalance: 8_500.25, openingDate: "2026-10-31" };
  const later = [...history, je("n1", "2026-11-05", 3_250_000, { fxAmount: 200, fxRate: 16_250 }), je("n2", "2026-11-20", -1_600_000, { fxAmount: 100, fxRate: 16_000 }), je("n3", "2026-11-25", 500_000)];
  assert.deepEqual(booksBalance(withOpening, later, "2026-11-30"), { amount: 8_600.25, approximate: true, unknown: 1, from: "2026-10-31" }, "opening balance plus what was posted since; a later rupiah-only entry is still flagged");
  assert.deepEqual(booksBalance(withOpening, later, "2026-11-10"), { amount: 8_700.25, approximate: false, unknown: 0, from: "2026-10-31" });
  assert.equal(booksBalance(withOpening, later, "2026-09-30").from, undefined, "before the opening date the opening balance says nothing");
  // An account whose entries all carry their dollar amount keeps the plain sum: the opening balance is not added on top.
  const clean = [je("c1", "2026-10-01", 16_000_000, { fxAmount: 1_000, fxRate: 16_000 }), je("c2", "2026-11-05", 3_250_000, { fxAmount: 200, fxRate: 16_250 })];
  assert.deepEqual(booksBalance(withOpening, clean, "2026-11-30"), { amount: 1_200, approximate: false, unknown: 0, from: undefined });
  // A rupiah account is exact, whatever opening balance it carries.
  assert.deepEqual(booksBalance({ ...withOpening, currency: "IDR" }, history, "2026-10-31"), { amount: 136_000_000, approximate: false, unknown: 0, from: undefined });

  // The reconciliation: the balance starts at the opening, and the history before it is not listed as open items.
  const r = buildReconciliation({ bank: withOpening as never, transactions: [], entries: later, period: "2026-11" });
  assert.deepEqual([r.ledgerBalance, r.ledgerUnknown, r.ledgerFrom, r.currency], [8_600.25, 1, "2026-10-31", "USD"]);
  assert.deepEqual(r.unpresentedLedger.map((i) => i.id), ["n1", "n2", "n3"]);
  const before = buildReconciliation({ bank: usd as never, transactions: [], entries: later, period: "2026-11" });
  assert.deepEqual([before.ledgerBalance, before.ledgerUnknown, before.ledgerFrom], [100, 4, undefined]);
});

test("the opening balance of an account can be set, needs its date, and can be removed", async () => {
  const id = `chart-${code("1-1130").id}`;
  await assert.rejects(K.updateBankAccountDetails(ENTITY, id, { openingBalance: 8_500.25 }), /date of the opening balance/i);
  await assert.rejects(K.updateBankAccountDetails(ENTITY, id, { openingBalance: Number.NaN, openingDate: "2026-10-31" }), /opening balance is an amount/i);
  await assert.rejects(K.updateBankAccountDetails(ENTITY, id, { openingDate: "31/10/2026" }), /opening date is a date/i);
  const set = await K.updateBankAccountDetails(ENTITY, id, { openingBalance: 8_500.25, openingDate: "2026-10-31" });
  assert.deepEqual([set.openingBalance, set.openingDate, set.currency, set.name], [8_500.25, "2026-10-31", "USD", "OCBC - USD"]);
  const cleared = await K.updateBankAccountDetails(ENTITY, id, { openingBalance: null, openingDate: null });
  assert.deepEqual([cleared.openingBalance, cleared.openingDate], [undefined, undefined]);
});
