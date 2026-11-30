"use server";
import { z } from "zod";
import { requirePermission } from "@/lib/auth";
import { createInvoice, updateInvoice, postInvoice, recordReceipt, voidInvoice, voidPayment, type InvoiceInput } from "@/lib/books";
import { num, str, rateOf } from "@/lib/util";
import { db } from "@/lib/db";
import { emailConfigured, defaultBcc, sendEmail } from "@/lib/email";
import { invoicePdf } from "@/lib/invoice-settings-services";
import { loadReceipt, receiptPdf } from "@/lib/receipt-services";
import { act, base } from "../shared";

const lineSchema = z.object({
  description: z.string().min(1, "Line description is required").max(300), qty: z.number().positive(), unitPrice: z.number().min(0), accountId: z.string().min(1, "Revenue account is required"),
  taxCode: z.enum(["none", "ppn", "out_of_scope"]), serviceId: z.string().optional(),
});
const customerSchema = z.object({ type: z.enum(["company", "contact", "other"]), id: z.string().optional(), name: z.string().min(1, "Customer name is required").max(200), email: z.string().max(200).optional(), npwp: z.string().max(40).optional(), address: z.string().max(400).optional() });
const schema = z.object({
  customer: customerSchema,
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date is required"),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  currency: z.string().length(3),
  fxRate: z.number().min(0),
  lines: z.array(lineSchema).min(1, "Add at least one line"),
  discount: z.number().min(0).optional(),
  notes: z.string().max(2000).optional(),
  paymentInstructions: z.string().max(2000).optional(),
  fakturNumber: z.string().max(40).optional(),
  pricesIncludeTax: z.boolean().optional(),
});

function readInvoice(fd: FormData): InvoiceInput {
  let customer: unknown, lines: unknown;
  try { customer = JSON.parse(String(fd.get("customer") ?? "{}")); lines = JSON.parse(String(fd.get("lines") ?? "[]")); } catch { throw new Error("Form data could not be read."); }
  const currency = (str(fd, "currency") ?? "IDR").toUpperCase();
  const v = schema.parse({
    customer, date: str(fd, "date"), dueDate: str(fd, "dueDate"), currency, fxRate: currency === "IDR" ? 1 : rateOf(fd, "fxRate"), lines, discount: num(fd, "discount", 0),
    notes: str(fd, "notes"), paymentInstructions: str(fd, "paymentInstructions"), fakturNumber: str(fd, "fakturNumber"),
    pricesIncludeTax: str(fd, "pricesIncludeTax") === "1",
  });
  if (v.currency !== "IDR" && v.fxRate <= 0) throw new Error("An FX rate (IDR per 1 unit) is required for foreign-currency invoices.");
  return v;
}

export async function createInvoiceAction(entityId: string, fd: FormData) {
  await act(entityId, async () => {
    await requirePermission("books:write");
    const inv = await createInvoice(entityId, readInvoice(fd));
    return `${base(entityId)}/sales/${inv.id}?ok=${encodeURIComponent(`${inv.number} saved as draft`)}`;
  }, `${base(entityId)}/sales/new`);
}

export async function updateInvoiceAction(entityId: string, invoiceId: string, fd: FormData) {
  await act(entityId, async () => {
    await requirePermission("books:write");
    await updateInvoice(entityId, invoiceId, readInvoice(fd));
    return `${base(entityId)}/sales/${invoiceId}?ok=${encodeURIComponent("Invoice updated")}`;
  }, `${base(entityId)}/sales/${invoiceId}/edit`);
}

export async function postInvoiceAction(entityId: string, invoiceId: string) {
  const to = `${base(entityId)}/sales/${invoiceId}`;
  await act(entityId, async () => {
    const user = await requirePermission("books:write");
    const inv = await postInvoice(entityId, invoiceId, user.id);
    return `${to}?ok=${encodeURIComponent(`${inv.number} posted (Dr AR / Cr revenue)`)}`;
  }, to);
}

const receiptSchema = z.object({ bankAccountId: z.string().min(1, "Choose a bank account"), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), amount: z.number().positive("Amount must be positive"), fxRate: z.number().min(0).optional(), reference: z.string().max(120).optional(), notes: z.string().max(500).optional() });

export async function receiptAction(entityId: string, invoiceId: string, fd: FormData) {
  const to = `${base(entityId)}/sales/${invoiceId}`;
  await act(entityId, async () => {
    const user = await requirePermission("books:write");
    const v = receiptSchema.parse({ bankAccountId: str(fd, "bankAccountId"), date: str(fd, "date"), amount: num(fd, "amount", 0), fxRate: rateOf(fd, "fxRate") || undefined, reference: str(fd, "reference"), notes: str(fd, "notes") });
    const r = await recordReceipt(entityId, { invoiceId, ...v }, user.id);
    // Straight to the payment receipt: it can be printed, downloaded or emailed to the client from there.
    return `${to}/receipts/${r.payment.id}?ok=${encodeURIComponent(`Payment recorded (${r.journal.number}); invoice ${r.invoice.number} is ${r.invoice.status === "paid" ? "paid in full" : "partly paid"}. This is its receipt ${r.payment.receiptNumber}.`)}`;
  }, to);
}

