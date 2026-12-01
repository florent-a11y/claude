import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Account, BankAccount } from "../lib/types";

/**
 * The client directory and recurring invoices as a bot is given them (lib/bot-tools-clients.ts,
 * lib/bot-tools-recurring.ts, lib/clients.ts): many clients at once, duplicates found and merged, what may be
 * removed and what never is, an unused bank account, the mail identity, and renewals set up one by one or in bulk.
 * File backend, synthetic data only. lib/db.ts reads ILA_DATA_DIR when it is first loaded, so the temp directory is
 * set before any store module is imported (they are imported in `before`).
 */

const DIR = mkdtempSync(path.join(os.tmpdir(), "ila-bot-clients-"));
process.env.ILA_DATA_DIR = DIR;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.EMAIL_FROM;
process.env.TWO_FACTOR_KEY = "test-key-for-sealing-only-0006";

const ENTITY = "ent-own";
const CO = "PT Contoh Konsultan";
type ApiKey = import("../lib/api-keys").ApiKey;
let db: typeof import("../lib/db").db;
let B: typeof import("../lib/books");
let K: typeof import("../lib/api-keys");
let A: typeof import("../lib/bot-api");
let T: typeof import("../lib/bot-tools");
let R: typeof import("../lib/recurring-services");
let D: typeof import("../lib/dates");
let today: string;
let accounts: Account[];
let bank: BankAccount;
let readKey: ApiKey, clientKey: ApiKey, recKey: ApiKey, admin: ApiKey, adminWide: ApiKey;
const code = (c: string) => accounts.find((a) => a.code === c)!;
const refusal = (status: number, re: RegExp) => (e: unknown) => e instanceof A.BotError && e.status === status && re.test(e.message);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (k: ApiKey, name: string, args: unknown = {}) => T.callTool(k, name, args) as Promise<any>;
const changes = async (k: ApiKey) => K.viewOfKey((await K.listApiKeys()).find((x) => x.id === k.id)!).changedLastHour;
const company = async (name: string) => (await db.list("companies", { where: (c) => c.name === name }))[0];
const invoiceFor = async (id: string, name: string, amount = 1_000_000) => B.postInvoice(ENTITY, (await B.createInvoice(ENTITY, { customer: { type: "company", id, name }, date: "2026-10-05", currency: "IDR", fxRate: 1, lines: [{ description: "Retainer", qty: 1, unitPrice: amount, accountId: code("4-1000").id, taxCode: "none" }] })).id);

before(async () => {
  ({ db } = await import("../lib/db"));
  B = await import("../lib/books");
  K = await import("../lib/api-keys");
  A = await import("../lib/bot-api");
  T = await import("../lib/bot-tools");
  R = await import("../lib/recurring-services");
  D = await import("../lib/dates");
  today = D.todayISO();
  const { buildAccounts } = await import("../lib/coa");
  await db.insert("entities", { id: ENTITY, name: CO, legalName: "PT Contoh Konsultan Indonesia", type: "pt_pma", country: "ID", isOwn: true, baseCurrency: "IDR", fiscalYearStartMonth: 1, tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: false, payroll: false }, status: "active", createdAt: "2026-01-01T00:00:00.000Z" } as never);
  accounts = buildAccounts(ENTITY, () => db.newId());
  await db.insertMany("accounts", accounts);
  bank = await B.createBankAccount(ENTITY, { name: "Operasional IDR", currency: "IDR", accountId: code("1-1100").id });
  await db.insert("companies", { id: "co-lama", name: "PT Klien Lama", type: "pt_pma", country: "ID", status: "active", subscriptions: [], tags: [], createdAt: "2026-02-01T00:00:00.000Z" });
  readKey = (await K.createApiKey({ label: "Reader", scopes: ["read"] })).record;
  clientKey = (await K.createApiKey({ label: "Onboarder", scopes: ["clients"] })).record;
  recKey = (await K.createApiKey({ label: "Reconciler", scopes: ["read", "reconcile"] })).record;
  admin = (await K.createApiKey({ label: "Grok admin", scopes: ["admin"] })).record;
  adminWide = (await K.createApiKey({ label: "Grok admin wide", scopes: ["admin"], anyRecipient: true })).record;
});
after(() => rmSync(DIR, { recursive: true, force: true }));

