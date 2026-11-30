import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Activity, Company, Contact, Entity, TaxObligation } from "../lib/types";

/**
 * Deleting a client company (lib/company-delete.ts) and `db.removeMany` (lib/db.ts) on the file backend. Synthetic
 * data only. lib/db.ts reads ILA_DATA_DIR when it is first loaded, so the temp directory is set before any store
 * module is imported (they are imported in `before`), and the Supabase variables are removed so a developer's
 * environment can never be written to.
 */

const DIR = mkdtempSync(path.join(os.tmpdir(), "ila-company-delete-"));
process.env.ILA_DATA_DIR = DIR;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

let db: typeof import("../lib/db").db;
let B: typeof import("../lib/books");
let M: typeof import("../lib/money-moves");
let F: typeof import("../lib/files");
let D: typeof import("../lib/company-delete");
let buildAccounts: typeof import("../lib/coa").buildAccounts;

const NOW = "2026-01-01T00:00:00.000Z";
let n = 0;

async function company(over: Partial<Company> = {}): Promise<Company> {
  return db.insert("companies", { id: db.newId(), name: `PT Contoh ${++n}`, type: "pt_pma", country: "ID", status: "active", subscriptions: [], tags: [], createdAt: NOW, ...over });
}
async function contact(companyIds: string[]): Promise<Contact> {
  return db.insert("contacts", { id: db.newId(), firstName: "Budi", lastName: `Contoh ${++n}`, companyIds, tags: [], createdAt: NOW } as Contact);
}
async function activity(over: Partial<Activity>): Promise<Activity> {
  return db.insert("activities", { id: db.newId(), kind: "note", subject: "Call", at: NOW, ...over } as Activity);
}
const obligation = (entityId: string, period: string, over: Partial<TaxObligation> = {}): TaxObligation => ({
  id: `${entityId}:pph21:${period}`, entityId, type: "pph21", period, label: `PPh 21 ${period}`, reportDue: `${period}-20`, status: "not_started", generated: true, ...over,
} as TaxObligation);

/** Books as they are created with a company: entity, chart of accounts, a tax calendar nobody touched. */
async function booksFor(c: Company, over: Partial<Entity> = {}): Promise<Entity> {
  const entity = await db.insert("entities", {
    id: db.newId(), name: c.name, legalName: c.name, type: "pt_pma", country: "ID", isOwn: false, baseCurrency: "IDR", fiscalYearStartMonth: 1, crmCompanyId: c.id,
    tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: true, payroll: false }, status: "active", createdAt: NOW, ...over,
  } as Entity);
  await db.insertMany("accounts", buildAccounts(entity.id, () => db.newId()));
  await db.insertMany("tax_obligations", [obligation(entity.id, "2026-01"), obligation(entity.id, "2026-02")]);
  await db.update("companies", c.id, { entityId: entity.id });
  return entity;
}
const accountOf = async (entityId: string, code: string) => (await db.list("accounts", { where: { entityId } })).find((a) => a.code === code)!;
const left = async (entityId: string) => Object.fromEntries(await Promise.all((["accounts", "tax_obligations", "bank_accounts", "periods"] as const).map(async (t) => [t, await db.count(t, { entityId } as never)])));

before(async () => {
  ({ db } = await import("../lib/db"));
  B = await import("../lib/books");
  M = await import("../lib/money-moves");
  F = await import("../lib/files");
  D = await import("../lib/company-delete");
  ({ buildAccounts } = await import("../lib/coa"));
});
after(() => rmSync(DIR, { recursive: true, force: true }));

test("removeMany deletes the rows named, ignores the others, and writes the audit trail", async () => {
  const [a, b, c] = await Promise.all([company(), company(), company()]);
  assert.equal(await db.removeMany("companies", []), 0);
  assert.equal(await db.removeMany("companies", [a.id, b.id, a.id, "", "no-such-id"]), 2);
  assert.equal(await db.get("companies", a.id), null);
  assert.equal(await db.get("companies", b.id), null);
  assert.ok(await db.get("companies", c.id), "a row that was not named stays");
  const log = await db.list("audit_log", { where: (e) => e.table === "companies" && e.action === "delete" && (e.docId === a.id || e.docId === b.id) });
  assert.equal(log.length, 2, "one audit line per row removed");
  await db.remove("companies", c.id);
});

