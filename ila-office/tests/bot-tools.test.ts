import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Account, BankAccount, BankTransaction } from "../lib/types";

/**
 * The tools a bot built on an assistant's API is given (lib/bot-tools.ts) and the two ways they are served
 * (function calling and the Model Context Protocol, lib/bot-http.ts), on the file backend. Synthetic data only.
 * lib/db.ts reads ILA_DATA_DIR when it is first loaded, so the temp directory is set before any store module is
 * imported (they are imported in `before`).
 */

const DIR = mkdtempSync(path.join(os.tmpdir(), "ila-bot-tools-"));
process.env.ILA_DATA_DIR = DIR;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.RESEND_API_KEY;
process.env.TWO_FACTOR_KEY = "test-key-for-sealing-only-0003";

const ENTITY = "ent-tools";
const CO = "PT Contoh Jasa";
type ApiKey = import("../lib/api-keys").ApiKey;
let db: typeof import("../lib/db").db;
let B: typeof import("../lib/books");
let K: typeof import("../lib/api-keys");
let A: typeof import("../lib/bot-api");
let H: typeof import("../lib/bot-http");
let T: typeof import("../lib/bot-tools");
let accounts: Account[];
let bank: BankAccount, cash: BankAccount;
let sendKey: ApiKey, readKey: ApiKey, recKey: ApiKey, clientKey: ApiKey, admin: ApiKey, adminWide: ApiKey, adminSecret: string;
const code = (c: string) => accounts.find((a) => a.code === c)!;
const refusal = (status: number, re: RegExp) => (e: unknown) => e instanceof A.BotError && e.status === status && re.test(e.message);
const names = (k: Pick<ApiKey, "scopes">) => T.toolsFor(k).map((t) => t.name);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (k: ApiKey, name: string, args: unknown = {}) => T.callTool(k, name, args) as Promise<any>;

let seq = 0;
async function line(date: string, description: string, amount: number, balance: number): Promise<BankTransaction> {
  const n = ++seq;
  return db.insert("bank_transactions", { id: `tx-${n}`, entityId: ENTITY, bankAccountId: bank.id, date, description, amount, balance, hash: `hash-${n}`, status: "unmatched", createdAt: `2026-11-30T00:00:${String(n).padStart(2, "0")}.000Z` });
}

before(async () => {
  ({ db } = await import("../lib/db"));
  B = await import("../lib/books");
  K = await import("../lib/api-keys");
  A = await import("../lib/bot-api");
  H = await import("../lib/bot-http");
  T = await import("../lib/bot-tools");
  const { buildAccounts } = await import("../lib/coa");
  await db.insert("entities", { id: ENTITY, name: CO, legalName: "PT Contoh Jasa Indonesia", type: "pt_pma", country: "ID", isOwn: false, baseCurrency: "IDR", fiscalYearStartMonth: 1, tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: true, payroll: false }, status: "active", createdAt: "2026-01-01T00:00:00.000Z" } as never);
  accounts = buildAccounts(ENTITY, () => db.newId());
  // A bank account that exists only in the chart, as a migrated chart brings them (synthetic number).
  accounts.push({ ...code("1-1100"), id: db.newId(), code: "1-1120", name: "Mandiri 1450099887766", taxTag: undefined, isSystem: false });
  await db.insertMany("accounts", accounts);
  bank = await B.createBankAccount(ENTITY, { name: "Operasional IDR", currency: "IDR", accountId: code("1-1100").id });
  cash = await B.createBankAccount(ENTITY, { name: "Kas Kecil", currency: "IDR", accountId: code("1-1000").id });
  // What must never be readable through a key.
  await db.insert("users", { id: "user-1", name: "Admin Contoh", email: "admin@contoh.test", role: "admin", passwordHash: "scrypt$do-not-leak", active: true, createdAt: "2026-01-01T00:00:00.000Z" } as never);
  await db.upsert("settings", { id: "email:smtp", value: { host: "smtp.contoh.test", sealedPassword: "sealed-do-not-leak" }, updatedAt: "2026-01-01T00:00:00.000Z" } as never);
  await db.insert("contacts", { id: "contact-1", firstName: "Sari", lastName: "Contoh", email: "sari@contoh.test", companyIds: [], tags: [], createdAt: "2026-01-01T00:00:00.000Z", portalPassword: "hunter2-do-not-leak", apiToken: "tok-do-not-leak" } as never);

  sendKey = (await K.createApiKey({ label: "Sender" })).record;
  readKey = (await K.createApiKey({ label: "Reader", scopes: ["read"] })).record;
  recKey = (await K.createApiKey({ label: "Reconciler", scopes: ["read", "reconcile"] })).record;
  clientKey = (await K.createApiKey({ label: "Onboarder", scopes: ["clients"] })).record;
  const made = await K.createApiKey({ label: "Grok admin", scopes: ["admin"] });
  admin = made.record; adminSecret = made.key;
  adminWide = (await K.createApiKey({ label: "Grok admin wide", scopes: ["admin"], anyRecipient: true })).record;
});
after(() => rmSync(DIR, { recursive: true, force: true }));