test("many clients in one call: created, skipped or refused one by one, and never twice", async () => {
  const list = [
    { name: "PT Satu Contoh", legalForm: "pt_pma", quickBooksId: "101", npwp: "0111111111111000", contact: { firstName: "Ayu", lastName: "Satu", email: "Ayu@Satu.test" } },
    { name: "CV Dua Contoh", quickBooksId: "102", contact: { firstName: "Ayu", email: "ayu@satu.test" } },
    { name: "Tiga Contoh Ltd", legalForm: "hk_ltd", country: "hk", tags: ["qbo", " renewals "] },
    { name: "PT. Klien  Lama", quickBooksId: "103" },
    { name: "PT Email Salah", contact: { firstName: "X", email: "not-an-address" } },
    { name: "pt satu contoh" },
    { name: "Nama Lain Sama Sekali", quickBooksId: "101" },
    { name: "PT Negara Salah", country: "Indonesia" },
  ];
  await assert.rejects(call(clientKey, "create_clients", { clients: [{ name: "PT Negara Salah", country: "Indonesia" }] }), (e: unknown) => e instanceof Error && e.name === "ZodError");
  const before = await changes(clientKey);
  const r = await call(clientKey, "create_clients", { clients: list.slice(0, 7) });
  assert.deepEqual([r.sent, r.created, r.skipped, r.failed], [7, 3, 3, 1]);
  assert.deepEqual(r.clients.map((c: { name: string }) => c.name), ["PT Satu Contoh", "CV Dua Contoh", "Tiga Contoh Ltd"]);
  assert.deepEqual(r.skippedList.map((s: { index: number; existingId: string; reason: string }) => [s.index, s.existingId === "co-lama" || s.existingId === r.clients[0].id, /already exists|Repeated in this list|already here as/.test(s.reason)]), [[3, true, true], [5, true, true], [6, true, true]]);
  assert.match(r.skippedList[0].reason, /A client named "PT Klien Lama" already exists/);
  assert.match(r.skippedList[1].reason, /Repeated in this list \(same name as "PT Satu Contoh"\)/);
  assert.match(r.skippedList[2].reason, /Repeated in this list \(same QuickBooks customer as "PT Satu Contoh"\)/);
  assert.deepEqual(r.failedList, [{ index: 4, name: "PT Email Salah", message: '"not-an-address" is not an email address.' }]);
  assert.match(r.note, /confirmed them in ILA Office/);
  assert.equal(await changes(clientKey), before + 1, "seven clients count as one change (ten to a change)");

  const satu = await company("PT Satu Contoh"), dua = await company("CV Dua Contoh"), tiga = await company("Tiga Contoh Ltd");
  assert.deepEqual([satu.type, satu.status, satu.qboCustomerId, satu.npwp, dua.type, dua.status, tiga.country, tiga.tags], ["pt_pma", "active", "101", "0111111111111000", "prospect", "lead", "HK", ["qbo", "renewals"]]);
  // One person, entered once, linked to both companies; marked as entered by the key.
  const contacts = await db.list("contacts");
  assert.deepEqual(contacts.map((c) => [c.firstName, c.email, c.companyIds.length, c.addedByApiKey]), [["Ayu", "ayu@satu.test", 2, "Onboarder (API key)"]]);
  assert.deepEqual([satu.primaryContactId, dua.primaryContactId], [contacts[0].id, contacts[0].id]);
  // A client that was already there takes the QuickBooks id it lacked, so later steps find it by that id.
  assert.equal((await db.get("companies", "co-lama"))!.qboCustomerId, "103");
  assert.equal((await db.list("activities", { where: (a) => a.subject === "Company created" && a.byName === "Onboarder (API key)" })).length, 3);

  // The same list again: nothing new.
  const again = await call(clientKey, "create_clients", { clients: list.slice(0, 7) });
  assert.deepEqual([again.created, again.skipped, again.failed, await db.count("companies"), await db.count("contacts")], [0, 6, 1, 4, 1]);
  // One at a time follows the same rule, by name and by QuickBooks customer.
  await assert.rejects(call(clientKey, "create_client", { name: "Satu Contoh Baru", quickBooksId: "101" }), refusal(409, new RegExp(`QuickBooks customer 101 is already here as "PT Satu Contoh"\\. Its id is ${satu.id}`)));
  await assert.rejects(call(clientKey, "create_client", { name: "PT. SATU CONTOH" }), refusal(409, /already exists/));
  await assert.rejects(call(readKey, "create_clients", { clients: [{ name: "PT Tidak Boleh" }] }), refusal(403, /may not use/));
});

