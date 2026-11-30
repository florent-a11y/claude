import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { paidBeforePayment, receiptDocument, receiptEmailDraft, receiptPosition, RECEIPT_LABELS } from "../lib/receipt";
import type { Account, BankAccount, Entity, Invoice, Payment } from "../lib/types";

/**
 * Payment receipts: the document and its email (lib/receipt.ts, pure) and the store side on the file backend
 * (lib/receipt-services.ts: numbering, loading, PDF). Synthetic data only. lib/db.ts reads ILA_DATA_DIR when it is
 * first loaded, so the temp directory is set before any store module is imported (they are imported in `before`;
 * lib/receipt.ts reaches no store), and the Supabase variables are removed so a developer's environment can never be
 * written to.
 */

const DIR = mkdtempSync(path.join(os.tmpdir(), "ila-receipt-"));
process.env.ILA_DATA_DIR = DIR;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

const ENTITY = "ent-receipt";
const entity: Entity = {
  id: ENTITY, name: "PT Contoh Jasa", legalName: "PT Contoh Jasa Indonesia", type: "pt_pma", country: "ID", isOwn: false, baseCurrency: "IDR", fiscalYearStartMonth: 1,
  tax: { regime: "normal_22", pkp: false, ppnRate: 0.11, lkpm: true, payroll: false }, status: "active", createdAt: "2026-01-01T00:00:00.000Z",
};
const invoice = (over: Partial<Invoice> = {}): Invoice => ({
  id: "inv-1", entityId: ENTITY, number: "INV-2026-0007", customer: { type: "other", name: "PT Pelanggan Contoh", email: "finance@pelanggan.test", address: "Jl. Contoh 1\nDenpasar" },
  date: "2026-11-02", dueDate: "2026-11-16", currency: "IDR", fxRate: 1, lines: [{ description: "Monthly tax compliance", qty: 1, unitPrice: 10_000_000, amount: 10_000_000, accountId: "a", taxCode: "none" }],
  subtotal: 10_000_000, discount: 0, ppnAmount: 0, total: 10_000_000, amountPaid: 10_000_000, status: "paid", createdAt: "2026-11-02T00:00:00.000Z", ...over,
} as Invoice);
const payment = (over: Partial<Payment> = {}): Payment => ({
  id: "pay-1", entityId: ENTITY, kind: "receipt", date: "2026-11-12", amount: 10_000_000, currency: "IDR", fxRate: 1, bankAccountId: "bank-1", invoiceId: "inv-1",
  method: "transfer", reference: "TRF-881", receiptNumber: "RCP-2026-0003", createdAt: "2026-11-12T03:00:00.000Z", ...over,
});
const bank = { name: "Operasional IDR", bankName: "Bank Contoh", accountNumber: "1234567890", currency: "IDR" };
const row = (doc: ReturnType<typeof receiptDocument>, label: string) => doc.totals.find((t) => t.label === label)?.value;

test("a receipt for a payment in full: title, number, who paid, what for, and Paid in full", () => {
  const doc = receiptDocument({ payment: payment(), invoice: invoice(), entity, bank, paidBefore: 0 });
  assert.equal(doc.title, "PAYMENT RECEIPT");
  assert.equal(doc.number, "RCP-2026-0003");
  assert.equal(doc.stamp, undefined);
  assert.deepEqual(doc.meta.map((m) => [m.label, m.value]), [["Receipt date", "12 Nov 2026"], ["Invoice", "INV-2026-0007"], ["Invoice date", "02 Nov 2026"], ["Paid by", "Bank transfer"], ["Reference", "TRF-881"]]);
  assert.deepEqual([doc.billTo.label, doc.billTo.name], ["Received from", "PT Pelanggan Contoh"]);
  assert.ok(doc.billTo.lines.includes("Denpasar"), "the customer's address is printed as on the invoice");
  assert.equal(doc.showQty, false);
  assert.equal(doc.lines.length, 1);
  assert.equal(doc.lines[0].description, "Payment for invoice INV-2026-0007: Monthly tax compliance");
  assert.match(doc.lines[0].amount, /10[.,]000[.,]000/);
  assert.deepEqual(doc.totals.map((t) => [t.label, t.kind]), [["Invoice total", "normal"], ["Amount received", "total"], ["Balance due", "normal"]], "nothing was paid before: no such row");
  assert.equal(row(doc, "Balance due"), "Paid in full");
  assert.deepEqual(doc.blocks, [{ label: "Received into", text: "Bank Contoh · Operasional IDR · 1234567890 (IDR)" }]);
  assert.equal(doc.totalsNote, undefined);
  assert.equal(doc.company.name, "PT Contoh Jasa Indonesia", "the letterhead is the invoices' one");
});

