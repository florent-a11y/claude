import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Account, BankAccount, BankTransaction } from "../lib/types";

/**
 * Payroll, the tax calendar, withholding slips, the VAT register, fixed assets and transfers as a bot is given them
 * (lib/bot-tools-office.ts), on the file backend. Synthetic data only. lib/db.ts reads ILA_DATA_DIR when it is first
 * loaded, so the temp directory is set before any store module is imported (they are imported in `before`).
 */

const DIR = mkdtempSync(path.join(os.tmpdir(), "ila-bot-office-"));
process.env.ILA_DATA_DIR = DIR;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.RESEND_API_KEY;
process.env.TWO_FACTOR_KEY = "test-key-for-sealing-only-0004";

const ENTITY = "ent-office";
const CO = "PT Contoh Jasa";
type ApiKey = import("../lib/api-keys").ApiKey;
let db: typeof import("../lib/db").db;
let B: typeof import("../lib/books");
let K: typeof import("../lib/api-keys");
let A: typeof import("../lib/bot-api");
let H: typeof import("../lib/bot-http");
let T: typeof import("../lib/bot-tools");
let today: string;
let accounts: Account[];
let bank: BankAccount, savings: BankAccount, usd: BankAccount;
let readKey: ApiKey, recKey: ApiKey, admin: ApiKey, adminSecret: string;
const code = (c: string) => accounts.find((a) => a.code === c)!;
const refusal = (status: number, re: RegExp) => (e: unknown) => e instanceof A.BotError && e.status === status && re.test(e.message);
const names = (k: Pick<ApiKey, "scopes">) => T.toolsFor(k).map((t) => t.name);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (k: ApiKey, name: string, args: unknown = {}) => T.callTool(k, name, args) as Promise<any>;

let seq = 0;
async function line(b: BankAccount, date: string, description: string, amount: number): Promise<BankTransaction> {
  const n = ++seq;
  return db.insert("bank_transactions", { id: `tx-${n}`, entityId: ENTITY, bankAccountId: b.id, date, description, amount, hash: `hash-${n}`, status: "unmatched", createdAt: `2026-11-30T00:00:${String(n).padStart(2, "0")}.000Z` });
}

before(async () => {
  ({ db } = await import("../lib/db"));
  B = await import("../lib/books");
  K = await import("../lib/api-keys");
  A = await import("../lib/bot-api");
  H = await import("../lib/bot-http");
  T = await import("../lib/bot-tools");
  today = (await import("../lib/dates")).todayISO();
  const { buildAccounts } = await import("../lib/coa");
  await db.insert("entities", { id: ENTITY, name: CO, legalName: "PT Contoh Jasa Indonesia", type: "pt_pma", country: "ID", isOwn: false, baseCurrency: "IDR", fiscalYearStartMonth: 1, tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: true, payroll: true }, status: "active", createdAt: "2026-01-01T00:00:00.000Z" } as never);
  accounts = buildAccounts(ENTITY, () => db.newId());
  accounts.push({ ...code("1-1100"), id: db.newId(), code: "1-1120", name: "Tabungan IDR", taxTag: undefined, isSystem: false });
  await db.insertMany("accounts", accounts);
  bank = await B.createBankAccount(ENTITY, { name: "Operasional IDR", currency: "IDR", accountId: code("1-1100").id });
  savings = await B.createBankAccount(ENTITY, { name: "Tabungan IDR", currency: "IDR", accountId: code("1-1120").id });
  usd = await B.createBankAccount(ENTITY, { name: "Rekening USD", currency: "USD", accountId: code("1-1110").id });
  readKey = (await K.createApiKey({ label: "Reader", scopes: ["read"] })).record;
  recKey = (await K.createApiKey({ label: "Reconciler", scopes: ["read", "reconcile"] })).record;
  const made = await K.createApiKey({ label: "Grok admin", scopes: ["admin"] });
  admin = made.record; adminSecret = made.key;
});
after(() => rmSync(DIR, { recursive: true, force: true }));

test("payroll, tax, assets and transfers are an administrator key's; their reading tools are open to a key that reads", async () => {
  const changing = ["add_employee", "update_employee", "create_payroll_run", "update_payroll_run", "approve_payroll_run", "mark_payroll_paid", "delete_payroll_draft", "generate_tax_calendar", "update_tax_filing", "create_withholding_slip", "set_withholding_slip_status", "delete_withholding_slip", "add_vat_entry", "delete_vat_entry", "register_asset", "update_asset", "remove_asset", "run_depreciation", "dispose_asset", "record_transfer"];
  const reading = ["preview_payroll", "tax_calendar", "vat_return", "asset_register"];
  for (const n of [...changing, ...reading]) assert.ok(names(admin).includes(n), n);
  for (const n of reading) assert.ok(names(readKey).includes(n), n);
  for (const n of changing) {
    assert.ok(!names(readKey).includes(n) && !names(recKey).includes(n), `${n} is for an administrator key only`);
    assert.equal(T.BOT_TOOLS.find((t) => t.name === n)!.write, true, `${n} counts against the hourly limit`);
  }
  assert.equal(names(admin).length, T.BOT_TOOLS.length);
  assert.equal(new Set(T.BOT_TOOLS.map((t) => t.name)).size, T.BOT_TOOLS.length, "no name is used twice");
  for (const t of T.BOT_TOOLS) { assert.match(t.name, /^[a-z][a-z0-9_]{2,63}$/); assert.equal(T.parametersOf(t).type, "object", t.name); }
  await assert.rejects(call(readKey, "create_payroll_run", { company: CO, month: "2026-10" }), refusal(403, /may not use/));
  await assert.rejects(call(recKey, "record_transfer", { company: CO, from: "Operasional IDR", to: "Tabungan IDR", amount: 1 }), refusal(403, /may not use/));
});