test("a large list goes through in one call and counts against the hourly limit by its size", async () => {
  const clients = Array.from({ length: 200 }, (_, n) => ({ name: `PT Massal ${String(n + 1).padStart(3, "0")}`, quickBooksId: `m-${n + 1}`, contact: { firstName: "Kontak", lastName: String(n + 1), email: `kontak${n + 1}@massal.test` } }));
  const before = await changes(clientKey);
  const started = Date.now();
  const r = await call(clientKey, "create_clients", { clients });
  assert.deepEqual([r.created, r.skipped, r.failed], [200, 0, 0]);
  assert.ok(Date.now() - started < 10_000, "two hundred clients are written together, not one by one");
  assert.equal(await changes(clientKey), before + 20);
  assert.equal((await db.list("companies", { where: (c) => c.name.startsWith("PT Massal") })).length, 200);
  await assert.rejects(call(clientKey, "create_clients", { clients: [...clients, { name: "PT Satu Lagi" }] }), (e: unknown) => e instanceof Error && e.name === "ZodError", "two hundred at most per call");
  // Near the limit, a batch that would go over is refused whole, and says how much room is left.
  const full = (await K.listApiKeys()).find((k) => k.id === clientKey.id)!;
  await db.upsert("settings", { id: `api-key:${clientKey.id}`, value: { ...full, writes: Array.from({ length: K.WRITE_LIMIT_PER_HOUR - 2 }, () => new Date().toISOString()) }, updatedAt: new Date().toISOString() });
  await assert.rejects(call(clientKey, "create_clients", { clients: Array.from({ length: 30 }, (_, n) => ({ name: `PT Lewat Batas ${n}` })) }), refusal(429, /counts as 3 changes and this key has 2 left of its 300/));
  assert.equal((await db.list("companies", { where: (c) => c.name.startsWith("PT Lewat Batas") })).length, 0);
  assert.equal((await call(clientKey, "create_clients", { clients: Array.from({ length: 20 }, (_, n) => ({ name: `PT Pas Batas ${n}` })) })).created, 20);
  await db.removeMany("companies", (await db.list("companies", { where: (c) => /^PT (Massal|Pas Batas)/.test(c.name) })).map((c) => c.id));
  await db.removeMany("contacts", (await db.list("contacts", { where: (c) => (c.email ?? "").endsWith("@massal.test") })).map((c) => c.id));
});

test("duplicates are found with what hangs on them, and two records of one client become one", async () => {
  // The record with history, and the one a second entry made.
  await db.insert("companies", { id: "co-asli", name: "PT Kembar Jaya", type: "pt_pma", country: "ID", status: "active", subscriptions: [], tags: ["retainer"], notes: "Klien sejak 2024.", createdAt: "2026-01-10T00:00:00.000Z" });
  await db.insert("companies", { id: "co-ganda", name: "Kembar Jaya, PT.", type: "prospect", country: "ID", status: "lead", npwp: "0222222222222000", qboCustomerId: "777", address: "Jl. Contoh 1, Denpasar", subscriptions: [{ serviceId: "svc-1", label: "Monthly tax", amount: 2_500_000, currency: "IDR", cadence: "monthly", startedAt: "2026-06-01" }], tags: ["qbo"], notes: "Dari QuickBooks.", attachments: [{ id: "f1", name: "akta.pdf", path: "companies/co-ganda/akta.pdf", size: 10, uploadedAt: "2026-06-01T00:00:00.000Z" }], createdAt: "2026-06-01T00:00:00.000Z" } as never);
  await db.insert("contacts", { id: "ct-ganda", firstName: "Komang", lastName: "Kembar", email: "komang@kembar.test", companyIds: ["co-ganda", "co-lama"], tags: [], createdAt: "2026-06-01T00:00:00.000Z" });
  await db.update("companies", "co-ganda", { primaryContactId: "ct-ganda" });
  await db.insert("activities", { id: "act-1", kind: "note", subject: "Catatan rapat", at: "2026-06-02T00:00:00.000Z", companyId: "co-ganda" } as never);
  const inv = await invoiceFor("co-ganda", "Kembar Jaya, PT.", 2_500_000);
  await invoiceFor("co-asli", "PT Kembar Jaya");
  const bill = await B.postBill(ENTITY, (await B.createBill(ENTITY, { vendor: { type: "company", id: "co-ganda", name: "Kembar Jaya, PT." }, date: "2026-10-06", currency: "IDR", fxRate: 1, lines: [{ description: "Sewa ruang", amount: 500_000, accountId: code("6-1100").id, taxCode: "none", withholding: "none" }] })).id);
  const recurring = await R.createTemplate(ENTITY, { kind: "invoice", name: "Invoice · Kembar", frequency: "monthly", dayOfMonth: 5, startDate: D.addDays(today, 20), nextDate: D.addDays(today, 20), status: "active", autoPost: true, payload: { customer: { type: "company", id: "co-ganda", name: "Kembar Jaya, PT." }, currency: "IDR", fxRate: 1, lines: [{ description: "Monthly tax", qty: 1, unitPrice: 2_500_000, accountId: code("4-1000").id, taxCode: "none" }] } });
  await db.insert("companies", { id: "co-npwp", name: "Nama Dagang Lain", type: "cv", country: "ID", status: "active", npwp: "02.222.222.2-222.2000", subscriptions: [], tags: [], createdAt: "2026-07-01T00:00:00.000Z" });

  const found = await call(readKey, "duplicate_clients");
  const group = (reason: string) => found.duplicates.find((g: { reason: string }) => g.reason === reason);
  assert.deepEqual(group("same name").clients.map((c: { id: string; invoices: number; bills: number; contacts: number; fromQuickBooks: boolean }) => [c.id, c.invoices, c.bills, c.contacts, c.fromQuickBooks]), [["co-asli", 1, 0, 0, false], ["co-ganda", 1, 1, 1, true]]);
  assert.deepEqual(group("same tax number").clients.map((c: { id: string }) => c.id), ["co-ganda", "co-npwp"]);
  assert.equal(found.groups, 2);

  await assert.rejects(call(readKey, "merge_clients", { keep: "co-asli", duplicate: "co-ganda" }), refusal(403, /may not use/));
  await assert.rejects(call(recKey, "delete_client", { client: "co-ganda" }), refusal(403, /may not use/));
  await assert.rejects(call(admin, "merge_clients", { keep: "co-asli", duplicate: "co-asli" }), refusal(400, /same record/));
  await assert.rejects(call(admin, "merge_clients", { keep: "co-asli", duplicate: "PT Tidak Ada" }), refusal(404, /No client/));
  await assert.rejects(call(admin, "merge_clients", { keep: "Kembar Jaya", duplicate: "co-ganda" }), refusal(409, /fits several clients/), "a shared name needs the ids");
  // A record that is on documents is never simply deleted.
  await assert.rejects(call(admin, "delete_client", { client: "co-ganda" }), refusal(409, /is kept\. It is the customer on 1 invoice/));

  const m = await call(admin, "merge_clients", { keep: "co-asli", duplicate: "co-ganda" });
  assert.deepEqual([m.merged, m.kept.name, m.removed.name, m.moved, m.filled.sort()], [true, "PT Kembar Jaya", "Kembar Jaya, PT.", { contacts: 1, timeline: 1, invoices: 1, bills: 1, recurring: 1, withholdingSlips: 0, vatRows: 0, files: 1, engagements: 1 }, ["address", "npwp", "primaryContactId", "qboCustomerId"]]);
  assert.equal(await db.get("companies", "co-ganda"), null);
  const kept = (await db.get("companies", "co-asli"))!;
  assert.deepEqual([kept.npwp, kept.qboCustomerId, kept.address, kept.primaryContactId, kept.type, kept.status, kept.tags.sort(), kept.notes, kept.subscriptions.length, kept.attachments?.map((f) => f.path)],
    ["0222222222222000", "777", "Jl. Contoh 1, Denpasar", "ct-ganda", "pt_pma", "active", ["qbo", "retainer"], "Klien sejak 2024.\n\nDari QuickBooks.", 1, ["companies/co-ganda/akta.pdf"]]);
  assert.deepEqual((await db.get("contacts", "ct-ganda"))!.companyIds.sort(), ["co-asli", "co-lama"]);
  assert.equal((await db.get("activities", "act-1"))!.companyId, "co-asli");
  // The documents now point at the record that stays, and still carry the name they were issued in.
  const moved = (await db.get("invoices", inv.id))!;
  assert.deepEqual([moved.customer.id, moved.customer.name, moved.status, moved.total, (await db.get("journal_entries", moved.journalId!))!.status], ["co-asli", "Kembar Jaya, PT.", "sent", 2_500_000, "posted"]);
  assert.equal((await db.get("bills", bill.id))!.vendor.id, "co-asli");
  assert.equal(((await db.get("recurring_templates", recurring.id))!.payload as { customer: { id: string } }).customer.id, "co-asli");
  const [note] = await db.list("activities", { where: (a) => a.companyId === "co-asli" && a.subject.startsWith("Merged with") });
  assert.deepEqual([note.subject, note.byName], ["Merged with Kembar Jaya, PT.", "Grok admin (API key)"]);
  assert.equal((await call(readKey, "trial_balance", { company: CO })).balanced, true);
  assert.equal((await call(readKey, "duplicate_clients")).duplicates.some((g: { reason: string }) => g.reason === "same name"), false);
});