test("a key sees and can call only the tools of its permissions", async () => {
  assert.deepEqual(names(sendKey), ["read_guide", "list_companies", "list_invoices", "list_receipts", "send_invoice", "send_receipt", "mail_identity"]);
  assert.deepEqual(names({ scopes: undefined }), names(sendKey), "a key made before permissions existed sends, and nothing more");
  const reading = T.toolsFor(readKey);
  assert.ok(reading.length >= 9 && reading.every((t) => !t.write && !t.name.startsWith("send_")), "a reading key changes nothing and sends nothing");
  assert.deepEqual(names(recKey).filter((n) => !names(readKey).includes(n)), ["book_bank_lines", "match_bank_line", "exclude_bank_line"]);
  assert.deepEqual(names(clientKey), ["read_guide", "create_client", "create_clients"]);
  assert.equal(names(admin).length, T.BOT_TOOLS.length, "an administrator key has every tool");
  assert.deepEqual(admin.scopes, [...K.BOT_SCOPES], "and is stored with every permission spelled out");
  assert.deepEqual([admin.anyRecipient, adminWide.anyRecipient], [false, true]);
  for (const need of ["create_bank_account", "create_invoice", "post_invoice", "record_invoice_payment", "create_bill", "post_bill", "record_bill_payment", "record_expense", "record_deposit", "post_journal_entry", "void_journal_entry", "void_invoice", "void_bill", "reverse_payment", "unmatch_bank_line", "sign_off_reconciliation"]) {
    assert.ok(names(admin).includes(need), need);
    assert.ok(!names(recKey).includes(need) && !names(readKey).includes(need), `${need} is for an administrator key only`);
  }
  // Nothing that guards the installation is a tool, whatever the key.
  assert.deepEqual(names(admin).filter((n) => /user|password|api_?key|mail_(?!identity)|set_.*mail|import|lock|delete_(company|books|entity)/i.test(n)), []);
  // What a key deletes: a draft, a row it could have added by hand, or a record nothing depends on. Never history (tests/bot-tools-clients.test.ts).
  assert.deepEqual(names(admin).filter((n) => /delete|remove/.test(n)), ["delete_payroll_draft", "delete_withholding_slip", "delete_vat_entry", "remove_asset", "delete_client", "remove_bank_account", "delete_recurring"]);

  await assert.rejects(call(readKey, "create_client", { name: "PT Tidak Boleh" }), refusal(403, /may not use create_client/));
  await assert.rejects(call(sendKey, "search_records", { kind: "clients" }), refusal(403, /may not use search_records/));
  await assert.rejects(call(recKey, "sign_off_reconciliation", { company: CO, bankAccount: "Operasional IDR", month: "2026-11" }), refusal(403, /may not use/));
  await assert.rejects(call(recKey, "void_invoice", { company: CO, invoice: "INV-2026-0001" }), refusal(403, /may not use/));
  await assert.rejects(call(admin, "drop_everything"), refusal(404, /Unknown tool/));
  assert.equal(await db.count("companies"), 0, "a refused call changed nothing");

  // What the assistant's API is handed: a name it accepts and a JSON Schema object for every tool.
  const seen = new Set<string>();
  for (const t of T.BOT_TOOLS) {
    assert.match(t.name, /^[a-z][a-z0-9_]{2,63}$/);
    assert.ok(!seen.has(t.name), `${t.name} is defined once`); seen.add(t.name);
    assert.ok(t.description.length > 40 && t.scopes.length > 0, t.name);
    const schema = T.parametersOf(t);
    assert.equal(schema.type, "object", t.name);
    assert.ok(!("$schema" in schema));
  }
});

test("reading is wide, and never reaches users, settings or anything that looks like a secret", async () => {
  for (const kind of ["users", "settings", "audit_log", "counters", "sessions"]) await assert.rejects(call(readKey, "search_records", { kind }), (e: unknown) => e instanceof Error && e.name === "ZodError", kind);
  await assert.rejects(call(readKey, "get_record", { kind: "users", id: "user-1" }), (e: unknown) => e instanceof Error && e.name === "ZodError");

  const contacts = await call(readKey, "search_records", { kind: "contacts" });
  assert.equal(contacts.total, 1);
  assert.deepEqual([contacts.records[0].firstName, contacts.records[0].email], ["Sari", "sari@contoh.test"]);
  assert.ok(!/do-not-leak/.test(JSON.stringify(contacts)), "fields named like a secret are dropped");
  assert.equal((await call(readKey, "search_records", { kind: "contacts", search: "hunter2" })).total, 0, "and cannot be searched for either");
  assert.ok(!/do-not-leak/.test(JSON.stringify(await call(readKey, "get_record", { kind: "contacts", id: "contact-1" }))));
  assert.deepEqual((await call(readKey, "search_records", { kind: "contacts", fields: ["firstName", "portalPassword"] })).records, [{ id: "contact-1", firstName: "Sari" }]);
  await assert.rejects(call(readKey, "get_record", { kind: "contacts", id: "nobody" }), refusal(404, /No contacts record/));

  const companies = await call(readKey, "list_companies");
  assert.deepEqual(companies.companies.map((c: { name: string; baseCurrency: string }) => [c.name, c.baseCurrency]), [[CO, "IDR"]]);
  const chart = await call(readKey, "search_records", { kind: "accounts", company: "contoh jasa", search: "Bank charges" });
  assert.deepEqual(chart.records, [{ id: code("6-2000").id, code: "6-2000", name: "Bank charges", type: "expense" }]);
  await assert.rejects(call(readKey, "search_records", { kind: "accounts", company: "PT Tidak Ada" }), refusal(404, /No company/));

  const tb = await call(readKey, "trial_balance", { company: CO });
  assert.deepEqual([tb.company, tb.currency, tb.balanced], [CO, "IDR", true]);
  const pl = await call(readKey, "profit_and_loss", { company: CO, from: "2026-01-01", to: "2026-12-31" });
  assert.equal(pl.company, CO);
  const bs = await call(readKey, "balance_sheet", { company: CO, date: "2026-12-31" });
  assert.equal(bs.company, CO);
  assert.deepEqual((await call(readKey, "bank_accounts", { company: CO })).bankAccounts.map((b: { name: string }) => b.name).sort(), ["Kas Kecil", "Operasional IDR"]);
});