test("payroll: employees, a month's run from draft to paid, and the tax calendar it feeds", async () => {
  const cal = await call(admin, "generate_tax_calendar", { company: CO, year: 2026 });
  assert.ok(cal.added > 30 && cal.total === cal.added, JSON.stringify(cal));
  assert.equal((await call(admin, "generate_tax_calendar", { company: CO, year: 2026 })).added, 0, "calling it again adds nothing");

  const wayan = await call(admin, "add_employee", { company: CO, name: " Wayan  Contoh ", nik: "5171010101900001", basicSalary: 8_000_000, joinDate: "2026-01-05", ptkpStatus: "K/1", position: "Accountant", email: "Wayan@Contoh.test", allowances: [{ name: "Transport", amount: 500_000 }] });
  assert.deepEqual([wayan.created, wayan.employee.name, wayan.employee.basicSalary, wayan.employee.ptkpStatus, wayan.employee.taxMethod, wayan.employee.contractType, wayan.employee.active], [true, "Wayan Contoh", 8_000_000, "K/1", "gross", "pkwtt", true]);
  const stored = (await db.get("employees", wayan.employee.id))!;
  assert.deepEqual([stored.email, stored.bpjs, stored.allowances], ["wayan@contoh.test", { kesehatan: true, jht: true, jp: true, jkk: true, jkm: true, jkkRiskClass: 1 }, [{ name: "Transport", amount: 500_000, taxable: true }]]);
  await assert.rejects(call(admin, "add_employee", { company: CO, name: "wayan contoh", basicSalary: 1, joinDate: "2026-01-05" }), refusal(409, new RegExp(`already has an employee Wayan Contoh\\. Its id is ${wayan.employee.id}`)));
  await assert.rejects(call(admin, "add_employee", { company: CO, name: "Orang Lain", nik: "5171-0101-0190-0001", basicSalary: 1, joinDate: "2026-01-05" }), refusal(409, /already has an employee/), "the same identity number is the same person");
  await assert.rejects(call(admin, "add_employee", { company: CO, name: "Email Salah", email: "not-an-address", basicSalary: 1, joinDate: "2026-01-05" }), refusal(400, /not an email address/));
  const ketut = await call(admin, "add_employee", { company: CO, name: "Ketut Contoh", basicSalary: 5_000_000, joinDate: "2026-03-01", taxMethod: "nett", bpjs: { jp: false } });
  assert.deepEqual([(await db.get("employees", ketut.employee.id))!.bpjs.jp, (await db.get("employees", ketut.employee.id))!.bpjs.jht], [false, true]);

  const raised = await call(admin, "update_employee", { company: CO, employee: "wayan", basicSalary: 9_000_000, bankName: "BCA", bpjs: { jkkRiskClass: 2 } });
  assert.deepEqual([raised.changed.sort(), raised.employee.basicSalary, (await db.get("employees", wayan.employee.id))!.bpjs], [["bankName", "basicSalary", "bpjs"], 9_000_000, { kesehatan: true, jht: true, jp: true, jkk: true, jkm: true, jkkRiskClass: 2 }]);
  await assert.rejects(call(admin, "update_employee", { company: CO, employee: "Wayan Contoh" }), refusal(400, /Say what to change/));
  await assert.rejects(call(admin, "update_employee", { company: CO, employee: "Nyoman" , basicSalary: 1 }), refusal(404, /No employee/));
  await assert.rejects(call(admin, "update_employee", { company: CO, employee: "contoh", basicSalary: 1 }), refusal(409, /fits several employees/));
  await assert.rejects(call(admin, "update_employee", { company: CO, employee: "Ketut Contoh", endDate: "2026-02-01" }), refusal(400, /before the first day/));
  await assert.rejects(call(admin, "update_employee", { company: CO, employee: "Ketut Contoh", name: "Wayan Contoh" }), refusal(409, /another employee/));

  // A preview saves nothing.
  const preview = await call(readKey, "preview_payroll", { company: CO, month: "2026-10" });
  assert.deepEqual([preview.preview, preview.employees, preview.payslips.map((p: { employee: string }) => p.employee).sort(), preview.existingRun], [true, 2, ["Ketut Contoh", "Wayan Contoh"], undefined]);
  assert.ok(preview.totals.gross >= 14_500_000 && preview.totals.netPay > 0 && preview.totals.netPay < preview.totals.gross);
  assert.equal(await db.count("payroll_runs"), 0);

  const run = await call(admin, "create_payroll_run", { company: CO, month: "2026-10", adjustments: [{ employee: "wayan", bonus: 1_000_000, notes: "Bonus proyek" }] });
  const slip = (r: { payslips: Array<{ employee: string; bonus: number; overtime: number; notes?: string; gross: number }> }, who: string) => r.payslips.find((p) => p.employee === who)!;
  assert.deepEqual([run.created, run.status, run.payDate, run.employees, slip(run, "Wayan Contoh").bonus, slip(run, "Wayan Contoh").notes, slip(run, "Ketut Contoh").bonus], [true, "draft", "2026-10-31", 2, 1_000_000, "Bonus proyek", 0]);
  assert.equal(run.totals.gross, preview.totals.gross + 1_000_000 + (run.totals.taxAllowance ?? 0) - (preview.totals.taxAllowance ?? 0));
  await assert.rejects(call(admin, "create_payroll_run", { company: CO, month: "2026-10" }), refusal(409, /already exists/));
  assert.equal((await call(readKey, "preview_payroll", { company: CO, month: "2026-10" })).existingRun, "draft");

  // Recalculated: what was adjusted before is kept, what is given is added.
  const again = await call(admin, "update_payroll_run", { company: CO, month: "2026-10", payDate: "2026-10-30", adjustments: [{ employee: "Ketut Contoh", overtime: 250_000 }] });
  assert.deepEqual([again.payDate, slip(again, "Wayan Contoh").bonus, slip(again, "Wayan Contoh").notes, slip(again, "Ketut Contoh").overtime], ["2026-10-30", 1_000_000, "Bonus proyek", 250_000]);
  await assert.rejects(call(admin, "update_payroll_run", { company: CO, month: "2026-09" }), refusal(404, /no payroll run for 2026-09/));
  await assert.rejects(call(admin, "mark_payroll_paid", { company: CO, month: "2026-10" }), refusal(409, /Approve the run/));

  const approved = await call(admin, "approve_payroll_run", { company: CO, month: "2026-10" });
  assert.deepEqual([approved.approved, approved.status, /^JE-2026-\d{4}$/.test(approved.journalEntry), approved.note], [true, "approved", true, undefined]);
  const stored2 = (await db.list("payroll_runs", { where: { entityId: ENTITY, period: "2026-10" } }))[0];
  assert.deepEqual([stored2.approvedByName, stored2.approvedByUserId], ["Grok admin (API key)", undefined], "the run says which key approved it");
  const journal = (await db.get("journal_entries", stored2.journalId!))!;
  const sum = (k: "debit" | "credit") => journal.lines.reduce((t, l) => t + l[k], 0);
  assert.deepEqual([journal.source, journal.status, journal.date, Math.round(sum("debit")) === Math.round(sum("credit")), sum("debit") > 14_000_000], ["payroll", "posted", "2026-10-30", true, true]);
  await assert.rejects(call(admin, "approve_payroll_run", { company: CO, month: "2026-10" }), refusal(409, /already approved/));
  await assert.rejects(call(admin, "update_payroll_run", { company: CO, month: "2026-10" }), refusal(409, /Only draft runs/));
  await assert.rejects(call(admin, "delete_payroll_draft", { company: CO, month: "2026-10" }), refusal(409, /Only draft runs/));
  // The month's rows of the tax calendar carry the run's amounts.
  const pph21 = (await call(readKey, "tax_calendar", { company: CO, year: 2026, type: "pph21" })).filings.find((f: { period: string }) => f.period === "2026-10");
  assert.deepEqual([pph21.amount, pph21.status], [approved.totals.pph21, "not_started"]);
  assert.deepEqual([(await call(admin, "mark_payroll_paid", { company: CO, month: "2026-10" })).status], ["paid"]);

  // A draft can be thrown away; a locked month refuses the approval in words.
  await call(admin, "create_payroll_run", { company: CO, month: "2026-11" });
  assert.equal((await call(admin, "delete_payroll_draft", { company: CO, month: "2026-11" })).deleted, true);
  assert.equal(await db.count("payroll_runs"), 1);
  await call(admin, "update_employee", { company: CO, employee: "Ketut Contoh", active: false });
  assert.equal((await call(readKey, "preview_payroll", { company: CO, month: "2026-11" })).employees, 1, "an employee taken off the payroll is not in the next run");
  await call(admin, "create_payroll_run", { company: CO, month: "2026-12", payDate: "2026-12-28" });
  await db.insert("periods", { id: `${ENTITY}:2026-12`, entityId: ENTITY, period: "2026-12", locked: true });
  await assert.rejects(call(admin, "approve_payroll_run", { company: CO, month: "2026-12" }), refusal(409, /2026-12 is locked/));
  assert.equal((await db.list("payroll_runs", { where: { entityId: ENTITY, period: "2026-12" } }))[0].status, "draft");
});

