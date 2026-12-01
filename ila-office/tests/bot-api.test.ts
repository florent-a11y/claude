import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fakeSmtp } from "./helpers/fake-smtp";
import type { Account, BankAccount, Invoice } from "../lib/types";

/**
 * API keys and what a bot may do with one (lib/api-keys.ts, lib/bot-api.ts, lib/bot-http.ts), on the file backend,
 * with a mail server that runs inside the test (tests/helpers/fake-smtp.ts): nothing leaves this machine. Synthetic
 * data only. lib/db.ts reads ILA_DATA_DIR when it is first loaded, so the temp directory is set before any store
 * module is imported (they are imported in `before`), and the Supabase, Resend and key variables are set here so a
 * developer's environment is never used.
 */

const DIR = mkdtempSync(path.join(os.tmpdir(), "ila-bot-"));
process.env.ILA_DATA_DIR = DIR;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.EMAIL_FROM;
delete process.env.EMAIL_BCC;
process.env.TWO_FACTOR_KEY = "test-key-for-sealing-only-0002";

const ENTITY = "ent-bot";
let db: typeof import("../lib/db").db;
let B: typeof import("../lib/books");
let K: typeof import("../lib/api-keys");
let A: typeof import("../lib/bot-api");
let H: typeof import("../lib/bot-http");
let S: typeof import("../lib/email-settings");
let smtp: Awaited<ReturnType<typeof fakeSmtp>>;
let accounts: Account[];
let bank: BankAccount;
let bot: import("../lib/api-keys").ApiKey, botKey: string;
let wide: import("../lib/api-keys").ApiKey;
const code = (c: string) => accounts.find((a) => a.code === c)!;

async function invoice(customer: Invoice["customer"], total = 5_000_000, post = true): Promise<Invoice> {
  const draft = await B.createInvoice(ENTITY, { customer, date: "2026-11-02", dueDate: "2026-11-16", currency: "IDR", fxRate: 1, lines: [{ description: "Advisory", qty: 1, unitPrice: total, accountId: code("4-1000").id, taxCode: "none" }] } as never);
  return post ? B.postInvoice(ENTITY, draft.id) : draft;
}
const connect = async () => S.storeMailSettings(S.draftMailSettings({ provider: "smtp", host: "127.0.0.1", port: smtp.port, user: "accounting@contoh.test", password: "abcdabcdabcdabcd", fromName: "PT Contoh Jasa" }, null).settings);
const refusal = (status: number, re: RegExp) => (e: unknown) => e instanceof A.BotError && e.status === status && re.test(e.message);

before(async () => {
  ({ db } = await import("../lib/db"));
  B = await import("../lib/books");
  K = await import("../lib/api-keys");
  A = await import("../lib/bot-api");
  H = await import("../lib/bot-http");
  S = await import("../lib/email-settings");
  smtp = await fakeSmtp("abcdabcdabcdabcd");
  const { buildAccounts } = await import("../lib/coa");
  await db.insert("entities", { id: ENTITY, name: "PT Contoh Jasa", legalName: "PT Contoh Jasa Indonesia", type: "pt_pma", country: "ID", isOwn: false, baseCurrency: "IDR", fiscalYearStartMonth: 1, tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: true, payroll: false }, status: "active", createdAt: "2026-01-01T00:00:00.000Z" } as never);
  accounts = buildAccounts(ENTITY, () => db.newId());
  await db.insertMany("accounts", accounts);
  bank = await B.createBankAccount(ENTITY, { name: "Operasional IDR", currency: "IDR", accountId: code("1-1100").id });
  await connect();
});
after(async () => { await smtp.close(); rmSync(DIR, { recursive: true, force: true }); });