test("books follow a merge, and two ledgers with history are never merged by a key", async () => {
  const { buildAccounts } = await import("../lib/coa");
  const books = async (id: string, name: string, companyId: string) => {
    await db.insert("entities", { id, name, legalName: name, type: "pt_pma", country: "ID", isOwn: false, baseCurrency: "IDR", fiscalYearStartMonth: 1, crmCompanyId: companyId, tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: false, payroll: false }, status: "active", createdAt: "2026-01-01T00:00:00.000Z" } as never);
    await db.insertMany("accounts", buildAccounts(id, () => db.newId()));
  };
  const client = (id: string, name: string, entityId?: string) => db.insert("companies", { id, name, type: "pt_pma", country: "ID", status: "active", subscriptions: [], tags: [], entityId, createdAt: "2026-03-01T00:00:00.000Z" });
  // The duplicate has the books, the kept record none: the books change hands.
  await client("co-a1", "PT Buku Pindah"); await client("co-a2", "PT Buku Pindah (lama)", "ent-a"); await books("ent-a", "PT Buku Pindah", "co-a2");
  const a = await call(admin, "merge_clients", { keep: "co-a1", duplicate: "co-a2" });
  assert.match(a.books, /now belong to PT Buku Pindah/);
  assert.deepEqual([(await db.get("companies", "co-a1"))!.entityId, (await db.get("entities", "ent-a"))!.crmCompanyId, await db.count("accounts", { entityId: "ent-a" }) > 50], ["ent-a", "co-a1", true]);
  // Both have books, the duplicate's are empty: they go with it.
  await client("co-b1", "PT Dua Buku", "ent-b1"); await books("ent-b1", "PT Dua Buku", "co-b1");
  await client("co-b2", "PT Dua Buku (salin)", "ent-b2"); await books("ent-b2", "PT Dua Buku salin", "co-b2");
  const b = await call(admin, "merge_clients", { keep: "co-b1", duplicate: "co-b2" });
  assert.match(b.books, /empty books of PT Dua Buku \(salin\) were removed/);
  assert.deepEqual([await db.get("entities", "ent-b2"), await db.count("accounts", { entityId: "ent-b2" }), (await db.get("entities", "ent-b1"))?.name], [null, 0, "PT Dua Buku"]);
  // Both have books with entries: refused before anything moves.
  await client("co-c1", "PT Dua Riwayat", "ent-c1"); await books("ent-c1", "PT Dua Riwayat", "co-c1");
  await client("co-c2", "PT Dua Riwayat (lama)", "ent-c2"); await books("ent-c2", "PT Dua Riwayat lama", "co-c2");
  const acc = async (entityId: string, c: string) => (await db.list("accounts", { where: (x) => x.entityId === entityId && x.code === c }))[0];
  for (const e of ["ent-c1", "ent-c2"]) {
    const [dr, cr] = [await acc(e, "6-9000"), await acc(e, "2-1100")];
    await (await import("../lib/posting")).postJournal(e, { date: "2026-09-30", memo: "Akrual", source: "manual", lines: [{ accountId: dr.id, accountCode: dr.code, debit: 1_000, credit: 0 }, { accountId: cr.id, accountCode: cr.code, debit: 0, credit: 1_000 }] });
  }
  await db.insert("contacts", { id: "ct-c2", firstName: "Dewi", lastName: "Riwayat", companyIds: ["co-c2"], tags: [], createdAt: "2026-03-01T00:00:00.000Z" });
  await assert.rejects(call(admin, "merge_clients", { keep: "co-c1", duplicate: "co-c2" }), refusal(400, /Both records keep books with history .* decided by a person/));
  assert.deepEqual([(await db.get("contacts", "ct-c2"))!.companyIds, Boolean(await db.get("companies", "co-c2")), Boolean(await db.get("entities", "ent-c2"))], [["co-c2"], true, true], "nothing was moved");
  await assert.rejects(call(admin, "delete_client", { client: "co-c2" }), refusal(409, /Books with history are never deleted/));
});