export async function voidInvoiceAction(entityId: string, invoiceId: string) {
  const to = `${base(entityId)}/sales/${invoiceId}`;
  await act(entityId, async () => {
    await requirePermission("books:write");
    await voidInvoice(entityId, invoiceId);
    return `${to}?ok=${encodeURIComponent("Invoice voided")}`;
  }, to);
}

export async function voidPaymentAction(entityId: string, paymentId: string, backTo: string) {
  await act(entityId, async () => {
    await requirePermission("books:write");
    await voidPayment(entityId, paymentId);
    return `${backTo}?ok=${encodeURIComponent("Payment reversed")}`;
  }, backTo);
}

const sendSchema = z.object({ to: z.string().email("Enter the client's email address"), cc: z.string().max(400).optional(), subject: z.string().min(1).max(200), message: z.string().min(1).max(5000) });

/**
 * Send to client: posts the invoice if it is still a draft, renders the PDF, emails it (Resend) with the message the
 * user reviewed, stamps sentAt and logs an email activity on the CRM record. Without an email service the invoice is
 * only marked as sent (the panel offers a mailto: link and the PDF instead).
 */
export async function sendInvoiceAction(entityId: string, invoiceId: string, fd: FormData) {
  const to = `${base(entityId)}/sales/${invoiceId}`;
  await act(entityId, async () => {
    const user = await requirePermission("books:write");
    const v = sendSchema.parse({ to: str(fd, "to"), cc: str(fd, "cc"), subject: str(fd, "subject"), message: str(fd, "message") });
    const entity = await db.get("entities", entityId);
    let invoice = await db.get("invoices", invoiceId);
    if (!entity || !invoice || invoice.entityId !== entityId) throw new Error("Invoice not found");
    if (invoice.status === "void") throw new Error("A void invoice cannot be sent.");
    if (invoice.status === "draft") invoice = await postInvoice(entityId, invoiceId, user.id);
    const now = new Date().toISOString();
    let note: string;
    if (emailConfigured()) {
      const pdf = await invoicePdf(entity, invoice);
      const cc = (v.cc ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      await sendEmail({ to: [v.to], cc, bcc: defaultBcc(), subject: v.subject, text: v.message, attachments: [{ filename: `${invoice.number}.pdf`, content: pdf, contentType: "application/pdf" }] });
      note = `${invoice.number} emailed to ${v.to}${cc.length ? ` (cc ${cc.join(", ")})` : ""} with the PDF attached`;
    } else {
      note = `${invoice.number} marked as sent to ${v.to} (no email service configured; send the PDF manually)`;
    }
    await db.update("invoices", invoiceId, { sentAt: now, updatedAt: now });
    await db.insert("activities", {
      id: db.newId(), kind: "email", subject: note, body: `${v.subject}\n\n${v.message}`, at: now, byUserId: user.id, byName: user.name, entityId,
      companyId: invoice.customer.type === "company" ? invoice.customer.id : undefined, contactId: invoice.customer.type === "contact" ? invoice.customer.id : undefined,
    });
    return `${to}?ok=${encodeURIComponent(note)}`;
  }, to);
}

/**
 * "Send receipt to client": renders the payment receipt as a PDF and emails it (Resend) with the message the user
 * confirmed, notes when and to whom on the payment, and logs it on the customer's timeline. Without an email service
 * the receipt is only marked as sent, as for invoices.
 */
export async function sendReceiptAction(entityId: string, invoiceId: string, paymentId: string, fd: FormData) {
  const to = `${base(entityId)}/sales/${invoiceId}/receipts/${paymentId}`;
  await act(entityId, async () => {
    const user = await requirePermission("books:write");
    const v = sendSchema.parse({ to: str(fd, "to"), cc: str(fd, "cc"), subject: str(fd, "subject"), message: str(fd, "message") });
    const receipt = await loadReceipt(entityId, paymentId);
    if (receipt.invoice.id !== invoiceId) throw new Error("Receipt not found.");
    const number = receipt.payment.receiptNumber!;
    const now = new Date().toISOString();
    let note: string;
    if (emailConfigured()) {
      const pdf = await receiptPdf(receipt);
      const cc = (v.cc ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      await sendEmail({ to: [v.to], cc, bcc: defaultBcc(), subject: v.subject, text: v.message, attachments: [{ filename: `${number}.pdf`, content: pdf, contentType: "application/pdf" }] });
      note = `Receipt ${number} emailed to ${v.to}${cc.length ? ` (cc ${cc.join(", ")})` : ""} with the PDF attached`;
    } else {
      note = `Receipt ${number} marked as sent to ${v.to} (no email service configured; send the PDF manually)`;
    }
    await db.update("payments", paymentId, { receiptSentAt: now, receiptSentTo: v.to });
    const customer = receipt.invoice.customer;
    await db.insert("activities", {
      id: db.newId(), kind: "email", subject: note, body: `${v.subject}\n\n${v.message}`, at: now, byUserId: user.id, byName: user.name, entityId,
      companyId: customer.type === "company" ? customer.id : undefined, contactId: customer.type === "contact" ? customer.id : undefined,
    });
    return `${to}?ok=${encodeURIComponent(note)}`;
  }, to);
}