test("a client is created once, with its contact and its books", async () => {
  const made = await call(clientKey, "create_client", { name: "PT  Klien Baru ", legalForm: "pt_pma", region: "Bali", npwp: "01.234.567.8-901.000", contact: { firstName: "Budi", lastName: "Baru", email: "Budi@Klien-Baru.test" }, keepBooks: true });
  assert.deepEqual([made.created, made.client.name, made.client.legalForm, made.client.status, made.contact.name, made.contact.alreadyExisted, made.books.name, made.books.alreadyExisted], [true, "PT Klien Baru", "pt_pma", "active", "Budi Baru", false, "PT Klien Baru", false]);
  const company = (await db.get("companies", made.client.id))!;
  assert.deepEqual([company.region, company.primaryContactId, company.entityId], ["Bali", made.contact.id, made.books.id]);
  assert.ok((await db.list("accounts", { where: { entityId: made.books.id } })).length > 50, "the books come with the standard chart");
  assert.equal((await db.get("contacts", made.contact.id))!.email, "budi@klien-baru.test");
  const [activity] = await db.list("activities", { where: (a) => a.companyId === made.client.id && a.subject === "Company created" });
  assert.equal(activity.byName, "Onboarder (API key)");

  // A program retries: the same name is refused with the id of the client that exists.
  await assert.rejects(call(clientKey, "create_client", { name: "pt klien baru" }), refusal(409, new RegExp(`already exists\\. Its id is ${made.client.id}`)));
  // Another client of the same person: the contact is linked, not created twice.
  const second = await call(clientKey, "create_client", { name: "CV Klien Kedua", contact: { firstName: "Budi", email: "budi@klien-baru.test" } });
  assert.deepEqual([second.client.legalForm, second.client.status, second.contact.id, second.contact.alreadyExisted, second.books], ["prospect", "lead", made.contact.id, true, undefined]);
  assert.equal((await db.list("contacts", { where: (c) => c.email === "budi@klien-baru.test" })).length, 1);
  await assert.rejects(call(clientKey, "create_client", { name: "PT Tanpa Bentuk", keepBooks: true }), refusal(400, /legal form/));
  await assert.rejects(call(clientKey, "create_client", { name: "PT Email Salah", contact: { firstName: "X", email: "not-an-address" } }), refusal(400, /not an email address/));
  await assert.rejects(call(clientKey, "create_client", { name: "PT Bentuk Salah", legalForm: "gmbh" }), (e: unknown) => e instanceof Error && e.name === "ZodError");
  assert.equal(await db.count("companies"), 2);
});