test("a company not flagged as having employees: the bot is told its calendar lacks the payroll rows", async () => {
  const { buildAccounts } = await import("../lib/coa");
  await db.insert("entities", { id: "ent-noflag", name: "CV Tanpa Karyawan", legalName: "CV Tanpa Karyawan", type: "cv", country: "ID", isOwn: false, baseCurrency: "IDR", fiscalYearStartMonth: 1, tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: false, payroll: false }, status: "active", createdAt: "2026-01-01T00:00:00.000Z" } as never);
  await db.insertMany("accounts", buildAccounts("ent-noflag", () => db.newId()));
  const made = await call(admin, "add_employee", { company: "CV Tanpa Karyawan", name: "Putu Contoh", basicSalary: 4_000_000, joinDate: "2026-06-01" });
  assert.match(made.note, /not flagged as having employees.*Settings, Entities/);
  assert.match((await call(admin, "create_payroll_run", { company: "CV Tanpa Karyawan", month: "2026-10" })).note, /no PPh 21, BPJS and payroll rows/);
  // The same name in another company is another person.
  assert.equal((await call(admin, "add_employee", { company: "CV Tanpa Karyawan", name: "Wayan Contoh", basicSalary: 4_000_000, joinDate: "2026-06-01" })).created, true);
});

test("tax filings: the calendar is read, and a row follows the work to paid and reported", async () => {
  const nov = await call(readKey, "tax_calendar", { company: CO, month: "2026-11" });
  assert.ok(nov.total > 3 && nov.filings.every((f: { reportDue: string; company: string }) => f.reportDue.startsWith("2026-11") && f.company === CO));
  assert.ok(nov.filings.some((f: { type: string; period: string }) => f.type === "pph21" && f.period === "2026-10"));
  // Without a month or a year: what is due this month, and what is overdue.
  const now = await call(readKey, "tax_calendar", {});
  assert.ok(now.filings.every((f: { reportDue: string; overdue: boolean }) => f.reportDue.startsWith(today.slice(0, 7)) || f.overdue));
  const late = await call(readKey, "tax_calendar", { company: CO, year: 2026, overdueOnly: true, limit: 200 });
  assert.ok(late.filings.every((f: { overdue: boolean; reportDue: string }) => f.overdue && f.reportDue < today));
  assert.equal(late.total, late.overdue);

  const paid = await call(admin, "update_tax_filing", { company: CO, type: "pph23", period: "2026-10", status: "paid", amount: 200_000, ntpn: " A1B2C3D4E5F6G7H8 " });
  assert.deepEqual([paid.changed.sort(), paid.filing.status, paid.filing.amount, paid.filing.ntpn, paid.filing.paidAt, paid.filing.reportedAt, paid.filing.overdue], [["amount", "ntpn", "status"], "paid", 200_000, "A1B2C3D4E5F6G7H8", today, undefined, false]);
  const reported = await call(admin, "update_tax_filing", { id: paid.filing.id, status: "reported", reportedAt: "2026-11-18" });
  assert.deepEqual([reported.filing.status, reported.filing.reportedAt, reported.filing.paidAt, reported.filing.amount, reported.filing.ntpn], ["reported", "2026-11-18", today, 200_000, "A1B2C3D4E5F6G7H8"], "what was not given is kept");
  const noted = await call(admin, "update_tax_filing", { id: paid.filing.id, notes: "SPT Masa lapor via Coretax" });
  assert.deepEqual([noted.filing.status, noted.filing.notes, noted.filing.amount], ["reported", "SPT Masa lapor via Coretax", 200_000]);
  const nil = await call(admin, "update_tax_filing", { company: CO, type: "pph26", period: "2026-10", status: "nil" });
  assert.deepEqual([nil.filing.status, nil.filing.paidAt, nil.filing.overdue], ["nil", undefined, false]);
  await assert.rejects(call(admin, "update_tax_filing", { id: paid.filing.id }), refusal(400, /Say what to change/));
  await assert.rejects(call(admin, "update_tax_filing", { company: CO, type: "pph23" }), refusal(400, /`company`, `type` and `period`/));
  await assert.rejects(call(admin, "update_tax_filing", { company: CO, type: "pph23", period: "2031-01", status: "paid" }), refusal(404, /No such row/));
  await assert.rejects(call(admin, "update_tax_filing", { id: paid.filing.id, status: "filed" }), (e: unknown) => e instanceof Error && e.name === "ZodError");
  assert.equal((await call(readKey, "tax_calendar", { company: CO, year: 2026, status: "reported" })).total, 1);
  assert.ok((await call(readKey, "tax_calendar", { company: CO, month: "2026-11", openOnly: true })).filings.every((f: { status: string }) => !["paid", "reported", "nil"].includes(f.status)));
});