test("a part payment states what was paid before and the balance still due", () => {
  const inv = invoice({ amountPaid: 7_000_000, status: "partial" });
  const second = payment({ id: "pay-2", amount: 3_000_000.5, date: "2026-11-20", receiptNumber: "RCP-2026-0004", notes: "Second instalment\r\nas agreed" });
  const doc = receiptDocument({ payment: second, invoice: inv, entity, bank, paidBefore: 4_000_000 });
  assert.deepEqual(doc.totals.map((t) => t.label), ["Invoice total", "Paid before this receipt", "Amount received", "Balance due"]);
  assert.match(row(doc, "Paid before this receipt")!, /4[.,]000[.,]000/);
  assert.match(row(doc, "Amount received")!, /3[.,]000[.,]000[.,]50/, "rupiah cents are printed when an amount has some");
  assert.match(row(doc, "Balance due")!, /2[.,]999[.,]999[.,]50/);
  assert.deepEqual(receiptPosition({ payment: second, invoice: inv, paidBefore: 4_000_000 }), { paidToDate: 7_000_000.5, balance: 2_999_999.5, paidInFull: false });
  assert.deepEqual(doc.blocks[1], { label: "Notes", text: "Second instalment\nas agreed" });
});

test("cash, a foreign currency, and Indonesian", () => {
  const cash = receiptDocument({ payment: payment({ method: "cash", reference: undefined }), invoice: invoice(), entity, bank, paidBefore: 0 });
  assert.deepEqual(cash.blocks, [], "cash is not received into a bank account");
  assert.equal(cash.meta.find((m) => m.label === "Paid by")?.value, "Cash");
  assert.equal(cash.meta.some((m) => m.label === "Reference"), false);

  const usd = receiptDocument({ payment: payment({ amount: 500, currency: "USD", fxRate: 16_250.5 }), invoice: invoice({ currency: "USD", fxRate: 16_000, total: 500, subtotal: 500, amountPaid: 500 }), entity, bank: { ...bank, currency: "USD" }, paidBefore: 0 });
  assert.match(usd.lines[0].amount, /500\.00/);
  assert.match(usd.totalsNote ?? "", /1 USD = .*16[.,]250/, "the rate of the payment, not of the invoice");

  const id = receiptDocument({ payment: payment(), invoice: invoice(), entity: { ...entity, invoiceSettings: { language: "id" } }, bank, paidBefore: 0 });
  assert.equal(id.title, "KWITANSI");
  assert.equal(id.billTo.label, "Diterima dari");
  assert.equal(id.lines[0].description, "Pembayaran faktur INV-2026-0007: Monthly tax compliance");
  assert.equal(row(id, RECEIPT_LABELS.id.balance), "Lunas");
  assert.equal(id.meta.find((m) => m.label === "Cara pembayaran")?.value, "Transfer bank");
});

test("what was paid before a payment follows the order the money came in", () => {
  const list = [
    { id: "c", date: "2026-11-20", amount: 3, createdAt: "2026-11-20T01:00:00Z" },
    { id: "a", date: "2026-11-05", amount: 1, createdAt: "2026-11-06T09:00:00Z" },
    { id: "b", date: "2026-11-05", amount: 2, createdAt: "2026-11-06T10:00:00Z" },
  ];
  assert.deepEqual(["a", "b", "c", "nope"].map((id) => paidBeforePayment(list, id, "IDR")), [0, 1, 3, 0]);
});

test("the email thanks for the payment and says where the invoice stands", () => {
  const full = receiptEmailDraft({ payment: payment(), invoice: invoice(), entity, bank, paidBefore: 0 }, { greetingName: "Budi" });
  assert.equal(full.to, "finance@pelanggan.test");
  assert.equal(full.subject, "Payment receipt RCP-2026-0003 from PT Contoh Jasa Indonesia");
  assert.equal(full.filename, "RCP-2026-0003.pdf");
  assert.match(full.text, /^Dear Budi,\n\nThank you for your payment\. Please find attached receipt RCP-2026-0003 for IDR 10[.,]000[.,]000 received on 12 Nov 2026 for invoice INV-2026-0007\.\n\nInvoice INV-2026-0007 is now paid in full\.\n\nKind regards,\nPT Contoh Jasa Indonesia$/);
  const part = receiptEmailDraft({ payment: payment({ amount: 4_000_000 }), invoice: invoice({ amountPaid: 4_000_000, status: "partial" }), entity, bank, paidBefore: 0 }, { to: "other@pelanggan.test" });
  assert.equal(part.to, "other@pelanggan.test");
  assert.match(part.text, /^Dear PT Pelanggan Contoh,/);
  assert.match(part.text, /The balance due on invoice INV-2026-0007 is IDR 6[.,]000[.,]000\./);
});

// ---------- Store side ----------

let db: typeof import("../lib/db").db;
let B: typeof import("../lib/books");
let R: typeof import("../lib/receipt-services");
let accounts: Account[];
let idr: BankAccount;
const code = (c: string) => accounts.find((a) => a.code === c)!;

before(async () => {
  ({ db } = await import("../lib/db"));
  B = await import("../lib/books");
  R = await import("../lib/receipt-services");
  const { buildAccounts } = await import("../lib/coa");
  await db.insert("entities", entity);
  accounts = buildAccounts(ENTITY, () => db.newId());
  await db.insertMany("accounts", accounts);
  idr = await B.createBankAccount(ENTITY, { name: "Operasional IDR", currency: "IDR", accountId: code("1-1100").id });
});
after(() => rmSync(DIR, { recursive: true, force: true }));