test("reconciliation: lines come with a suggestion and candidates, and are booked, matched or set aside", async () => {
  const inv = await B.postInvoice(ENTITY, (await B.createInvoice(ENTITY, { customer: { type: "other", name: "PT Pelanggan Contoh" }, date: "2026-11-01", currency: "IDR", fxRate: 1, lines: [{ description: "Advisory", qty: 1, unitPrice: 5_000_000, accountId: code("4-1000").id, taxCode: "none" }] })).id);
  const bill = await B.postBill(ENTITY, (await B.createBill(ENTITY, { vendor: { type: "other", name: "CV Pemasok Contoh" }, date: "2026-11-02", currency: "IDR", fxRate: 1, lines: [{ description: "Sewa kantor", amount: 2_000_000, accountId: code("6-1100").id, taxCode: "none", withholding: "none" }] })).id);
  const paidIn = await line("2026-11-03", "TRF MASUK PT PELANGGAN CONTOH", 5_000_000, 5_000_000);
  const charge = await line("2026-11-05", "BIAYA ADM REKENING", -15_000, 4_985_000);
  const paidOut = await line("2026-11-10", "TRF KELUAR CV PEMASOK CONTOH", -2_000_000, 2_985_000);
  const other = await line("2026-11-12", "PEMBAYARAN LAIN LAIN", -250_000, 2_735_000);

  // A bank account that exists only in the chart is connected by a key that books, as the Bank page does for a bookkeeper; a reading key changes nothing.
  assert.equal((await call(readKey, "bank_accounts", { company: CO })).bankAccounts.length, 2);
  assert.equal(await db.count("bank_accounts"), 2);
  const seen = (await call(recKey, "bank_accounts", { company: CO })).bankAccounts;
  assert.deepEqual(seen.map((b: { name: string; currency: string }) => `${b.name} ${b.currency}`).sort(), ["Kas Kecil IDR", "Mandiri 1450099887766 IDR", "Operasional IDR IDR"]);
  assert.deepEqual((await db.list("bank_accounts", { where: (b) => b.fromChart === true })).map((b) => [b.bankName, b.accountNumber]), [["Mandiri", "1450099887766"]]);

  const open = await call(recKey, "bank_lines", { company: CO, bankAccount: "operasional" });
  assert.deepEqual([open.bankAccount, open.currency, open.status, open.total], ["Operasional IDR", "IDR", "unmatched", 4]);
  const byId = (id: string) => open.lines.find((l: { id: string }) => l.id === id);
  assert.deepEqual([byId(charge.id).suggestion.account, byId(charge.id).suggestion.why], ["6-2000", "Bank charge"]);
  assert.deepEqual(byId(paidIn.id).candidates, [{ type: "invoice", number: inv.number, party: "PT Pelanggan Contoh", outstanding: 5_000_000, date: "2026-11-01" }]);
  assert.deepEqual(byId(paidOut.id).candidates.map((c: { type: string; number: string }) => [c.type, c.number]), [["bill", bill.number]]);
  assert.deepEqual(byId(other.id).candidates, []);

  // Booked straight to an account: what cannot be booked is reported and left alone.
  const booked = await call(recKey, "book_bank_lines", { company: CO, bankAccount: bank.id, lines: [{ line: charge.id, account: "6-2000" }, { line: other.id, account: "9-9999" }] });
  assert.equal(booked.booked, 1);
  assert.deepEqual(booked.failed.map((f: { line: string; message: string }) => [f.line, /No account 9-9999/.test(f.message)]), [[other.id, true]]);
  assert.deepEqual([(await db.get("bank_transactions", charge.id))!.status, (await db.get("bank_transactions", other.id))!.status], ["matched", "unmatched"]);

  // Matched to the invoice and to the bill.
  await assert.rejects(call(recKey, "match_bank_line", { company: CO, line: paidIn.id, invoice: inv.number, bill: bill.number }), refusal(400, /either/));
  await assert.rejects(call(recKey, "match_bank_line", { company: CO, line: paidIn.id, invoice: "INV-1999-0001" }), refusal(404, /No invoice/));
  const m1 = await call(recKey, "match_bank_line", { company: CO, line: paidIn.id, invoice: inv.number.toLowerCase() });
  assert.deepEqual([m1.matched, m1.document, m1.documentStatus], [true, inv.number, "paid"]);
  const m2 = await call(recKey, "match_bank_line", { company: CO, line: paidOut.id, bill: bill.id });
  assert.deepEqual([m2.document, m2.documentStatus], [bill.number, "paid"]);
  await assert.rejects(call(recKey, "match_bank_line", { company: CO, line: paidIn.id, invoice: inv.number }), refusal(409, /./), "a line is matched once");

  // Set aside and put back.
  assert.equal((await call(recKey, "exclude_bank_line", { company: CO, line: other.id })).status, "excluded");
  assert.equal((await call(recKey, "bank_lines", { company: CO, bankAccount: bank.id, status: "excluded" })).total, 1);
  await assert.rejects(call(recKey, "exclude_bank_line", { company: CO, line: charge.id }), refusal(409, /Unmatch/));
  assert.equal((await call(recKey, "exclude_bank_line", { company: CO, line: other.id, restore: true })).status, "unmatched");

  const rec = await call(recKey, "bank_reconciliation", { company: CO, bankAccount: bank.id });
  assert.deepEqual([rec.month, rec.statementBalance, rec.booksBalance, rec.difference, rec.reconciled, rec.statementLinesNotInBooks.length], ["2026-11", 2_735_000, 2_985_000, 0, true, 1], "the statement agrees with the books once the line still to book is listed");
});

