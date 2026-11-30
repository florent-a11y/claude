/**
 * Store side of the payment receipts (layout and wording in lib/receipt.ts): finding the payment with everything
 * its receipt states, giving it its number, and rendering the PDF that "Download PDF" serves and "Send to client"
 * attaches.
 */
import { db } from "./db";
import { BooksError } from "./books";
import { invoiceLogo } from "./invoice-settings-services";
import { renderInvoiceDocPdf } from "./invoice-pdf";
import { RECEIPT_PREFIX, paidBeforePayment, receiptDocument, type ReceiptInput } from "./receipt";
import type { BankAccount, Entity, Invoice, Payment } from "./types";

export interface LoadedReceipt { entity: Entity; invoice: Invoice; payment: Payment; bank?: BankAccount; paidBefore: number }

/** The next receipt number of an entity for the year of a payment: RCP-2026-0001. */
export function nextReceiptNumber(entityId: string, date: string): Promise<string> {
  return db.nextNumber(entityId, RECEIPT_PREFIX, new Date(date));
}

/**
 * A payment received on an invoice, with what its receipt needs. A receipt recorded before receipts had numbers gets
 * its number here, the first time the receipt is opened, downloaded or sent. Throws when the payment is not a
 * receipt of that entity (a bill payment, an expense, another entity's).
 */
export async function loadReceipt(entityId: string, paymentId: string): Promise<LoadedReceipt> {
  let payment = await db.get("payments", paymentId);
  if (!payment || payment.entityId !== entityId || payment.kind !== "receipt" || !payment.invoiceId) throw new BooksError("Receipt not found.");
  const [entity, invoice, bank, siblings] = await Promise.all([
    db.get("entities", entityId), db.get("invoices", payment.invoiceId), db.get("bank_accounts", payment.bankAccountId),
    db.list("payments", { where: { entityId, invoiceId: payment.invoiceId } }),
  ]);
  if (!entity || !invoice || invoice.entityId !== entityId) throw new BooksError("Receipt not found.");
  if (!payment.receiptNumber) payment = (await db.update("payments", payment.id, { receiptNumber: await nextReceiptNumber(entityId, payment.date) }))!;
  return { entity, invoice, payment, bank: bank ?? undefined, paidBefore: paidBeforePayment(siblings, payment.id, invoice.currency) };
}

export const receiptInput = (r: LoadedReceipt): ReceiptInput & { entity: Entity } => ({ payment: r.payment, invoice: r.invoice, entity: r.entity, bank: r.bank, paidBefore: r.paidBefore });

/** The receipt as a PDF, in the entity's invoice layout. */
export async function receiptPdf(r: LoadedReceipt): Promise<Buffer> {
  return renderInvoiceDocPdf(receiptDocument(receiptInput(r)), { logo: await invoiceLogo(r.entity), author: r.entity.legalName || r.entity.name });
}