test("a company with nothing attached is deleted; an unknown one is reported", async () => {
  const c = await company();
  const plan = (await D.companyDeletePlan(c.id))!;
  assert.deepEqual([plan.blockers, plan.books, plan.needsAdmin, plan.contacts, plan.files, plan.activitiesRemoved], [[], undefined, false, 0, 0, 0]);
  const result = await D.deleteCompany(c.id, { admin: false });
  assert.deepEqual(result, { name: c.name, booksDeleted: undefined, contactsUnlinked: 0, activitiesRemoved: 0, filesRemoved: 0 });
  assert.equal(await db.get("companies", c.id), null);
  assert.equal(await D.companyDeletePlan(c.id), null);
  await assert.rejects(D.deleteCompany(c.id, { admin: true }), (e: Error) => e instanceof D.CompanyDeleteError && /not found/i.test(e.message));
});

test("contacts stay and are unlinked; the company's own timeline goes, a contact's entries stay on the contact; files are deleted", async () => {
  const c = await company({ subscriptions: [{ serviceId: "", label: "Monthly tax", amount: 1_000_000, currency: "IDR", cadence: "monthly", startedAt: "2026-01-01" }] });
  const other = await company();
  const both = await contact([c.id, other.id]);
  const only = await contact([c.id]);
  const own = await activity({ companyId: c.id, subject: "Company created", kind: "system" });
  const shared = await activity({ companyId: c.id, contactId: both.id, subject: "Call with the director" });
  const elsewhere = await activity({ companyId: other.id, subject: "Other company" });
  const stored = await F.putAttachment({ entityId: "crm", docType: "company", docId: c.id, file: new File([Buffer.from("%PDF-1.4 synthetic")], "letter.pdf", { type: "application/pdf" }) });
  await db.update("companies", c.id, { attachments: [stored] });
  assert.ok(await F.readAttachment(stored.path));

  const plan = (await D.companyDeletePlan(c.id))!;
  assert.deepEqual([plan.blockers.length, plan.contacts, plan.activitiesRemoved, plan.activitiesKept, plan.files, plan.engagements], [0, 2, 1, 1, 1, 1]);
  const result = await D.deleteCompany(c.id, { admin: false });
  assert.deepEqual([result.contactsUnlinked, result.activitiesRemoved, result.filesRemoved, result.booksDeleted], [2, 1, 1, undefined]);

  assert.equal(await db.get("companies", c.id), null);
  assert.deepEqual((await db.get("contacts", both.id))!.companyIds, [other.id], "the contact keeps its other company");
  assert.deepEqual((await db.get("contacts", only.id))!.companyIds, []);
  assert.equal(await db.get("activities", own.id), null);
  const kept = (await db.get("activities", shared.id))!;
  assert.deepEqual([kept.contactId, kept.companyId], [both.id, undefined], "the entry stays on the contact, without the company");
  assert.ok(await db.get("activities", elsewhere.id), "another company's timeline is untouched");
  assert.equal(await F.readAttachment(stored.path), null, "the stored file is gone");
  assert.ok(await db.get("companies", other.id));
});