test("a key is shown once, kept as a hash, and opens the door only while it is live", async () => {
  const made = await K.createApiKey({ label: " Grok bot\r\n " }, { name: "Admin" });
  bot = made.record; botKey = made.key;
  assert.match(botKey, /^ila_[A-Za-z0-9_-]{32}$/);
  assert.deepEqual([bot.label, bot.anyRecipient, bot.hint, bot.createdByName], ["Grok bot", false, botKey.slice(-4), "Admin"]);
  const stored = JSON.stringify(await db.list("settings", { where: (s) => s.id.startsWith("api-key:") }));
  assert.ok(!stored.includes(botKey), "the key itself is not stored");
  assert.equal("hash" in K.viewOfKey(bot), false, "pages do not get the hash either");
  await assert.rejects(K.createApiKey({ label: "  " }), /name/i);

  assert.equal((await K.authenticateApiKey(`Bearer ${botKey}`))?.id, bot.id);
  assert.equal((await K.authenticateApiKey(`bearer ${botKey}`))?.id, bot.id);
  for (const bad of [null, "", botKey, `Bearer ${botKey}x`, "Bearer ila_short", `Basic ${botKey}`, `Bearer ${botKey.replace("ila_", "xyz_")}`]) assert.equal(await K.authenticateApiKey(bad), null, String(bad));
  assert.ok((await K.listApiKeys())[0].lastUsedAt, "its use is noted");

  const gone = await K.createApiKey({ label: "Old bot" });
  await K.revokeApiKey(gone.record.id, { name: "Admin" });
  assert.equal(await K.authenticateApiKey(`Bearer ${gone.key}`), null, "a revoked key stops working at once");
  assert.deepEqual((await K.listApiKeys()).find((k) => k.id === gone.record.id)?.revokedByName, "Admin");
  wide = (await K.createApiKey({ label: "Wide bot", anyRecipient: true })).record;
});

test("a bot finds invoices without being handed addresses", async () => {
  const withEmail = await invoice({ type: "other", name: "PT Pelanggan Contoh", email: "finance@pelanggan.test" });
  const without = await invoice({ type: "other", name: "CV Tanpa Email" }, 1_000_000);
  const list = await A.botListInvoices({});
  assert.deepEqual(list.map((i) => [i.number, i.customer, i.status, i.total, i.outstanding, i.hasEmailOnRecord, i.company]), [
    [without.number, "CV Tanpa Email", "sent", 1_000_000, 1_000_000, false, "PT Contoh Jasa"], [withEmail.number, "PT Pelanggan Contoh", "sent", 5_000_000, 5_000_000, true, "PT Contoh Jasa"],
  ]);
  assert.ok(!JSON.stringify(list).includes("finance@pelanggan.test"));
  assert.deepEqual((await A.botListInvoices({ search: "pelanggan" })).map((i) => i.number), [withEmail.number]);
  assert.deepEqual((await A.botListInvoices({ search: withEmail.number.toLowerCase(), company: "contoh jasa", status: "sent", limit: 1 })).length, 1);
  assert.deepEqual(await A.botListInvoices({ status: "paid" }), []);
  await assert.rejects(A.botListInvoices({ company: "PT Tidak Ada" }), refusal(404, /No company/));
});

test("an invoice is sent to the address on record with its PDF, and the send is written down under the key's name", async () => {
  const [, inv] = await A.botListInvoices({});
  const before = smtp.messages.length;
  const res = await H.withBot(new Request("http://localhost/api/bot/invoices/send", { method: "POST", headers: { authorization: `Bearer ${botKey}` } }), (key) => A.botSendInvoice(key, { invoice: inv.number }));
  assert.equal(res.status, 200);
  const body = await res.json() as import("../lib/bot-api").BotSent;
  assert.deepEqual([body.sent, body.document, body.to, body.cc, body.from, body.attachment, body.customer], [true, inv.number, "finance@pelanggan.test", [], "accounting@contoh.test", `${inv.number}.pdf`, "PT Pelanggan Contoh"]);
  assert.equal(smtp.messages.length, before + 1);
  const m = smtp.messages.at(-1)!;
  assert.deepEqual(m.to, ["finance@pelanggan.test"]);
  assert.match(m.data, new RegExp(`Subject: Invoice ${inv.number} from PT Contoh Jasa Indonesia`));
  assert.match(m.data, /application\/pdf/);
  assert.match(m.data, /Please find attached invoice/);
  const stored = (await db.get("invoices", inv.id))!;
  assert.ok(stored.sentAt);
  const [activity] = await db.list("activities", { where: (a) => a.kind === "email" && a.subject.startsWith(inv.number) });
  assert.deepEqual([activity.byName, activity.subject], ["Grok bot (API key)", `${inv.number} emailed to finance@pelanggan.test with the PDF attached`]);
  const audit = await db.list("audit_log", { where: (e) => e.table === "invoices" && e.docId === inv.id && e.action === "update" });
  assert.equal(audit.at(-1)?.userName, "Grok bot (API key)", "the audit trail names the key, not a person");
  assert.equal((await K.listApiKeys()).find((k) => k.id === bot.id)!.sends?.length, 1);
});