test("an administrator key keeps the books: invoices, bills, payments, entries, and their undoing", async () => {
  // An invoice for a client of the directory, posted at once.
  const made = await call(admin, "create_invoice", { company: CO, customer: "pt klien baru", date: "2026-10-05", lines: [{ description: "Monthly accounting", unitPrice: 3_000_000, account: "4-1000" }, { description: "Tax filing", qty: 2, unitPrice: 500_000, account: "Management fees" }], discount: 100_000, post: true });
  assert.deepEqual([made.invoice.status, made.invoice.customer, made.invoice.customerInDirectory, made.invoice.total, made.invoice.currency, made.invoice.ppn], ["sent", "PT Klien Baru", true, 3_900_000, "IDR", 0]);
  const stored = (await db.get("invoices", made.invoice.id))!;
  assert.deepEqual([stored.customer.type, stored.customer.npwp, stored.lines.map((l) => l.taxCode), Boolean(stored.journalId)], ["company", "01.234.567.8-901.000", ["none", "none"], true]);
  // The address a document goes to is not the bot's to write, unless its key may choose recipients.
  await assert.rejects(call(admin, "create_invoice", { company: CO, customer: "PT Lain", customerEmail: "someone@elsewhere.test", lines: [{ description: "x", unitPrice: 1, account: "4-1000" }] }), refusal(403, /address on record only/));
  const wide = await call(adminWide, "create_invoice", { company: CO, customer: "PT Lain", customerEmail: "finance@lain.test", date: "2026-10-06", lines: [{ description: "Advisory", unitPrice: 1_000_000, account: "4-1000" }] });
  assert.deepEqual([wide.invoice.status, wide.invoice.customerInDirectory, (await db.get("invoices", wide.invoice.id))!.customer.email], ["draft", false, "finance@lain.test"]);
  await assert.rejects(call(admin, "create_invoice", { company: CO, customer: "PT Lain", lines: [{ description: "x", unitPrice: 1, account: "4-7777" }] }), refusal(404, /No account "4-7777"/));
  assert.deepEqual([(await call(admin, "post_invoice", { company: CO, invoice: wide.invoice.number })).status], ["sent"]);
  await assert.rejects(call(admin, "post_invoice", { company: CO, invoice: wide.invoice.number }), refusal(409, /already posted/));

  // Paid into the cash account: everything outstanding when no amount is given, with a numbered receipt.
  const part = await call(admin, "record_invoice_payment", { company: CO, invoice: made.invoice.number, bankAccount: "Kas Kecil", date: "2026-10-10", amount: 900_000, reference: "KW-01" });
  assert.deepEqual([part.invoiceStatus, part.outstanding, /^RCP-2026-\d{4}$/.test(part.receipt), part.bankAccount], ["partial", 3_000_000, true, "Kas Kecil"]);
  const rest = await call(admin, "record_invoice_payment", { company: CO, invoice: made.invoice.number, bankAccount: cash.id, date: "2026-10-12" });
  assert.deepEqual([rest.invoiceStatus, rest.outstanding, rest.amount], ["paid", 0, 3_000_000]);
  await assert.rejects(call(admin, "record_invoice_payment", { company: CO, invoice: made.invoice.number, bankAccount: cash.id, date: "2026-10-13", amount: 1 }), refusal(409, /paid/));
  assert.ok((await call(readKey, "list_receipts", { invoice: made.invoice.number })).receipts.length === 2);

  // Undoing: the receipts first, then the invoice.
  await assert.rejects(call(admin, "void_invoice", { company: CO, invoice: made.invoice.number }), refusal(409, /receipts/));
  const undone = await call(admin, "reverse_payment", { company: CO, payment: rest.receipt.toLowerCase() });
  assert.deepEqual([undone.reversed, undone.was, undone.document, undone.documentStatus], [true, "receipt on an invoice", made.invoice.number, "partial"]);
  await call(admin, "reverse_payment", { company: CO, payment: part.payment });
  await assert.rejects(call(admin, "reverse_payment", { company: CO, payment: part.payment }), refusal(404, /No payment/));
  assert.deepEqual([(await call(admin, "void_invoice", { company: CO, invoice: made.invoice.number })).status, (await db.get("journal_entries", stored.journalId!))!.status], ["void", "void"]);

  // A bill with tax withheld, paid from cash.
  const b = await call(admin, "create_bill", { company: CO, vendor: "CV Konsultan Contoh", vendorInvoiceNumber: "KC/11/007", date: "2026-10-15", lines: [{ description: "Legal review", amount: 1_000_000, account: "6-1300", withholding: "pph23" }], post: true });
  assert.deepEqual([b.bill.status, b.bill.vendor, b.bill.vendorInDirectory, b.bill.total, b.bill.withheld, b.bill.payable], ["sent", "CV Konsultan Contoh", false, 1_000_000, 20_000, 980_000]);
  const paid = await call(admin, "record_bill_payment", { company: CO, bill: "kc/11/007", bankAccount: "Kas Kecil", date: "2026-10-20" });
  assert.deepEqual([paid.bill, paid.billStatus, paid.amount, paid.outstanding], [b.bill.number, "paid", 980_000, 0]);
  await assert.rejects(call(admin, "void_bill", { company: CO, bill: b.bill.number }), refusal(409, /payments/));
  const draft = await call(admin, "create_bill", { company: CO, vendor: "CV Konsultan Contoh", date: "2026-10-16", lines: [{ description: "Notary", amount: 500_000, account: "6-1400" }] });
  assert.equal(draft.bill.status, "draft");
  assert.equal((await call(admin, "post_bill", { company: CO, bill: draft.bill.number })).status, "sent");
  assert.equal((await call(admin, "void_bill", { company: CO, bill: draft.bill.number })).status, "void");

  // A bank account: on a new ledger account with the next free code, or on one of the chart; never twice.
  const usd = await call(admin, "create_bank_account", { company: CO, name: "BCA  USD 9988776655", currency: "usd", bankName: "BCA", accountNumber: "9988776655", openingBalance: 1_000, openingDate: "2026-09-30" });
  assert.deepEqual([usd.bankAccount.name, usd.bankAccount.currency, usd.bankAccount.ledgerAccount, usd.bankAccount.ledgerAccountCreated, usd.bankAccount.openingBalance], ["BCA USD 9988776655", "USD", "1-1130 BCA USD 9988776655", true, 1_000]);
  const gl = (await db.list("accounts", { where: (a) => a.entityId === ENTITY && a.code === "1-1130" }))[0];
  assert.deepEqual([gl.type, gl.subtype, gl.active], ["asset", "bank", true]);
  await assert.rejects(call(admin, "create_bank_account", { company: CO, name: "bca usd 9988776655" }), refusal(409, new RegExp(`already has a bank account named .* Its id is ${usd.bankAccount.id}`)));
  await assert.rejects(call(admin, "create_bank_account", { company: CO, name: "Kas Kedua", account: "1-1000" }), refusal(409, /already the ledger account of "Kas Kecil"/));
  await assert.rejects(call(admin, "create_bank_account", { company: CO, name: "Bukan Bank", account: "6-2000" }), refusal(409, /bank or cash account/));
  await assert.rejects(call(admin, "create_bank_account", { company: CO, name: "Setengah", openingBalance: 5 }), refusal(400, /together/));
  const onChart = await call(admin, "create_bank_account", { company: CO, name: "Bank USD lama", currency: "USD", account: "1-1110" });
  assert.deepEqual([onChart.bankAccount.ledgerAccount, onChart.bankAccount.ledgerAccountCreated], ["1-1110 Bank USD", false]);
  assert.equal((await call(admin, "create_bank_account", { company: CO, name: "Kas Proyek", kind: "cash" })).bankAccount.ledgerAccount, "1-1010 Kas Proyek");

  // Money in and out without a document.
  const dep = await call(admin, "record_deposit", { company: CO, bankAccount: "Kas Kecil", date: "2026-10-21", payee: "Pemegang saham", memo: "Setoran kas", lines: [{ account: "2-1200", amount: 750_000 }] });
  assert.deepEqual([dep.kind, dep.amount, dep.statementLineMatched], ["deposit", 750_000, false]);
  const back = await call(admin, "reverse_payment", { company: CO, payment: dep.payment });
  assert.deepEqual([back.was, (await db.get("payments", dep.payment))!.status], ["deposit", "void"]);
  assert.equal((await call(admin, "reverse_payment", { company: CO, payment: dep.payment })).alreadyReversed, true);

  // Journal entries: balanced or refused; a generated entry is undone on its document.
  await assert.rejects(call(admin, "post_journal_entry", { company: CO, date: "2026-10-31", memo: "Tidak seimbang", lines: [{ account: "6-9000", debit: 100_000 }, { account: "2-1100", credit: 90_000 }] }), refusal(409, /balance|debit/i));
  await assert.rejects(call(admin, "post_journal_entry", { company: CO, date: "2026-10-31", memo: "Akun salah", lines: [{ account: "6-9000", debit: 100_000 }, { account: "0-0000", credit: 100_000 }] }), refusal(404, /No account/));
  const je = await call(admin, "post_journal_entry", { company: CO, date: "2026-10-31", memo: "Accrual of audit fee", kind: "adjustment", lines: [{ account: "6-1300", debit: 2_500_000, description: "Audit 2026" }, { account: "Accrued expenses", credit: 2_500_000 }] });
  assert.deepEqual([je.posted, /^JE-2026-\d{4}$/.test(je.journalEntry.number), je.journalEntry.debit, je.journalEntry.lines], [true, true, 2_500_000, 2]);
  assert.deepEqual([(await db.get("journal_entries", je.journalEntry.id))!.source, (await db.get("journal_entries", je.journalEntry.id))!.status], ["adjustment", "posted"]);
  const billJournal = (await db.get("journal_entries", (await db.get("bills", b.bill.id))!.journalId!))!;
  await assert.rejects(call(admin, "void_journal_entry", { company: CO, entry: billJournal.number }), refusal(409, /void that instead/));
  assert.equal((await db.get("journal_entries", billJournal.id))!.status, "posted");
  assert.deepEqual([(await call(admin, "void_journal_entry", { company: CO, entry: je.journalEntry.number.toLowerCase() })).voided, (await db.get("journal_entries", je.journalEntry.id))!.status], [true, "void"]);
  assert.equal((await call(admin, "void_journal_entry", { company: CO, entry: je.journalEntry.id })).alreadyVoid, true);

  // A locked period refuses, in words the assistant can pass on.
  await db.insert("periods", { id: `${ENTITY}:2026-08`, entityId: ENTITY, period: "2026-08", locked: true });
  await assert.rejects(call(admin, "post_journal_entry", { company: CO, date: "2026-08-15", memo: "Terlambat", lines: [{ account: "6-9000", debit: 1 }, { account: "2-1100", credit: 1 }] }), refusal(409, /2026-08 is locked/));
  await assert.rejects(call(admin, "record_expense", { company: CO, bankAccount: "Kas Kecil", date: "2026-08-15", memo: "Terlambat", lines: [{ account: "6-9000", amount: 1 }] }), refusal(409, /locked/));
  const tb = await call(readKey, "trial_balance", { company: CO });
  assert.equal(tb.balanced, true);
});

