/**
 * What a program holding an API key (lib/api-keys.ts) may do, today: find invoices and payment receipts, and send
 * them to the client by email with the PDF attached, exactly as "Send to client" does for a person. The HTTP routes
 * under /api/bot/ only translate requests into these calls.
 *
 * Rules, all enforced here:
 * - A document goes to the customer's address on record (the invoice's email, else the directory contact). Another
 *   address, or CC recipients, need a key created with "may send to any address".
 * - A draft or void invoice is not sent: a bot never posts an invoice by sending it.
 * - The message is ILA's standard wording; a key that may send to any address may also write its own.
 * - Every send is counted against the key's hourly limit, noted on the document, and logged on the customer's
 *   timeline under the key's label.
 */
import { db } from "./db";
import { ApiLimitError, countSend, type ApiKey } from "./api-keys";
import { cleanAddresses, emailStatus, isEmailAddress, sendEmail } from "./email";
import { invoiceEmailDraft } from "./invoice-email";
import { invoiceRecipient } from "./invoice-recipient";
import { invoicePdf } from "./invoice-settings-services";
import { invoiceOutstanding } from "./ledger";
import { receiptEmailDraft, receiptPosition } from "./receipt";
import { loadReceipt, receiptInput, receiptPdf } from "./receipt-services";
import type { Entity, Invoice, Payment } from "./types";

/** A refusal the caller can act on, with the HTTP status that says what kind. */
export class BotError extends Error {
  constructor(message: string, public status: 400 | 403 | 404 | 409 | 422 | 429 | 503 = 400) { super(message); }
}

type Key = Pick<ApiKey, "id" | "label" | "anyRecipient">;
const MAX_LIST = 100;

async function entitiesFor(ref?: string): Promise<Entity[]> {
  const all = await db.list("entities");
  const wanted = ref?.trim().toLowerCase();
  if (!wanted) return all;
  const exact = all.filter((e) => e.id === ref || e.name.toLowerCase() === wanted || (e.legalName ?? "").toLowerCase() === wanted);
  const found = exact.length ? exact : all.filter((e) => e.name.toLowerCase().includes(wanted) || (e.legalName ?? "").toLowerCase().includes(wanted));
  if (found.length === 0) throw new BotError(`No company "${ref}" in ILA Office.`, 404);
  return found;
}

export interface BotInvoice {
  id: string; number: string; company: string; companyId: string; customer: string; date: string; dueDate: string;
  currency: string; total: number; outstanding: number; status: Invoice["status"]; sentAt?: string;
  /** Whether an email address is on record for the customer (the address itself is not given out). */ hasEmailOnRecord: boolean;
}

function describeInvoice(i: Invoice, e: Entity, hasEmail: boolean): BotInvoice {
  return { id: i.id, number: i.number, company: e.name, companyId: e.id, customer: i.customer.name, date: i.date, dueDate: i.dueDate, currency: i.currency, total: i.total, outstanding: invoiceOutstanding(i), status: i.status, sentAt: i.sentAt, hasEmailOnRecord: hasEmail };
}