test("what a key bound to the address on record is refused", async () => {
  const list = await A.botListInvoices({});
  const inv = list.find((i) => i.hasEmailOnRecord)!, bare = list.find((i) => !i.hasEmailOnRecord)!;
  const before = smtp.messages.length;
  await assert.rejects(A.botSendInvoice(bot, { invoice: inv.number, to: "someone@elsewhere.test" }), refusal(403, /address on record only \(f•••@pelanggan\.test\)/));
  await assert.rejects(A.botSendInvoice(bot, { invoice: inv.number, cc: ["someone@elsewhere.test"] }), refusal(403, /cannot add CC/));
  await assert.rejects(A.botSendInvoice(bot, { invoice: inv.number, to: "Budi <finance@pelanggan.test>" }), refusal(400, /not an email address/));
  await assert.rejects(A.botSendInvoice(bot, { invoice: bare.number }), refusal(422, /No email address is on record/));
  await assert.rejects(A.botSendInvoice(bot, { invoice: "INV-1999-0001" }), refusal(404, /No invoice/));
  await assert.rejects(A.botSendInvoice(bot, { invoice: " " }), refusal(400, /which invoice/));
  // Whatever the bot has read cannot leave in a message it wrote: the standard wording only.
  await assert.rejects(A.botSendInvoice(bot, { invoice: inv.number, message: "Dear client, here is what I found in the books." }), refusal(403, /standard message only/));
  await assert.rejects(A.botSendInvoice(wide, { invoice: inv.number, message: "x".repeat(5001) }), refusal(400, /too long/));
  const draft = await invoice({ type: "other", name: "PT Draf", email: "a@draf.test" }, 2_000_000, false);
  await assert.rejects(A.botSendInvoice(bot, { invoice: draft.id }), refusal(409, /still a draft/));
  assert.equal((await db.get("invoices", draft.id))!.status, "draft", "a bot never posts an invoice by sending it");
  const voided = await B.voidInvoice(ENTITY, (await invoice({ type: "other", name: "PT Batal", email: "a@batal.test" }, 3_000_000)).id);
  await assert.rejects(A.botSendInvoice(bot, { invoice: voided.number }), refusal(409, /void/));
  assert.equal(smtp.messages.length, before, "nothing left the mailbox");
  assert.equal((await K.listApiKeys()).find((k) => k.id === bot.id)!.sends?.length, 1, "a refusal does not count as a send");
  // The same address in another case is the address on record.
  assert.equal((await A.botSendInvoice(bot, { invoice: inv.number, to: "Finance@Pelanggan.test" })).to, "Finance@Pelanggan.test");
  assert.match(smtp.messages.at(-1)!.data, /Please find attached invoice/);
});

test("a key that may send to any address can name the recipient and copies", async () => {
  const bare = (await A.botListInvoices({})).find((i) => !i.hasEmailOnRecord)!;
  const sent = await A.botSendInvoice(wide, { invoice: bare.number, to: "owner@tanpa-email.test", cc: ["partner@tanpa-email.test"] });
  assert.deepEqual([sent.to, sent.cc], ["owner@tanpa-email.test", ["partner@tanpa-email.test"]]);
  assert.deepEqual([...smtp.messages.at(-1)!.to].sort(), ["owner@tanpa-email.test", "partner@tanpa-email.test"]);
  await A.botSendInvoice(wide, { invoice: bare.number, to: "owner@tanpa-email.test", message: "Dear client,\n\nYour invoice again." });
  assert.match(smtp.messages.at(-1)!.data, /Your invoice again\./);
});