test("a record nothing depends on is removed; one with history is kept, or set inactive", async () => {
  await db.insert("companies", { id: "co-test", name: "TEST Klien Coba", type: "prospect", country: "ID", status: "lead", subscriptions: [], tags: [], createdAt: "2026-11-30T00:00:00.000Z" });
  await db.insert("contacts", { id: "ct-test", firstName: "Tes", lastName: "Coba", companyIds: ["co-test"], tags: [], createdAt: "2026-11-30T00:00:00.000Z" });
  const gone = await call(admin, "delete_client", { client: "test klien coba" });
  assert.deepEqual([gone.deleted, gone.client, gone.contactsUnlinked, await db.get("companies", "co-test"), (await db.get("contacts", "ct-test"))!.companyIds], [true, "TEST Klien Coba", 1, null, []]);
  await assert.rejects(call(admin, "delete_client", { client: "co-test" }), refusal(404, /No client/));
  // On an invoice: kept, and set inactive when asked.
  const kept = await call(admin, "delete_client", { client: "co-asli", deactivateIfKept: true });
  assert.deepEqual([kept.deleted, kept.deactivated, kept.keptBecause.length > 0, (await db.get("companies", "co-asli"))!.status], [false, true, true, "inactive"]);
  assert.equal((await db.list("invoices", { where: (i) => i.customer.id === "co-asli" })).length, 2, "its invoices are untouched");
  // The firm's own books are never a client to delete.
  await db.insert("companies", { id: "co-own", name: CO, type: "pt_pma", country: "ID", status: "active", subscriptions: [], tags: [], entityId: ENTITY, createdAt: "2026-01-01T00:00:00.000Z" });
  await assert.rejects(call(admin, "delete_client", { client: "co-own" }), refusal(409, /is kept/));
  assert.ok(await db.get("entities", ENTITY));
});