test("empty books go with the company, for an administrator only", async () => {
  const c = await company();
  const entity = await booksFor(c);
  const bank = await B.createBankAccount(entity.id, { name: "Bank Contoh IDR", currency: "IDR", accountId: (await accountOf(entity.id, "1-1100")).id });
  await B.lockPeriod(entity.id, "2025-12");
  await db.insert("counters", { id: `${entity.id}:JE:2026`, value: 0 });
  await db.insert("settings", { id: `bank-import-draft:${entity.id}:${bank.id}`, value: { rows: [] }, updatedAt: NOW });
  await db.insert("settings", { id: "security:two_factor_policy", value: "optional", updatedAt: NOW });
  const clientUser = await db.insert("users", { id: db.newId(), email: "client@contoh.test", name: "Client", role: "client", entityIds: [entity.id, "ent-elsewhere"], passwordHash: "x", active: true, createdAt: NOW });
  await activity({ companyId: c.id, entityId: entity.id, kind: "system", subject: "Books created" });

  const plan = (await D.companyDeletePlan(c.id))!;
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.needsAdmin, true);
  assert.deepEqual([plan.books!.id, plan.books!.empty, plan.books!.content, plan.books!.obligations, plan.books!.bankAccounts, plan.books!.periods], [entity.id, true, [], 2, 1, 1]);
  assert.ok(plan.books!.accounts > 50, "the standard chart of accounts");

  await assert.rejects(D.deleteCompany(c.id, { admin: false }), (e: Error) => e instanceof D.CompanyDeleteError && /only an administrator/i.test(e.message));
  assert.ok(await db.get("companies", c.id), "refused: nothing went");
  assert.ok(await db.get("entities", entity.id));

  const result = await D.deleteCompany(c.id, { admin: true });
  assert.deepEqual([result.booksDeleted, result.activitiesRemoved], [entity.name, 1]);
  assert.equal(await db.get("companies", c.id), null);
  assert.equal(await db.get("entities", entity.id), null);
  assert.deepEqual(await left(entity.id), { accounts: 0, tax_obligations: 0, bank_accounts: 0, periods: 0 });
  assert.equal(await db.get("counters", `${entity.id}:JE:2026`), null);
  assert.equal(await db.get("settings", `bank-import-draft:${entity.id}:${bank.id}`), null);
  assert.ok(await db.get("settings", "security:two_factor_policy"), "settings of the installation stay");
  assert.deepEqual((await db.get("users", clientUser.id))!.entityIds, ["ent-elsewhere"], "a client login no longer sees the deleted books");
  const audit = await db.list("audit_log", { where: (e) => e.action === "delete" && (e.docId === entity.id || e.docId === c.id) });
  assert.deepEqual(audit.map((e) => e.table).sort(), ["companies", "entities"], "the audit trail records both deletions");
});