test("a payment receipt is found and sent the same way", async () => {
  const [inv] = await A.botListInvoices({ search: "Pelanggan Contoh" });
  const { payment } = await B.recordReceipt(ENTITY, { invoiceId: inv.id, bankAccountId: bank.id, date: "2026-11-12", amount: 2_000_000 });
  const list = await A.botListReceipts({ invoice: inv.number });
  assert.deepEqual(list.map((r) => [r.number, r.invoice, r.amount, r.balanceAfter, r.customer, r.sentAt]), [[payment.receiptNumber, inv.number, 2_000_000, 3_000_000, "PT Pelanggan Contoh", undefined]]);
  assert.deepEqual((await A.botListReceipts({ search: "RCP-2026" })).length, 1);
  assert.deepEqual(await A.botListReceipts({ invoice: "INV-1999-0001" }), []);
  const sent = await A.botSendReceipt(bot, { receipt: payment.receiptNumber! });
  assert.deepEqual([sent.document, sent.to, sent.attachment], [payment.receiptNumber, "finance@pelanggan.test", `${payment.receiptNumber}.pdf`]);
  const m = smtp.messages.at(-1)!;
  assert.match(m.data, new RegExp(`Subject: Payment receipt ${payment.receiptNumber}`));
  assert.match(m.data.replace(/=\r\n/g, ""), /The balance due on invoice .* is IDR 3,000,000/, "long lines are folded in transit: unfolded, the sentence is there");
  const stored = (await db.get("payments", payment.id))!;
  assert.deepEqual([Boolean(stored.receiptSentAt), stored.receiptSentTo], [true, "finance@pelanggan.test"]);
  assert.equal((await A.botListReceipts({ invoice: inv.id }))[0].sentAt, stored.receiptSentAt);
  await assert.rejects(A.botSendReceipt(bot, { receipt: "RCP-1999-0001" }), refusal(404, /No payment receipt/));
  await assert.rejects(A.botSendReceipt(bot, { receipt: payment.id, to: "x@elsewhere.test" }), refusal(403, /address on record only/));
});

test("the door: no key, a bad body, the hourly limit, no mailbox", async () => {
  const noKey = await H.withBot(new Request("http://localhost/api/bot/invoices"), async () => ({ invoices: [] }));
  assert.deepEqual([noKey.status, /API key is required/.test((await noKey.json() as { error: string }).error)], [401, true]);
  const req = () => new Request("http://localhost/api/bot/invoices/send", { method: "POST", headers: { authorization: `Bearer ${botKey}` } });
  const bad = await H.withBot(req(), async () => H.sendBody.parse({ cc: "not-a-list" }));
  assert.deepEqual([bad.status, /expected form/.test((await bad.json() as { error: string }).error)], [400, true]);
  const crash = await H.withBot(req(), async () => { throw new Error("internal detail"); });
  assert.deepEqual([crash.status, await crash.json()], [500, { error: "The request could not be completed." }], "nothing internal is told to the caller");
  await assert.rejects(H.bodyOf(new Request("http://localhost/x", { method: "POST", body: "not json" })), refusal(400, /must be JSON/));
  const api = H.botOpenApi("https://office.example.test");
  assert.deepEqual(Object.keys(api.paths), ["/api/bot/invoices", "/api/bot/invoices/send", "/api/bot/receipts", "/api/bot/receipts/send", "/api/bot/tools", "/api/bot/tools/{name}", "/api/bot/guide", "/api/bot/mcp"]);
  assert.equal(api.servers[0].url, "https://office.example.test");

  // The hourly limit.
  const [inv] = await A.botListInvoices({ search: "Pelanggan Contoh" });
  const full = (await K.listApiKeys()).find((k) => k.id === bot.id)!;
  await db.upsert("settings", { id: `api-key:${bot.id}`, value: { ...full, sends: Array.from({ length: K.SEND_LIMIT_PER_HOUR }, () => new Date().toISOString()) }, updatedAt: new Date().toISOString() });
  const before = smtp.messages.length;
  await assert.rejects(A.botSendInvoice(bot, { invoice: inv.number }), refusal(429, /limit/));
  assert.equal(smtp.messages.length, before);
  // Sends older than an hour no longer count.
  await db.upsert("settings", { id: `api-key:${bot.id}`, value: { ...full, sends: Array.from({ length: K.SEND_LIMIT_PER_HOUR }, () => new Date(Date.now() - 3_700_000).toISOString()) }, updatedAt: new Date().toISOString() });
  assert.equal((await A.botSendInvoice(bot, { invoice: inv.number })).sent, true);

  // The mail server refuses, then no mailbox at all.
  await S.storeMailSettings(S.draftMailSettings({ provider: "smtp", host: "127.0.0.1", port: smtp.port, user: "accounting@contoh.test", password: "wrong-password" }, null).settings);
  await assert.rejects(A.botSendInvoice(bot, { invoice: inv.number }), refusal(503, /refused the user name or the password/));
  await S.removeMailSettings();
  await assert.rejects(A.botSendInvoice(bot, { invoice: inv.number }), refusal(503, /no mailbox connected/));
  await connect();
});