test("withholding slips: computed from the object code, never twice, and followed to reported", async () => {
  const first = await call(admin, "create_withholding_slip", { company: CO, type: "pph23", date: "2026-10-12", recipient: { name: "CV Konsultan Contoh", npwp: "0123456789012000" }, amount: 10_000_000, description: "Jasa konsultasi", document: { type: "invoice", number: "KC/10/001", date: "2026-10-10" } });
  assert.deepEqual([first.created, /^BP-2026-\d{4}$/.test(first.slip.number), first.slip.type, first.slip.objectCode, first.slip.month, first.slip.base, first.slip.rate, first.slip.tax, first.slip.status], [true, true, "pph23", "24-104-05", "2026-10", 10_000_000, 0.02, 200_000, "draft"]);
  await assert.rejects(call(admin, "create_withholding_slip", { company: CO, objectCode: "24-104-05", date: "2026-10-12", recipient: { name: "cv konsultan contoh" }, amount: 10_000_000 }), refusal(409, new RegExp(`already has this slip: ${first.slip.number} \\(draft\\)\\. Its id is ${first.slip.id}`)));
  // No NPWP: the rate doubles.
  const bare = await call(admin, "create_withholding_slip", { company: CO, type: "pph23", date: "2026-10-14", recipient: { name: "Tukang Contoh" }, amount: 5_000_000 });
  assert.deepEqual([bare.slip.rate, bare.slip.tax], [0.04, 200_000]);
  // A non-resident with a treaty rate; the facility follows.
  const abroad = await call(admin, "create_withholding_slip", { company: CO, type: "pph26", date: "2026-10-20", recipient: { name: "Contoh Advisory Ltd", country: "sg" }, amount: 20_000_000, treatyRate: 0.1 });
  assert.deepEqual([abroad.slip.type, abroad.slip.rate, abroad.slip.tax, abroad.slip.facility, (await db.get("withholding_slips", abroad.slip.id))!.counterparty.country], ["pph26", 0.1, 2_000_000, "p3b", "SG"]);
  // Tied to a bill: one slip per bill and object.
  const bill = await B.postBill(ENTITY, (await B.createBill(ENTITY, { vendor: { type: "other", name: "CV Sewa Contoh" }, date: "2026-10-22", currency: "IDR", fxRate: 1, lines: [{ description: "Sewa kantor", amount: 12_000_000, accountId: code("6-1100").id, taxCode: "none", withholding: "pph4_2" }] })).id);
  const rent = await call(admin, "create_withholding_slip", { company: CO, type: "pph4_2", date: "2026-10-22", recipient: { name: "CV Sewa Contoh", npwp: "0123456789013000" }, amount: 12_000_000, bill: bill.number });
  assert.deepEqual([(await db.get("withholding_slips", rent.slip.id))!.billId, rent.slip.rate, rent.slip.tax], [bill.id, 0.1, 1_200_000]);
  await assert.rejects(call(admin, "create_withholding_slip", { company: CO, type: "pph4_2", date: "2026-10-25", recipient: { name: "CV Sewa Contoh" }, amount: 12_000_000, bill: bill.id }), refusal(409, /already has this slip/));
  await assert.rejects(call(admin, "create_withholding_slip", { company: CO, recipient: { name: "X" }, amount: 1 }), refusal(400, /`objectCode`, or `type`/));
  await assert.rejects(call(admin, "create_withholding_slip", { company: CO, type: "pph23", objectCode: "99-999-99", recipient: { name: "X" }, amount: 1 }), refusal(400, /not in the list/));
  await assert.rejects(call(admin, "create_withholding_slip", { company: CO, type: "pph23", recipient: { name: "X" }, amount: 1, bill: "BILL-1999-0001" }), refusal(404, /No bill/));

  const issued = await call(admin, "set_withholding_slip_status", { company: CO, slip: first.slip.number.toLowerCase(), status: "issued" });
  assert.deepEqual([issued.slip.status, issued.slip.ntpn], ["issued", undefined]);
  const filed = await call(admin, "set_withholding_slip_status", { company: CO, slip: first.slip.id, status: "reported", ntpn: "A1B2C3D4E5F6G7H8", coretaxNumber: "2500000123" });
  assert.deepEqual([filed.slip.status, filed.slip.ntpn, filed.slip.coretaxNumber], ["reported", "A1B2C3D4E5F6G7H8", "2500000123"]);
  await assert.rejects(call(admin, "delete_withholding_slip", { company: CO, slip: first.slip.number }), refusal(409, /only a draft slip/));
  assert.equal((await call(admin, "delete_withholding_slip", { company: CO, slip: bare.slip.number })).deleted, true);
  await assert.rejects(call(admin, "set_withholding_slip_status", { company: CO, slip: bare.slip.number, status: "issued" }), refusal(404, /No withholding slip/));
  assert.equal(await db.count("withholding_slips"), 3);
});