test("a bank account that was never used is removed; one that was used is kept", async () => {
  const made = await call(admin, "create_bank_account", { company: CO, name: "TEST BCA 000111", bankName: "BCA" });
  const glCode = made.bankAccount.ledgerAccount.split(" ")[0];
  const r = await call(admin, "remove_bank_account", { company: CO, bankAccount: "test bca" });
  assert.deepEqual([r.removed, r.bankAccount, r.ledgerAccountRemoved, await db.get("bank_accounts", made.bankAccount.id), (await db.list("accounts", { where: (x) => x.entityId === ENTITY && x.code === glCode })).length], [true, "TEST BCA 000111", made.bankAccount.ledgerAccount, null, 0]);
  await assert.rejects(call(admin, "remove_bank_account", { company: CO, bankAccount: "TEST BCA 000111" }), refusal(404, /no bank account/));
  // On an account of the standard chart: the bank record goes, the chart keeps its account.
  const onChart = await call(admin, "create_bank_account", { company: CO, name: "Rekening USD coba", currency: "USD", account: "1-1110" });
  const r2 = await call(admin, "remove_bank_account", { company: CO, bankAccount: onChart.bankAccount.id });
  assert.deepEqual([r2.removed, r2.ledgerAccountRemoved, r2.ledgerAccountKept, Boolean(code("1-1110") && (await db.get("accounts", code("1-1110").id)))], [true, undefined, "1-1110 Bank USD", true]);
  // The account the invoices were posted against has no entry yet, but one with an entry on it is kept.
  await call(admin, "record_expense", { company: CO, bankAccount: "Operasional IDR", date: "2026-10-07", memo: "Biaya admin", lines: [{ account: "6-2000", amount: 15_000 }] });
  await assert.rejects(call(admin, "remove_bank_account", { company: CO, bankAccount: "Operasional IDR" }), refusal(409, /is kept: it holds 1 payment, 1 journal entry on its ledger account/));
  const off = await call(admin, "remove_bank_account", { company: CO, bankAccount: "Operasional IDR", deactivateIfUsed: true });
  assert.deepEqual([off.removed, off.deactivated, (await db.get("bank_accounts", bank.id))!.active], [false, true, false]);
  await db.update("bank_accounts", bank.id, { active: true });
  await assert.rejects(call(recKey, "remove_bank_account", { company: CO, bankAccount: "Operasional IDR" }), refusal(403, /may not use/));
});

test("who the emails come from is read, never set", async () => {
  assert.deepEqual(await call(readKey, "mail_identity"), { connected: false, note: "No mailbox is connected: nothing can be sent. An administrator connects one in ILA Office under Settings, Email." });
  const S = await import("../lib/email-settings");
  await S.storeMailSettings(S.draftMailSettings({ provider: "smtp", host: "smtp.contoh.test", port: 465, user: "mailbox@contoh.test", password: "abcdabcdabcdabcd", fromName: "PT Contoh Konsultan", fromAddress: "accounting@contoh.test", replyTo: "tax@contoh.test", bcc: "arsip@contoh.test, bos@contoh.test" }, null).settings);
  const id = await call(readKey, "mail_identity");
  assert.deepEqual([id.connected, id.sendsFrom, id.senderName, id.repliesGoTo, id.replyToIsSet, id.mailbox, id.copiedOnEveryMessage], [true, "accounting@contoh.test", "PT Contoh Konsultan", "tax@contoh.test", true, "mailbox@contoh.test (sending as its alias)", 2]);
  assert.ok(!/abcdabcd|password|sealed|arsip@/i.test(JSON.stringify(id)), "neither the password nor the copy addresses");
  assert.match(id.changedBy, /A person, in ILA Office under Settings, Email/);
  assert.deepEqual(T.BOT_TOOLS.filter((t) => /mail|sender|reply/i.test(t.name)).map((t) => [t.name, Boolean(t.write)]), [["mail_identity", false]], "no tool changes the mail identity");
  await S.removeMailSettings();
});