async function postedInvoice(total: number, date = "2026-11-02") {
  const draft = await B.createInvoice(ENTITY, { customer: { type: "other", name: "PT Pelanggan Contoh", email: "finance@pelanggan.test" }, date, dueDate: "2026-11-16", currency: "IDR", fxRate: 1, lines: [{ description: "Advisory", qty: 1, unitPrice: total, accountId: code("4-1000").id, taxCode: "none" }] } as never);
  return B.postInvoice(ENTITY, draft.id);
}

test("every payment received on an invoice gets the next receipt number of its year", async () => {
  const inv = await postedInvoice(9_000_000);
  const first = await B.recordReceipt(ENTITY, { invoiceId: inv.id, bankAccountId: idr.id, date: "2026-11-10", amount: 4_000_000 });
  const second = await B.recordReceipt(ENTITY, { invoiceId: inv.id, bankAccountId: idr.id, date: "2026-11-18", amount: 5_000_000, reference: "TRF-2" });
  assert.deepEqual([first.payment.receiptNumber, second.payment.receiptNumber], ["RCP-2026-0001", "RCP-2026-0002"]);
  const other = await postedInvoice(1_000_000, "2027-01-05");
  assert.equal((await B.recordReceipt(ENTITY, { invoiceId: other.id, bankAccountId: idr.id, date: "2027-01-06", amount: 1_000_000 })).payment.receiptNumber, "RCP-2027-0001", "a new year starts again at 1");

  const loaded = await R.loadReceipt(ENTITY, second.payment.id);
  assert.deepEqual([loaded.invoice.id, loaded.payment.receiptNumber, loaded.paidBefore, loaded.bank?.id, loaded.invoice.status], [inv.id, "RCP-2026-0002", 4_000_000, idr.id, "paid"]);
  assert.equal((await R.loadReceipt(ENTITY, first.payment.id)).paidBefore, 0);
  const doc = receiptDocument(R.receiptInput(loaded));
  assert.equal(doc.totals.find((t) => t.label === "Balance due")?.value, "Paid in full");
  assert.equal(doc.number, "RCP-2026-0002");
});

test("a payment recorded before receipts had numbers gets one when its receipt is first opened, and keeps it", async () => {
  const inv = await postedInvoice(2_000_000);
  const { payment: p } = await B.recordReceipt(ENTITY, { invoiceId: inv.id, bankAccountId: idr.id, date: "2026-11-21", amount: 2_000_000 });
  await db.update("payments", p.id, { receiptNumber: undefined });
  const opened = await R.loadReceipt(ENTITY, p.id);
  assert.match(opened.payment.receiptNumber ?? "", /^RCP-2026-\d{4}$/);
  assert.notEqual(opened.payment.receiptNumber, p.receiptNumber, "a new number: the old one is not reused");
  assert.equal((await R.loadReceipt(ENTITY, p.id)).payment.receiptNumber, opened.payment.receiptNumber, "opening it again changes nothing");
  assert.equal((await db.get("payments", p.id))!.receiptNumber, opened.payment.receiptNumber);
});

test("only a payment received on an invoice of the entity has a receipt", async () => {
  const draft = await B.createBill(ENTITY, { vendor: { type: "other", name: "Toko Contoh" }, date: "2026-11-03", currency: "IDR", fxRate: 1, lines: [{ description: "Rent", amount: 900_000, accountId: code("6-1300").id, taxCode: "none", withholding: "none" }] });
  const bill = await B.postBill(ENTITY, draft.id);
  const paid = await B.recordDisbursement(ENTITY, { billId: bill.id, date: "2026-11-04", amount: 900_000, bankAccountId: idr.id });
  await assert.rejects(R.loadReceipt(ENTITY, paid.payment.id), /receipt not found/i);
  assert.equal(paid.payment.receiptNumber, undefined, "a bill payment takes no receipt number");
  await assert.rejects(R.loadReceipt(ENTITY, "nope"), /receipt not found/i);
  const inv = await postedInvoice(500_000);
  const { payment: p } = await B.recordReceipt(ENTITY, { invoiceId: inv.id, bankAccountId: idr.id, date: "2026-11-22", amount: 500_000 });
  await assert.rejects(R.loadReceipt("ent-other", p.id), /receipt not found/i);
});

test("the receipt renders as a PDF", async () => {
  const inv = await postedInvoice(3_300_000);
  const { payment: p } = await B.recordReceipt(ENTITY, { invoiceId: inv.id, bankAccountId: idr.id, date: "2026-11-23", amount: 3_300_000, notes: "Thank you" });
  const pdf = await R.receiptPdf(await R.loadReceipt(ENTITY, p.id));
  assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.ok(pdf.length > 1500);
  assert.ok(pdf.toString("latin1").includes("/Title"));
});