test("the VAT register: read for a month, rows added by hand and taken out again", async () => {
  const withFaktur = await call(admin, "add_vat_entry", { company: CO, direction: "input", date: "2026-10-08", counterparty: "PT Pemasok Impor", fakturNumber: "010.000-26.00000001", dpp: 50_000_000, ppn: 5_500_000 });
  assert.deepEqual([withFaktur.added, withFaktur.entry.month, withFaktur.entry.creditable], [true, "2026-10", true]);
  const without = await call(admin, "add_vat_entry", { company: CO, direction: "input", date: "2026-10-09", counterparty: "Toko Tanpa Faktur", dpp: 1_000_000, ppn: 110_000 });
  assert.equal(without.entry.creditable, false, "input VAT without a faktur number is not creditable");
  await assert.rejects(call(admin, "add_vat_entry", { company: CO, direction: "input", date: "2026-10-30", counterparty: "PT Pemasok Impor", fakturNumber: "010.000-26.00000001", dpp: 50_000_000, ppn: 5_500_000 }), refusal(409, new RegExp(`already in the register of 2026-10\\. Its id is ${withFaktur.entry.id}`)));
  await assert.rejects(call(admin, "add_vat_entry", { company: CO, direction: "input", date: "2026-10-09", counterparty: "toko tanpa faktur", dpp: 1_000_000, ppn: 110_000 }), refusal(409, /already in the register/));
  await call(admin, "add_vat_entry", { company: CO, direction: "output", date: "2026-10-15", counterparty: "PT Pelanggan Contoh", fakturNumber: "010.000-26.00000002", dpp: 80_000_000, ppn: 8_800_000 });

  const oct = await call(readKey, "vat_return", { company: CO, month: "2026-10" });
  assert.deepEqual([oct.period, oct.outputPpn, oct.inputPpn, oct.creditableInputPpn, oct.nonCreditableInputPpn, oct.payable, oct.overpaid, oct.rowsTotal], ["2026-10", 8_800_000, 5_610_000, 5_500_000, 110_000, 3_300_000, 0, 3]);
  assert.ok(oct.rows.every((r: { source: string; id?: string }) => r.source === "manual" && r.id));
  assert.equal((await call(readKey, "vat_return", { company: CO, month: "2026-10", carriedForward: 4_000_000 })).overpaid, 700_000);
  assert.equal((await call(admin, "delete_vat_entry", { company: CO, id: without.entry.id })).deleted, true);
  await assert.rejects(call(admin, "delete_vat_entry", { company: CO, id: without.entry.id }), refusal(404, /No hand-added VAT row/));
  assert.equal((await call(readKey, "vat_return", { company: CO, month: "2026-10" })).inputPpn, 5_500_000);
});