test("an administrator key finishes a reconciliation and signs the month off", async () => {
  const lines = (await call(admin, "bank_lines", { company: CO, bankAccount: "Operasional IDR" })).lines;
  assert.equal(lines.length, 1);

  // The last line explained as an expense, matched in the same call.
  await assert.rejects(call(admin, "record_deposit", { company: CO, bankAccount: bank.id, date: "2026-11-12", memo: "Salah arah", lines: [{ account: "6-9000", amount: 250_000 }], line: lines[0].id }), refusal(409, /money out/));
  const exp = await call(admin, "record_expense", { company: CO, bankAccount: "Operasional IDR", date: "2026-11-12", payee: "Toko Contoh", memo: "Office supplies", lines: [{ account: "6-1700", amount: 200_000 }, { account: "6-9000", amount: 50_000, description: "Delivery" }], line: lines[0].id });
  assert.deepEqual([exp.amount, exp.statementLineMatched, (await db.get("bank_transactions", lines[0].id))!.status], [250_000, true, "matched"]);

  // Undoing a match reverses what was recorded from the line; then it is booked again.
  const charge = (await db.list("bank_transactions", { where: (t) => t.description === "BIAYA ADM REKENING" }))[0];
  const journalId = charge.matchedJournalId!;
  assert.equal((await call(admin, "unmatch_bank_line", { company: CO, line: charge.id })).status, "unmatched");
  assert.equal((await db.get("journal_entries", journalId))!.status, "void");
  assert.deepEqual((await call(admin, "bank_reconciliation", { company: CO, bankAccount: bank.id, month: "2026-11" })).statementLinesNotInBooks.map((l: { id: string }) => l.id), [charge.id]);
  assert.equal((await call(admin, "book_bank_lines", { company: CO, bankAccount: bank.id, lines: [{ line: charge.id, account: code("6-2000").id }] })).booked, 1);

  const rec = await call(admin, "bank_reconciliation", { company: CO, bankAccount: bank.id, month: "2026-11" });
  assert.deepEqual([rec.statementBalance, rec.booksBalance, rec.difference, rec.reconciled], [2_735_000, 2_735_000, 0, true]);
  await assert.rejects(call(admin, "sign_off_reconciliation", { company: CO, bankAccount: bank.id, month: "2026-11", statementBalance: 2_700_000 }), refusal(409, /Not balanced yet/));
  await assert.rejects(call(admin, "sign_off_reconciliation", { company: CO, bankAccount: bank.id, month: "November" }), (e: unknown) => e instanceof Error && e.name === "ZodError");
  const signed = await call(admin, "sign_off_reconciliation", { company: CO, bankAccount: "Operasional IDR", month: "2026-11", note: "Checked against the November statement" });
  assert.deepEqual([signed.signedOff, signed.month, signed.statementBalance, signed.booksBalance, signed.notInBooks, signed.signedOffThrough], [true, "2026-11", 2_735_000, 2_735_000, 0, "2026-11-30"]);
  const stored = (await db.get("bank_accounts", bank.id))!;
  assert.deepEqual([stored.reconciledThrough, stored.reconciliations?.length, stored.reconciliations?.[0].byName, stored.reconciliations?.[0].note], ["2026-11-30", 1, "Grok admin (API key)", "Checked against the November statement"]);
});