test("books that hold anything keep the company, whoever asks: an expense, a worked-on filing, a signed-off reconciliation, ILA's own books", async () => {
  const withEntry = await company();
  const e1 = await booksFor(withEntry);
  const bank = await B.createBankAccount(e1.id, { name: "Bank Contoh IDR", currency: "IDR", accountId: (await accountOf(e1.id, "1-1100")).id });
  await M.recordMoneyMove(e1.id, { kind: "expense", bankAccountId: bank.id, date: "2026-02-03", memo: "Bank fee", lines: [{ accountId: (await accountOf(e1.id, "6-2000")).id, amount: 15_000 }] }, "user-1");
  const plan1 = (await D.companyDeletePlan(withEntry.id))!;
  assert.equal(plan1.books!.empty, false);
  assert.deepEqual(plan1.books!.content, ["1 journal entry", "1 payment"]);
  assert.match(plan1.blockers.join(" "), /keeps its books .*1 journal entry, 1 payment.*never deleted/i);
  await assert.rejects(D.deleteCompany(withEntry.id, { admin: true }), (e: Error) => e instanceof D.CompanyDeleteError && /cannot be deleted/i.test(e.message));
  assert.ok(await db.get("companies", withEntry.id));
  assert.ok(await db.get("entities", e1.id));
  assert.ok((await left(e1.id)).accounts > 50, "nothing of the books was touched");

  const withFiling = await company();
  const e2 = await booksFor(withFiling);
  await db.update("tax_obligations", `${e2.id}:pph21:2026-01`, { status: "reported", reportedAt: "2026-02-18" });
  assert.match((await D.companyDeletePlan(withFiling.id))!.blockers.join(" "), /1 tax filing that was worked on/);

  const reconciled = await company();
  const e3 = await booksFor(reconciled);
  const b3 = await B.createBankAccount(e3.id, { name: "Bank Contoh IDR", currency: "IDR", accountId: (await accountOf(e3.id, "1-1100")).id });
  await db.update("bank_accounts", b3.id, { reconciledThrough: "2026-01-31" });
  assert.match((await D.companyDeletePlan(reconciled.id))!.blockers.join(" "), /1 signed-off bank reconciliation/);

  const own = await company();
  await booksFor(own, { isOwn: true });
  assert.match((await D.companyDeletePlan(own.id))!.blockers.join(" "), /ILA's own books/);
  await assert.rejects(D.deleteCompany(own.id, { admin: true }), /cannot be deleted/i);
});

test("a company named on an invoice, a bill or a recurring document is kept", async () => {
  const seller = await company();
  const books = await booksFor(seller);
  const revenue = await accountOf(books.id, "4-1000");
  const expense = await accountOf(books.id, "6-1300");

  const customer = await company();
  await B.createInvoice(books.id, { customer: { type: "company", id: customer.id, name: customer.name }, date: "2026-03-01", dueDate: "2026-03-15", currency: "IDR", fxRate: 1, lines: [{ description: "Advisory", qty: 1, unitPrice: 5_000_000, accountId: revenue.id, taxCode: "none" }] } as never);
  const p1 = (await D.companyDeletePlan(customer.id))!;
  assert.equal(p1.invoices.count, 1);
  assert.match(p1.blockers.join(" "), /customer on 1 invoice.*company is kept/i);
  await assert.rejects(D.deleteCompany(customer.id, { admin: true }), /cannot be deleted/i);
  assert.ok(await db.get("companies", customer.id));

  const supplier = await company();
  await B.createBill(books.id, { vendor: { type: "company", id: supplier.id, name: supplier.name }, date: "2026-03-02", currency: "IDR", fxRate: 1, lines: [{ description: "Rent", amount: 900_000, accountId: expense.id, taxCode: "none", withholding: "none" }] });
  const p2 = (await D.companyDeletePlan(supplier.id))!;
  assert.equal(p2.bills.count, 1);
  assert.match(p2.blockers.join(" "), /supplier on 1 bill/i);

  const recurring = await company();
  await db.insert("recurring_templates", { id: db.newId(), entityId: books.id, kind: "invoice", name: "Monthly retainer", frequency: "monthly", startDate: "2026-04-01", nextDate: "2026-04-01", status: "active", autoPost: false, payload: { customer: { type: "company", id: recurring.id, name: recurring.name }, lines: [] }, runs: [], createdAt: NOW });
  const p3 = (await D.companyDeletePlan(recurring.id))!;
  assert.equal(p3.recurring, 1);
  assert.match(p3.blockers.join(" "), /named on 1 recurring document/i);

  // A customer typed by hand with the same name is not a link: only the id counts.
  const namesake = await company();
  await B.createInvoice(books.id, { customer: { type: "other", name: namesake.name }, date: "2026-03-03", dueDate: "2026-03-17", currency: "IDR", fxRate: 1, lines: [{ description: "Advisory", qty: 1, unitPrice: 1_000_000, accountId: revenue.id, taxCode: "none" }] } as never);
  assert.deepEqual((await D.companyDeletePlan(namesake.id))!.blockers, []);
});

test("books shared with another company stay with it, and point at it", async () => {
  const first = await company();
  const entity = await booksFor(first);
  const second = await company({ entityId: entity.id });
  const plan = (await D.companyDeletePlan(first.id))!;
  assert.deepEqual([plan.blockers, plan.books, plan.needsAdmin], [[], undefined, false]);
  assert.deepEqual(plan.booksStayWith, { books: entity.name, company: second.name });
  const result = await D.deleteCompany(first.id, { admin: false });
  assert.equal(result.booksDeleted, undefined);
  assert.equal(await db.get("companies", first.id), null);
  const kept = (await db.get("entities", entity.id))!;
  assert.equal(kept.crmCompanyId, second.id, "the books now point at the company that keeps them");
  assert.ok((await left(entity.id)).accounts > 50);
});

test("books found only through the entity's link are treated like the company's own", async () => {
  const c = await company();
  const entity = await booksFor(c);
  await db.update("companies", c.id, { entityId: undefined });
  const plan = (await D.companyDeletePlan(c.id))!;
  assert.equal(plan.books?.id, entity.id, "the entity points at the company even though the company lost its link");
  await D.deleteCompany(c.id, { admin: true });
  assert.equal(await db.get("entities", entity.id), null);
});