test("fixed assets: registered, confirmed, depreciated, and sold or scrapped", async () => {
  const laptop = await call(admin, "register_asset", { company: CO, name: "Laptop Contoh", cost: 24_000_000, acquisitionDate: "2026-01-15", fiscalGroup: "group1", account: "1-2300" });
  assert.deepEqual([laptop.registered, laptop.asset.account, laptop.asset.accumulatedDepreciationAccount, laptop.asset.depreciationExpenseAccount, laptop.asset.usefulLifeMonths, laptop.asset.method, laptop.asset.netBookValue, laptop.asset.status, laptop.asset.waitsForReview],
    [true, "1-2300 Equipment and furniture", "1-2310 Accumulated depreciation - equipment", "6-2100 Depreciation expense", 48, "straight_line", 24_000_000, "active", undefined]);
  await assert.rejects(call(admin, "register_asset", { company: CO, name: "laptop contoh", cost: 24_000_000, acquisitionDate: "2026-01-15", fiscalGroup: "group1", account: "1-2300" }), refusal(409, new RegExp(`already has Laptop Contoh, bought 2026-01-15\\. Its id is ${laptop.asset.id}`)));
  await assert.rejects(call(admin, "register_asset", { company: CO, name: "Bukan Aset", cost: 1_000_000, acquisitionDate: "2026-01-15", fiscalGroup: "group1", account: "6-2000" }), refusal(409, /not a fixed-asset account/));

  // An asset bought through a bill is registered by itself and waits for review: it is not depreciated until confirmed.
  const bought = await call(admin, "create_bill", { company: CO, vendor: "Dealer Contoh", date: "2026-02-10", lines: [{ description: "Motor operasional", amount: 36_000_000, account: "1-2200" }], post: true });
  const reg = await call(readKey, "asset_register", { company: CO });
  assert.deepEqual([reg.total, reg.waitingForReview, reg.cost, reg.netBookValue, reg.automaticMonthlyDepreciation], [2, 1, 60_000_000, 60_000_000, true]);
  const motor = (await call(readKey, "asset_register", { company: CO, waitingForReview: true })).assets[0];
  assert.deepEqual([motor.cost, motor.account, motor.waitsForReview, (await db.get("fixed_assets", motor.id))!.billId], [36_000_000, "1-2200 Vehicles", true, bought.bill.id]);

  const run = await call(admin, "run_depreciation", { company: CO, month: "2026-03" });
  assert.deepEqual([run.posted, run.total, run.assets, run.notDepreciatedBecauseWaitingForReview.length, /^JE-2026-\d{4}$/.test(run.journalEntry)], [true, 1_500_000, [{ asset: "Laptop Contoh", amount: 1_500_000, months: ["2026-01", "2026-02", "2026-03"] }], 1, true]);
  const twice = await call(admin, "run_depreciation", { company: CO, month: "2026-03" });
  assert.deepEqual([twice.posted, twice.total, /already depreciated through 2026-03/.test(twice.note)], [false, 0, true]);

  // Confirmed with its fiscal group: the next run catches it up from its acquisition month.
  const confirmed = await call(admin, "update_asset", { company: CO, asset: motor.id, confirm: true, name: "Motor Operasional Contoh", fiscalGroup: "group2" });
  assert.deepEqual([confirmed.confirmed, confirmed.asset.name, confirmed.asset.usefulLifeMonths, confirmed.asset.waitsForReview], [true, "Motor Operasional Contoh", 96, undefined]);
  const april = await call(admin, "run_depreciation", { company: CO, month: "2026-04" });
  assert.deepEqual(april.assets.map((a: { asset: string; amount: number; months: string[] }) => [a.asset, a.amount, a.months.length]).sort(), [["Laptop Contoh", 500_000, 1], ["Motor Operasional Contoh", 1_125_000, 3]]);
  // Once depreciation is posted the schedule is fixed; notes still change.
  await assert.rejects(call(admin, "update_asset", { company: CO, asset: "Laptop Contoh", usefulLifeMonths: 36 }), refusal(409, /Depreciation is already posted/));
  assert.equal((await call(admin, "update_asset", { company: CO, asset: "Laptop Contoh", notes: "Dipakai tim pajak" })).asset.notes, "Dipakai tim pajak");
  await assert.rejects(call(admin, "remove_asset", { company: CO, asset: "Laptop Contoh" }), refusal(409, /sell or dispose/));
  await call(admin, "register_asset", { company: CO, name: "Printer Salah Catat", cost: 3_000_000, acquisitionDate: "2026-05-02", fiscalGroup: "group1", account: "1-2300" });
  assert.equal((await call(admin, "remove_asset", { company: CO, asset: "printer salah" })).removed, true);
  await assert.rejects(call(admin, "remove_asset", { company: CO, asset: "Printer Salah Catat" }), refusal(404, /No asset/));

  // Sold: depreciation is caught up to the month before, then the difference is the gain or the loss.
  await assert.rejects(call(admin, "dispose_asset", { company: CO, asset: "Laptop Contoh", date: "2026-07-20", proceeds: 20_000_000 }), refusal(400, /where the proceeds went/));
  await assert.rejects(call(admin, "dispose_asset", { company: CO, asset: "Laptop Contoh", date: "2026-07-20", bankAccount: "Operasional IDR" }), refusal(400, /Give the `proceeds`/));
  const sold = await call(admin, "dispose_asset", { company: CO, asset: "Laptop Contoh", date: "2026-07-20", proceeds: 20_000_000, bankAccount: "Operasional IDR" });
  assert.deepEqual([sold.disposed, sold.netBookValueAtDisposal, sold.loss, sold.gain, /^JE-2026-\d{4}$/.test(sold.journalEntry)], [true, 21_000_000, 1_000_000, undefined, true]);
  const after = (await db.get("fixed_assets", laptop.asset.id))!;
  assert.deepEqual([after.status, after.disposedAt, after.accumulatedDepreciation, after.depreciatedThrough], ["disposed", "2026-07-20", 3_000_000, "2026-06"]);
  await assert.rejects(call(admin, "dispose_asset", { company: CO, asset: "Laptop Contoh", date: "2026-07-21" }), refusal(409, /already disposed/));
  // Sold against a statement line: the line is matched to the disposal entry.
  const proceeds = await line(bank, "2026-09-10", "TRF MASUK PENJUALAN MOTOR", 34_000_000);
  const sold2 = await call(admin, "dispose_asset", { company: CO, asset: "Motor Operasional", date: "2026-09-10", proceeds: 34_000_000, line: proceeds.id });
  assert.deepEqual([sold2.statementLineMatched, (await db.get("bank_transactions", proceeds.id))!.status, sold2.gain !== undefined || sold2.loss !== undefined], [true, "matched", true]);
  const end = await call(readKey, "asset_register", { company: CO });
  assert.deepEqual([end.total, end.netBookValue, (await call(readKey, "asset_register", { company: CO, status: "disposed" })).total], [2, 0, 2]);
  assert.equal((await call(readKey, "trial_balance", { company: CO })).balanced, true);
});