test("a recurring invoice: set up once, created on its date, changed, paused and removed", async () => {
  const first = D.addDays(today, 12), satu = await company("PT Satu Contoh");
  const made = await call(admin, "create_recurring_invoice", { company: CO, customer: "pt satu contoh", frequency: "monthly", firstDate: first, lines: [{ description: "Monthly accounting", unitPrice: 3_000_000 }, { description: "Payroll service", qty: 2, unitPrice: 500_000, account: "4-1300" }], dueDays: 14 });
  assert.deepEqual([made.created, made.recurring.name, made.recurring.party, made.recurring.frequency, made.recurring.nextDate, made.recurring.status, made.recurring.createdAs, made.recurring.amountBeforeTax, made.recurring.currency, made.recurring.dueDays, made.recurring.created], [true, "Invoice · PT Satu Contoh", "PT Satu Contoh", "monthly", first, "active", "posted", 4_000_000, "IDR", 14, 0]);
  const stored = (await db.get("recurring_templates", made.recurring.id))!;
  const payload = stored.payload as { customer: { type: string; id: string }; lines: Array<{ accountId: string; taxCode: string; qty: number }> };
  assert.deepEqual([stored.kind, stored.dayOfMonth, payload.customer.type, payload.customer.id, payload.lines.map((l) => [accounts.find((a) => a.id === l.accountId)!.code, l.taxCode, l.qty])], ["invoice", Number(first.slice(8)), "company", satu.id, [["4-1000", "none", 1], ["4-1300", "none", 2]]]);

  // What a program gets wrong.
  const base = { company: CO, customer: "PT Satu Contoh", frequency: "monthly", firstDate: first, lines: [{ description: "Monthly accounting", unitPrice: 3_000_000 }, { description: "Payroll service", qty: 2, unitPrice: 500_000 }] };
  await assert.rejects(call(admin, "create_recurring_invoice", base), refusal(409, new RegExp(`same recurring invoice already exists.* Its id is ${made.recurring.id}`)));
  await assert.rejects(call(admin, "create_recurring_invoice", { ...base, frequency: "annual", firstDate: D.addDays(today, -1) }), refusal(400, /is in the past: every invoice missed since then would be created/));
  await assert.rejects(call(admin, "create_recurring_invoice", { ...base, frequency: "annual", endDate: D.addDays(first, -5) }), refusal(400, /end date is before/));
  await assert.rejects(call(admin, "create_recurring_invoice", { ...base, frequency: "annual", lines: [{ description: "x", unitPrice: 1, account: "4-7777" }] }), refusal(404, /No account "4-7777"/));
  await assert.rejects(call(admin, "create_recurring_invoice", { ...base, frequency: "annual", lines: [{ description: "Gratis", unitPrice: 0 }] }), refusal(400, /for nothing/));
  await assert.rejects(call(admin, "create_recurring_invoice", { ...base, frequency: "annual", customerEmail: "someone@elsewhere.test" }), refusal(403, /address on record only/));
  await assert.rejects(call(admin, "create_recurring_invoice", { ...base, frequency: "every 2 months" }), (e: unknown) => e instanceof Error && e.name === "ZodError");
  await assert.rejects(call(recKey, "create_recurring_invoice", base), refusal(403, /may not use/));
  assert.equal(await db.count("recurring_templates", { entityId: ENTITY }), 2, "only the one above was added (one more exists from the merge test)");

  // The daily run creates the invoice on its date, posted, with the due date and the price of the template.
  const run = await R.runDue(first);
  assert.deepEqual([run.created, run.failed], [1, 0]);
  const invoice = (await db.list("invoices", { where: (i) => i.customer.id === satu.id }))[0];
  assert.deepEqual([invoice.date, invoice.dueDate, invoice.status, invoice.total, invoice.lines.length, Boolean(invoice.journalId)], [first, D.addDays(first, 14), "sent", 4_000_000, 2, true]);
  const listed = (await call(readKey, "recurring_documents", { company: CO, search: "satu" })).recurring[0];
  assert.deepEqual([listed.created, listed.lastRun.document, listed.lastRun.date, listed.nextDate > first], [1, invoice.number, first, true]);

  // A new price for the next renewal; what was already invoiced stays.
  const raised = await call(admin, "update_recurring", { company: CO, recurring: made.recurring.id, lines: [{ description: "Monthly accounting", unitPrice: 3_500_000 }], name: "Retainer · PT Satu Contoh" });
  assert.deepEqual([raised.changed.sort(), raised.recurring.name, raised.recurring.amountBeforeTax, (await db.get("invoices", invoice.id))!.total], [["content", "name"], "Retainer · PT Satu Contoh", 3_500_000, 4_000_000]);
  await assert.rejects(call(admin, "update_recurring", { company: CO, recurring: made.recurring.id }), refusal(400, /Say what to change/));
  await assert.rejects(call(admin, "update_recurring", { company: CO, recurring: made.recurring.id, nextDate: D.addDays(today, -3) }), refusal(400, /in the past/));
  await assert.rejects(call(admin, "update_recurring", { company: CO, recurring: "Tidak Ada" }), refusal(404, /No recurring document/));
  // Paused: the daily run leaves it alone. Resumed after its date has passed: only with a new date.
  assert.equal((await call(admin, "update_recurring", { company: CO, recurring: "Retainer · PT Satu Contoh", status: "paused" })).recurring.status, "paused");
  assert.equal((await R.runDue(D.addDays(first, 400))).created > 0 && (await db.list("invoices", { where: (i) => i.customer.id === satu.id })).length, 1, "nothing more was created for the paused one");
  // As it stands after months of pause: started long ago, its next date well behind.
  await db.update("recurring_templates", made.recurring.id, { startDate: D.addDays(today, -70), nextDate: D.addDays(today, -40) });
  await assert.rejects(call(admin, "update_recurring", { company: CO, recurring: made.recurring.id, status: "active" }), refusal(409, /has passed while it was paused\. Give `nextDate`/));
  const resumed = await call(admin, "update_recurring", { company: CO, recurring: made.recurring.id, status: "active", nextDate: D.addDays(today, 5), endDate: D.addDays(today, 400) });
  assert.deepEqual([resumed.recurring.status, resumed.recurring.nextDate, resumed.recurring.endDate], ["active", D.addDays(today, 5), D.addDays(today, 400)]);
  assert.equal((await call(admin, "update_recurring", { company: CO, recurring: made.recurring.id, endDate: null })).recurring.endDate, undefined);

  const gone = await call(admin, "delete_recurring", { company: CO, recurring: made.recurring.id });
  assert.deepEqual([gone.deleted, gone.documentsItCreated, await db.get("recurring_templates", made.recurring.id), (await db.get("invoices", invoice.id))!.status], [true, 1, null, "sent"]);
});