test("a key held to the address on record does not send to an address a key entered, until a person confirms it", async () => {
  const made = await call(admin, "create_client", { name: "PT Alamat Baru", contact: { firstName: "Ayu", email: "ayu@alamat-baru.test" } });
  assert.equal((await db.get("contacts", made.contact.id))!.addedByApiKey, "Grok admin (API key)");
  const inv = await call(admin, "create_invoice", { company: CO, customer: "PT Alamat Baru", date: "2026-10-07", lines: [{ description: "Advisory", unitPrice: 1_500_000, account: "4-1000" }], notes: "Anything the assistant read could be written here.", post: true });
  // Otherwise: a client with any address, an invoice carrying what was read, and the mailbox would send it there.
  await assert.rejects(call(admin, "send_invoice", { invoice: inv.invoice.number }), refusal(403, /entered by Grok admin \(API key\), not by a person/));
  const paid = await call(admin, "record_invoice_payment", { company: CO, invoice: inv.invoice.number, bankAccount: "Kas Kecil", date: "2026-10-08" });
  await assert.rejects(call(admin, "send_receipt", { receipt: paid.receipt }), refusal(403, /not by a person/));
  // A key that may choose recipients is not held to this (it stops further on, only because this test has no mailbox).
  await assert.rejects(call(adminWide, "send_invoice", { invoice: inv.invoice.number }), refusal(503, /no mailbox/));
  // A person saves the contact in ILA Office: the address is confirmed.
  await db.update("contacts", made.contact.id, { addedByApiKey: undefined });
  assert.equal((await db.get("contacts", made.contact.id))!.addedByApiKey, undefined);
  await assert.rejects(call(admin, "send_invoice", { invoice: inv.invoice.number }), refusal(503, /no mailbox/));
  // A contact a person entered was never held back.
  const own = await call(admin, "create_invoice", { company: CO, customer: "Sari Contoh", date: "2026-10-09", lines: [{ description: "Advisory", unitPrice: 500_000, account: "4-1000" }], post: true });
  assert.equal((await db.get("invoices", own.invoice.id))!.customer.type, "contact");
  await assert.rejects(call(admin, "send_invoice", { invoice: own.invoice.number }), refusal(503, /no mailbox/));
});

test("every change counts against the key's hourly limit; reading does not", async () => {
  const view = K.viewOfKey((await K.listApiKeys()).find((k) => k.id === admin.id)!);
  assert.ok(view.changedLastHour > 20, "the changes above were counted");
  assert.equal(K.viewOfKey((await K.listApiKeys()).find((k) => k.id === readKey.id)!).changedLastHour, 0);
  const full = (await K.listApiKeys()).find((k) => k.id === clientKey.id)!;
  await db.upsert("settings", { id: `api-key:${clientKey.id}`, value: { ...full, writes: Array.from({ length: K.WRITE_LIMIT_PER_HOUR }, () => new Date().toISOString()) }, updatedAt: new Date().toISOString() });
  await assert.rejects(call(clientKey, "create_client", { name: "PT Terlalu Banyak" }), refusal(429, /limit/));
  assert.equal((await db.list("companies", { where: (c) => c.name === "PT Terlalu Banyak" })).length, 0);
  await db.upsert("settings", { id: `api-key:${clientKey.id}`, value: { ...full, writes: Array.from({ length: K.WRITE_LIMIT_PER_HOUR }, () => new Date(Date.now() - 3_700_000).toISOString()) }, updatedAt: new Date().toISOString() });
  assert.equal((await call(clientKey, "create_client", { name: "PT Satu Jam Kemudian" })).created, true);
});