test("transfers between bank accounts: recorded once, matched on both statements, and undone", async () => {
  const plain = await call(admin, "record_transfer", { company: CO, from: "Operasional IDR", to: "Tabungan IDR", date: "2026-10-05", amount: 2_000_000, feeIDR: 6_500, reference: "TRF-001" });
  assert.deepEqual([plain.recorded, plain.from, plain.to, plain.amount, plain.currency, plain.feeIDR, plain.statementLinesMatched, /^JE-2026-\d{4}$/.test(plain.journalEntry)], [true, "Operasional IDR", "Tabungan IDR", 2_000_000, "IDR", 6_500, 0, true]);
  const pay = (await db.get("payments", plain.payment))!;
  const je = (await db.get("journal_entries", pay.journalId!))!;
  const moved = (id: string) => je.lines.filter((l) => l.accountId === id).reduce((t, l) => t + l.debit - l.credit, 0);
  assert.deepEqual([pay.kind, moved(bank.accountId), moved(savings.accountId), moved(code("6-2000").id)], ["transfer", -2_000_000, 1_993_500, 6_500]);
  await assert.rejects(call(admin, "record_transfer", { company: CO, from: "Operasional IDR", to: bank.id, amount: 1 }), refusal(409, /two different bank accounts/));
  await assert.rejects(call(admin, "record_transfer", { company: CO, from: "Operasional IDR", to: "Rekening Tidak Ada", amount: 1 }), refusal(404, /no bank account/));

  // Both statement lines of the same transfer are matched to the one entry.
  const out = await line(bank, "2026-10-06", "TRF KE TABUNGAN", -3_000_000);
  const into = await line(savings, "2026-10-06", "TRF DARI OPERASIONAL", 3_000_000);
  await assert.rejects(call(admin, "record_transfer", { company: CO, from: "Operasional IDR", to: "Tabungan IDR", date: "2026-10-06", amount: 3_000_000, fromLine: into.id }), refusal(409, /not a line of Operasional IDR/));
  await assert.rejects(call(admin, "record_transfer", { company: CO, from: "Tabungan IDR", to: "Operasional IDR", date: "2026-10-06", amount: 3_000_000, fromLine: into.id }), refusal(409, /is money in: the source side of a transfer is money out/));
  await assert.rejects(call(admin, "record_transfer", { company: CO, from: "Operasional IDR", to: "Tabungan IDR", date: "2026-10-06", amount: 3_000_000, fromLine: "tx-none" }), refusal(404, /No statement line/));
  assert.equal(await db.count("payments", { kind: "transfer" } as never), 1, "a refused transfer posted nothing");
  const both = await call(admin, "record_transfer", { company: CO, from: "Operasional IDR", to: "Tabungan IDR", date: "2026-10-06", amount: 3_000_000, fromLine: out.id, toLine: into.id });
  const [o, t] = [(await db.get("bank_transactions", out.id))!, (await db.get("bank_transactions", into.id))!];
  const journalId = (await db.get("payments", both.payment))!.journalId!;
  assert.deepEqual([both.statementLinesMatched, o.status, t.status, o.matchedJournalId, t.matchedJournalId, o.matchedDocument?.type, t.matchedDocument?.type], [2, "matched", "matched", journalId, journalId, "transfer", "journal"]);
  await assert.rejects(call(admin, "record_transfer", { company: CO, from: "Operasional IDR", to: "Tabungan IDR", date: "2026-10-06", amount: 3_000_000, fromLine: out.id }), refusal(409, /already matched/));

  // Undone: the entry is void and both lines are free again.
  const undone = await call(admin, "reverse_payment", { company: CO, payment: both.payment });
  assert.deepEqual([undone.reversed, undone.was, (await db.get("journal_entries", journalId))!.status, (await db.get("bank_transactions", out.id))!.status, (await db.get("bank_transactions", into.id))!.status, await db.get("payments", both.payment)], [true, "transfer between bank accounts", "void", "unmatched", "unmatched", null]);

  // Between two currencies: what arrived is given, and each bank line keeps its own currency for the reconciliation.
  const toUsd = await call(admin, "record_transfer", { company: CO, from: "Operasional IDR", to: "Rekening USD", date: "2026-10-07", amount: 16_000_000, toAmount: 1_000 });
  const usdLine = (await db.get("journal_entries", (await db.get("payments", toUsd.payment))!.journalId!))!.lines.find((l) => l.accountId === usd.accountId)!;
  assert.deepEqual([toUsd.currency, usdLine.debit, usdLine.currency, usdLine.fxAmount, usdLine.fxRate], ["IDR", 16_000_000, "USD", 1_000, 16_000]);
  const toIdr = await call(admin, "record_transfer", { company: CO, from: "Rekening USD", to: "Operasional IDR", date: "2026-10-08", amount: 500, fxRate: 16_100 });
  const back = (await db.get("journal_entries", (await db.get("payments", toIdr.payment))!.journalId!))!;
  const usdOut = back.lines.find((l) => l.accountId === usd.accountId)!;
  assert.deepEqual([toIdr.currency, toIdr.fxRate, usdOut.credit, usdOut.fxAmount, back.lines.find((l) => l.accountId === bank.accountId)!.debit], ["USD", 16_100, 8_050_000, 500, 8_050_000]);

  // A statement line tied to an entry that is already in the books.
  const fee = await call(admin, "post_journal_entry", { company: CO, date: "2026-10-09", memo: "Biaya administrasi bank", lines: [{ account: "6-2000", debit: 15_000 }, { account: "1-1100", credit: 15_000 }] });
  const feeLine = await line(bank, "2026-10-09", "BIAYA ADM", -15_000);
  await assert.rejects(call(recKey, "match_bank_line", { company: CO, line: feeLine.id, entry: fee.journalEntry.number, bill: "BILL-2026-0001" }), refusal(400, /either/));
  const elsewhere = await call(admin, "post_journal_entry", { company: CO, date: "2026-10-09", memo: "Akrual", lines: [{ account: "6-1300", debit: 1_000 }, { account: "2-1100", credit: 1_000 }] });
  await assert.rejects(call(recKey, "match_bank_line", { company: CO, line: feeLine.id, entry: elsewhere.journalEntry.number }), refusal(409, /does not move Operasional IDR/));
  await assert.rejects(call(recKey, "match_bank_line", { company: CO, line: feeLine.id, entry: "JE-1999-0001" }), refusal(404, /No journal entry/));
  const tied = await call(recKey, "match_bank_line", { company: CO, line: feeLine.id, entry: fee.journalEntry.number.toLowerCase() });
  assert.deepEqual([tied.matched, tied.journalEntry, (await db.get("bank_transactions", feeLine.id))!.status, await db.count("journal_entries", { memo: "Biaya administrasi bank" } as never)], [true, fee.journalEntry.number, "matched", 1]);
  await assert.rejects(call(recKey, "match_bank_line", { company: CO, line: feeLine.id, entry: fee.journalEntry.number }), refusal(409, /already matched/));
  assert.equal((await call(readKey, "trial_balance", { company: CO })).balanced, true);
});