/** Invoices, newest first: by number or customer name (`search`), status and company. */
export async function botListInvoices(q: { search?: string; status?: string; company?: string; limit?: number } = {}): Promise<BotInvoice[]> {
  const entities = new Map((await entitiesFor(q.company)).map((e) => [e.id, e]));
  const search = q.search?.trim().toLowerCase();
  const rows = (await db.list("invoices", { where: (i) => entities.has(i.entityId) && (!q.status || i.status === q.status) && (!search || i.number.toLowerCase().includes(search) || i.customer.name.toLowerCase().includes(search)) }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.number.localeCompare(a.number)).slice(0, Math.min(Math.max(q.limit ?? 20, 1), MAX_LIST));
  return Promise.all(rows.map(async (i) => describeInvoice(i, entities.get(i.entityId)!, Boolean((await invoiceRecipient(i)).to))));
}

async function findInvoice(ref: string, company?: string): Promise<{ invoice: Invoice; entity: Entity }> {
  const wanted = ref?.trim();
  if (!wanted) throw new BotError("Say which invoice: its number (INV-2026-0007) or its id.");
  const entities = new Map((await entitiesFor(company)).map((e) => [e.id, e]));
  const hits = await db.list("invoices", { where: (i) => entities.has(i.entityId) && (i.id === wanted || i.number.toLowerCase() === wanted.toLowerCase()) });
  if (hits.length === 0) throw new BotError(`No invoice ${wanted}${company ? ` in ${company}` : ""}.`, 404);
  if (hits.length > 1) throw new BotError(`Several companies have an invoice ${wanted}: ${hits.map((i) => entities.get(i.entityId)!.name).join(", ")}. Say which one with "company".`, 409);
  return { invoice: hits[0], entity: entities.get(hits[0].entityId)! };
}

/** "f•••@pelanggan.test": enough to recognise the address on record without handing it out. */
function mask(address: string): string {
  const [local, domain] = address.split("@");
  return `${local.slice(0, 1)}•••@${domain ?? ""}`;
}

/** Who the document goes to, under the key's rule. */
export function botRecipients(key: Key, onRecord: string, asked: { to?: string; cc?: string[] }): { to: string; cc: string[] } {
  const wanted = asked.to?.trim();
  const cc = cleanAddresses(asked.cc, "cc");
  if (wanted && !isEmailAddress(wanted)) throw new BotError(`"to" is not an email address.`);
  if (!key.anyRecipient) {
    if (cc.length > 0) throw new BotError("This key may send to the customer's address on record only: it cannot add CC recipients. An administrator can create a key that may send to any address.", 403);
    if (wanted && wanted.toLowerCase() !== onRecord.toLowerCase()) throw new BotError(`This key may send to the customer's address on record only${onRecord ? ` (${mask(onRecord)})` : ""}. Leave "to" out, or have an administrator create a key that may send to any address.`, 403);
  }
  const to = wanted || onRecord;
  if (!to) throw new BotError("No email address is on record for this customer. Add it on the invoice or on the client in ILA Office first.", 422);
  return { to, cc };
}

/**
 * A key held to the address on record sends only to an address a person put there. One that a key entered itself
 * (a client it created, lib/clients.ts) would be a recipient of its own choosing, and with it a way for what it has
 * read to leave by email. A person confirms the address by saving the contact in ILA Office.
 */
function personEntered(key: Key, who: { enteredByApiKey?: string }): void {
  if (!key.anyRecipient && who.enteredByApiKey) throw new BotError(`The address on record for this customer was entered by ${who.enteredByApiKey}, not by a person, so this key does not send to it yet. Someone opens the contact in ILA Office and saves it to confirm the address; or an administrator creates a key that may choose recipients.`, 403);
}

async function ready(key: Key): Promise<void> {
  if (!(await emailStatus()).configured) throw new BotError("ILA Office has no mailbox connected, so nothing can be sent. An administrator connects one under Settings, Email.", 503);
  try { await countSend(key.id); } catch (e) { if (e instanceof ApiLimitError) throw new BotError(e.message, 429); throw e; }
}

/** Sends, turning a refusal of the mail server into an answer the caller can read. */
async function deliver(input: Parameters<typeof sendEmail>[0]) {
  try { return await sendEmail(input); } catch (e) { throw new BotError(e instanceof Error ? e.message : "The message could not be sent.", 503); }
}

const messageOf = (key: Key, given: string | undefined, standard: string) => {
  const text = given?.replace(/\r\n?/g, "\n").trim();
  // A key held to the address on record sends ILA's standard wording only: whatever it has read cannot leave in a message it wrote.
  if (text && !key.anyRecipient) throw new BotError(`This key sends the standard message only: leave "message" out. An administrator can create a key that may choose recipients and write its own message.`, 403);
  if (text && text.length > 5000) throw new BotError("The message is too long (5,000 characters at most).");
  return text || standard;
};

async function logSend(key: Key, entityId: string, customer: Invoice["customer"], note: string, body: string): Promise<void> {
  await db.insert("activities", {
    id: db.newId(), kind: "email", subject: note, body, at: new Date().toISOString(), byName: `${key.label} (API key)`, entityId,
    companyId: customer.type === "company" ? customer.id : undefined, contactId: customer.type === "contact" ? customer.id : undefined,
  });
}

export interface BotSendInput { company?: string; to?: string; cc?: string[]; message?: string }
export interface BotSent { sent: true; document: string; company: string; customer: string; to: string; cc: string[]; from: string; subject: string; attachment: string }

/** Emails an invoice to the client with its PDF. */
export async function botSendInvoice(key: Key, input: BotSendInput & { invoice: string }): Promise<BotSent> {
  const { invoice, entity } = await findInvoice(input.invoice, input.company);
  if (invoice.status === "draft") throw new BotError(`Invoice ${invoice.number} is still a draft. It has to be posted in ILA Office before it can be sent.`, 409);
  if (invoice.status === "void") throw new BotError(`Invoice ${invoice.number} is void and cannot be sent.`, 409);
  const who = await invoiceRecipient(invoice);
  const { to, cc } = botRecipients(key, who.to, input);
  personEntered(key, who);
  const draft = invoiceEmailDraft(invoice, entity, { to, greetingName: who.greetingName });
  const text = messageOf(key, input.message, draft.text);
  await ready(key);
  const pdf = await invoicePdf(entity, invoice);
  const sent = await deliver({ to: [to], cc, subject: draft.subject, text, attachments: [{ filename: draft.filename, content: pdf, contentType: "application/pdf" }] });
  const now = new Date().toISOString();
  await db.update("invoices", invoice.id, { sentAt: now, updatedAt: now });
  await logSend(key, entity.id, invoice.customer, `${invoice.number} emailed to ${to}${cc.length ? ` (cc ${cc.join(", ")})` : ""} with the PDF attached`, `${draft.subject}\n\n${text}`);
  return { sent: true, document: invoice.number, company: entity.name, customer: invoice.customer.name, to, cc, from: sent.from, subject: draft.subject, attachment: draft.filename };
}

export interface BotReceipt { id: string; number?: string; invoice: string; company: string; companyId: string; customer: string; date: string; currency: string; amount: number; balanceAfter: number; sentAt?: string }

/** Payments received on invoices, newest first, with the number of the receipt each one has. */
export async function botListReceipts(q: { invoice?: string; search?: string; company?: string; limit?: number } = {}): Promise<BotReceipt[]> {
  const entities = new Map((await entitiesFor(q.company)).map((e) => [e.id, e]));
  const payments = await db.list("payments", { where: (p) => entities.has(p.entityId) && p.kind === "receipt" && Boolean(p.invoiceId) });
  const invoices = await db.getMany("invoices", [...new Set(payments.map((p) => p.invoiceId!))]);
  const search = q.search?.trim().toLowerCase(), inv = q.invoice?.trim().toLowerCase();
  const rows: Array<{ p: Payment; i: Invoice }> = [];
  for (const p of payments) {
    const i = invoices.get(p.invoiceId!);
    if (!i) continue;
    if (inv && i.number.toLowerCase() !== inv && i.id !== q.invoice) continue;
    if (search && !(p.receiptNumber ?? "").toLowerCase().includes(search) && !i.number.toLowerCase().includes(search) && !i.customer.name.toLowerCase().includes(search)) continue;
    rows.push({ p, i });
  }
  rows.sort((a, b) => b.p.date.localeCompare(a.p.date) || b.p.createdAt.localeCompare(a.p.createdAt));
  return rows.slice(0, Math.min(Math.max(q.limit ?? 20, 1), MAX_LIST)).map(({ p, i }) => {
    const before = payments.filter((x) => x.invoiceId === i.id && (x.date < p.date || (x.date === p.date && x.createdAt < p.createdAt))).reduce((s, x) => s + x.amount, 0);
    return { id: p.id, number: p.receiptNumber, invoice: i.number, company: entities.get(p.entityId)!.name, companyId: p.entityId, customer: i.customer.name, date: p.date, currency: p.currency, amount: p.amount, balanceAfter: receiptPosition({ payment: p, invoice: i, paidBefore: before }).balance, sentAt: p.receiptSentAt };
  });
}

/** Emails a payment receipt to the client with its PDF. `receipt` is its number (RCP-2026-0003) or the payment's id. */
export async function botSendReceipt(key: Key, input: BotSendInput & { receipt: string }): Promise<BotSent> {
  const wanted = input.receipt?.trim();
  if (!wanted) throw new BotError("Say which receipt: its number (RCP-2026-0003) or the id of the payment.");
  const entities = new Map((await entitiesFor(input.company)).map((e) => [e.id, e]));
  const hits = await db.list("payments", { where: (p) => entities.has(p.entityId) && p.kind === "receipt" && Boolean(p.invoiceId) && (p.id === wanted || (p.receiptNumber ?? "").toLowerCase() === wanted.toLowerCase()) });
  if (hits.length === 0) throw new BotError(`No payment receipt ${wanted}${input.company ? ` in ${input.company}` : ""}. A receipt exists once a payment is recorded on the invoice in ILA Office.`, 404);
  if (hits.length > 1) throw new BotError(`Several companies have a receipt ${wanted}: ${hits.map((p) => entities.get(p.entityId)!.name).join(", ")}. Say which one with "company".`, 409);
  const receipt = await loadReceipt(hits[0].entityId, hits[0].id);
  const who = await invoiceRecipient(receipt.invoice);
  const { to, cc } = botRecipients(key, who.to, input);
  personEntered(key, who);
  const draft = receiptEmailDraft(receiptInput(receipt), { to, greetingName: who.greetingName });
  const text = messageOf(key, input.message, draft.text);
  await ready(key);
  const pdf = await receiptPdf(receipt);
  const number = receipt.payment.receiptNumber!;
  const sent = await deliver({ to: [to], cc, subject: draft.subject, text, attachments: [{ filename: draft.filename, content: pdf, contentType: "application/pdf" }] });
  await db.update("payments", receipt.payment.id, { receiptSentAt: new Date().toISOString(), receiptSentTo: to });
  await logSend(key, receipt.entity.id, receipt.invoice.customer, `Receipt ${number} emailed to ${to}${cc.length ? ` (cc ${cc.join(", ")})` : ""} with the PDF attached`, `${draft.subject}\n\n${text}`);
  return { sent: true, document: number, company: receipt.entity.name, customer: receipt.invoice.customer.name, to, cc, from: sent.from, subject: draft.subject, attachment: draft.filename };
}