test("renewals in bulk: each one on its own, found by QuickBooks customer, and never twice", async () => {
  const next = D.addDays(today, 30), lama = (await db.get("companies", "co-lama"))!;
  const invoices = [
    { customer: "whatever the export calls it", customerQuickBooksId: "103", frequency: "annual", firstDate: next, lines: [{ description: "Virtual office renewal", unitPrice: 12_000_000 }] },
    { customer: "CV Dua Contoh", frequency: "quarterly", firstDate: next, autoPost: false, lines: [{ description: "Quarterly bookkeeping", unitPrice: 4_500_000 }], discount: 500_000 },
    { customer: "Bukan Klien Terdaftar", frequency: "semiannual", firstDate: next, lines: [{ description: "LKPM report", unitPrice: 2_000_000 }] },
    { customer: "PT Klien Lama", frequency: "annual", firstDate: D.addDays(next, 3), lines: [{ description: "Virtual office renewal", unitPrice: 12_000_000 }] },
    { customer: "CV Dua Contoh", frequency: "monthly", firstDate: D.addDays(today, -10), lines: [{ description: "Terlambat", unitPrice: 1_000_000 }] },
    { customer: "CV Dua Contoh", frequency: "weekly", firstDate: next, currency: "USD", fxRate: 16_000, lines: [{ description: "Advisory", unitPrice: 100 }] },
  ];
  const before = await changes(admin);
  const r = await call(admin, "create_recurring_invoices", { company: CO, invoices });
  assert.deepEqual([r.sent, r.created, r.skipped, r.failed, r.notInDirectory], [6, 4, 1, 1, 1]);
  assert.equal(await changes(admin), before + 1, "six in one call count as one change");
  assert.deepEqual(r.recurring.map((t: { party: string; frequency: string; nextDate: string; amountBeforeTax: number; currency: string }) => [t.party, t.frequency, t.nextDate, t.amountBeforeTax, t.currency]),
    [["PT Klien Lama", "annual", next, 12_000_000, "IDR"], ["CV Dua Contoh", "quarterly", next, 4_000_000, "IDR"], ["Bukan Klien Terdaftar", "semiannual", next, 2_000_000, "IDR"], ["CV Dua Contoh", "weekly", next, 100, "USD"]]);
  assert.match(r.recurring[2].note, /not in the directory/);
  assert.deepEqual(r.skippedList.map((s: { index: number; customer: string; existingId: string }) => [s.index, s.customer, s.existingId]), [[3, "PT Klien Lama", r.recurring[0].id]], "the same renewal for the same client, named differently in the list");
  assert.deepEqual(r.failedList.map((f: { index: number; message: string }) => [f.index, /in the past/.test(f.message)]), [[4, true]]);
  const byQbo = (await db.get("recurring_templates", r.recurring[0].id))!;
  assert.deepEqual([(byQbo.payload as { customer: { id: string; name: string } }).customer, byQbo.autoPost], [{ type: "company", id: lama.id, name: "PT Klien Lama", email: undefined, npwp: undefined, address: undefined }, true]);
  assert.equal((await db.get("recurring_templates", r.recurring[1].id))!.autoPost, false);
  assert.equal(((await db.get("recurring_templates", r.recurring[3].id))!.payload as { fxRate: number }).fxRate, 16_000);

  // The same list again: nothing is created twice.
  const again = await call(admin, "create_recurring_invoices", { company: CO, invoices });
  assert.deepEqual([again.created, again.skipped, again.failed], [0, 5, 1]);
  await assert.rejects(call(admin, "create_recurring_invoices", { company: CO, invoices: Array.from({ length: 101 }, () => invoices[0]) }), (e: unknown) => e instanceof Error && e.name === "ZodError");

  const all = await call(readKey, "recurring_documents", { company: CO, kind: "invoice", status: "active" });
  assert.ok(all.total >= 4 && all.recurring.every((t: { status: string; kind: string }) => t.status === "active" && t.kind === "invoice"));
  assert.equal((await call(readKey, "recurring_documents", { company: CO, dueBy: D.addDays(today, 25) })).recurring.every((t: { nextDate: string }) => t.nextDate <= D.addDays(today, 25)), true);
  // A draft is created when asked for: a person posts it after checking.
  await R.runDue(next);
  const draft = (await db.list("invoices", { where: (i) => i.customer.name === "CV Dua Contoh" && i.date === next && i.currency === "IDR" }))[0];
  assert.deepEqual([draft.status, draft.total, draft.discount], ["draft", 4_000_000, 500_000]);
  // A key that may choose recipients may put an address on a renewal; the others never.
  const wide = await call(adminWide, "create_recurring_invoice", { company: CO, customer: "PT Alamat Sendiri", customerEmail: "finance@alamat.test", frequency: "annual", firstDate: next, lines: [{ description: "Domicile letter", unitPrice: 5_000_000 }] });
  assert.equal(((await db.get("recurring_templates", wide.recurring.id))!.payload as { customer: { email: string } }).customer.email, "finance@alamat.test");
});