test("over HTTP these changes are counted and audited under the key's name", async () => {
  const before = K.viewOfKey((await K.listApiKeys()).find((k) => k.id === admin.id)!).changedLastHour;
  const res = await H.withBot(new Request("http://localhost/api/bot/tools/add_employee", { method: "POST", headers: { authorization: `Bearer ${adminSecret}` } }), (key) => T.callTool(key, "add_employee", { company: CO, name: "Made Contoh", basicSalary: 6_000_000, joinDate: "2026-11-01" }));
  assert.equal(res.status, 200);
  const body = await res.json() as { employee: { id: string } };
  const audit = await db.list("audit_log", { where: (e) => e.table === "employees" && e.docId === body.employee.id });
  assert.deepEqual(audit.map((e) => [e.action, e.userName]), [["create", "Grok admin (API key)"]]);
  assert.equal(K.viewOfKey((await K.listApiKeys()).find((k) => k.id === admin.id)!).changedLastHour, before + 1);
  const dup = await H.withBot(new Request("http://localhost/api/bot/tools/add_employee", { method: "POST", headers: { authorization: `Bearer ${adminSecret}` } }), (key) => T.callTool(key, "add_employee", { company: CO, name: "Made Contoh", basicSalary: 6_000_000, joinDate: "2026-11-01" }));
  assert.deepEqual([dup.status, /already has an employee/.test((await dup.json() as { error: string }).error)], [409, true]);
  const mcp = await H.handleMcp(new Request("http://localhost/api/bot/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${adminSecret}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "asset_register", arguments: { company: CO } } }) }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const out = await mcp.json() as any;
  assert.deepEqual([out.result.isError, JSON.parse(out.result.content[0].text).total], [false, 2]);
});