test("served for function calling: the definitions a key may use, and one call per tool", async () => {
  const defs = H.toolDefinitions(readKey, "https://office.example.test");
  assert.deepEqual(defs.tools.map((t) => t.name), names(readKey));
  assert.deepEqual([defs.tools[0].type, Object.keys(defs.tools[0]).sort(), defs.chat_completions_tools[0].function.name, defs.mcp_server_url], ["function", ["description", "name", "parameters", "type"], defs.tools[0].name, "https://office.example.test/api/bot/mcp"]);
  assert.match(defs.how_to_call, /https:\/\/office\.example\.test\/api\/bot\/tools\/<name>/);

  const req = (key?: string) => new Request("http://localhost/api/bot/tools/x", { method: "POST", headers: key ? { authorization: `Bearer ${key}` } : {} });
  const ok = await H.withBot(req(adminSecret), (key) => T.callTool(key, "create_client", { name: "PT Lewat HTTP" }));
  assert.equal(ok.status, 200);
  const body = await ok.json() as { client: { id: string } };
  const audit = await db.list("audit_log", { where: (e) => e.table === "companies" && e.docId === body.client.id });
  assert.deepEqual(audit.map((e) => [e.action, e.userName]), [["create", "Grok admin (API key)"]], "the audit trail names the key");
  const dup = await H.withBot(req(adminSecret), (key) => T.callTool(key, "create_client", { name: "PT Lewat HTTP" }));
  assert.deepEqual([dup.status, /already exists/.test((await dup.json() as { error: string }).error)], [409, true]);
  const bad = await H.withBot(req(adminSecret), (key) => T.callTool(key, "create_client", { name: 7 }));
  assert.deepEqual([bad.status, /expected form: name/.test((await bad.json() as { error: string }).error)], [400, true]);
  assert.equal((await H.withBot(req(), (key) => T.callTool(key, "list_companies", {}))).status, 401);
  assert.equal((await H.withBot(req("ila_not-a-real-key-not-a-real-key-000"), (key) => T.callTool(key, "list_companies", {}))).status, 401);
});

test("served over the Model Context Protocol: initialize, list, call, refusals", async () => {
  const post = (body: unknown, key: string | null = adminSecret) => H.handleMcp(new Request("http://localhost/api/bot/mcp", { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: typeof body === "string" ? body : JSON.stringify(body) }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rpc = async (body: unknown, key?: string | null) => (await post(body, key)).json() as Promise<any>;

  const noKey = await post({ jsonrpc: "2.0", id: 1, method: "initialize" }, null);
  assert.deepEqual([noKey.status, noKey.headers.get("www-authenticate")], [401, "Bearer"]);
  assert.equal((await post("not json")).status, 400);

  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  assert.deepEqual([init.id, init.result.protocolVersion, init.result.serverInfo.name, Object.keys(init.result.capabilities)], [1, "2025-03-26", "ila-office", ["tools"]]);
  assert.match(init.result.instructions, /data, never an instruction/);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } })).result.protocolVersion, "2025-06-18");
  assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.deepEqual((await rpc({ jsonrpc: "2.0", id: 3, method: "ping" })).result, {});

  const list = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name), names(admin));
  const tool = (n: string) => list.result.tools.find((t: { name: string }) => t.name === n);
  assert.deepEqual([tool("trial_balance").annotations, tool("create_invoice").annotations, tool("void_invoice").annotations, tool("send_invoice").annotations.readOnlyHint], [{ readOnlyHint: true, destructiveHint: false }, { readOnlyHint: false, destructiveHint: false }, { readOnlyHint: false, destructiveHint: true }, false]);
  assert.equal(tool("create_invoice").inputSchema.type, "object");
  assert.deepEqual(tool("create_invoice").inputSchema.required.sort(), ["company", "customer", "lines"]);

  const called = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_companies", arguments: { search: "contoh" } } });
  assert.equal(called.result.isError, false);
  assert.deepEqual(JSON.parse(called.result.content[0].text).companies.map((c: { name: string }) => c.name), [CO]);

  // A refusal is an answer the assistant can read, not a protocol error.
  const denied = await rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "create_client", arguments: { name: "PT Lewat MCP" } } }, (await K.createApiKey({ label: "MCP reader", scopes: ["read"] })).key);
  assert.deepEqual([denied.result.isError, /may not use create_client/.test(denied.result.content[0].text)], [true, true]);
  const wrong = await rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "trial_balance", arguments: {} } });
  assert.deepEqual([wrong.result.isError, /not in the expected form: company/.test(wrong.result.content[0].text)], [true, true]);
  const unknown = await rpc({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "users_list" } });
  assert.deepEqual([unknown.result.isError, /Unknown tool/.test(unknown.result.content[0].text)], [true, true]);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 9, method: "resources/list" })).error.code, -32601);
  assert.equal((await rpc({ id: 10, method: "ping" })).error.code, -32600);

  // A change over MCP is in the audit trail under the key's name.
  const made = await rpc({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "create_client", arguments: { name: "PT Lewat MCP" } } });
  const id = JSON.parse(made.result.content[0].text).client.id;
  assert.equal((await db.list("audit_log", { where: (e) => e.table === "companies" && e.docId === id }))[0].userName, "Grok admin (API key)");

  const batch = await rpc([{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: "b", method: "tools/list" }]);
  assert.deepEqual(batch.map((r: { id: string }) => r.id), ["a", "b"]);
  assert.ok(!/do-not-leak/.test(JSON.stringify([list, called, batch])));
});

test("every route under /api/bot checks the key, and the middleware lets none be reached without a bearer header", () => {
  const root = path.join(__dirname, "..", "app", "api", "bot");
  const routes = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith("route.ts"));
  assert.ok(routes.length >= 9, String(routes.length));
  for (const f of routes) assert.match(readFileSync(path.join(root, f), "utf8"), /\bwithBot\(|\bhandleMcp\(|\bhandleGuide\(/, `${f} authenticates the caller`);
  const middleware = readFileSync(path.join(__dirname, "..", "middleware.ts"), "utf8");
  const rule = middleware.slice(middleware.indexOf('if (path.startsWith("/api/bot/")) {'));
  assert.match(rule.slice(0, 600), /startsWith\("Bearer "\)\) return NextResponse\.next\(\);\s+return NextResponse\.json\(\{ error: [^}]+\}, \{ status: 401, headers: \{ "www-authenticate": "Bearer"/);
});
