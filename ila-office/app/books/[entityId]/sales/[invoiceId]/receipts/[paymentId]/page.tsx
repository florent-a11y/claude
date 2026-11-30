import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser, can } from "@/lib/auth";
import { BooksError } from "@/lib/books";
import { fmtDateTime } from "@/lib/dates";
import { emailConfigured, mailtoLink } from "@/lib/email";
import { invoiceLogoUrl } from "@/lib/invoice-settings-services";
import { receiptDocument, receiptEmailDraft } from "@/lib/receipt";
import { loadReceipt, receiptInput, type LoadedReceipt } from "@/lib/receipt-services";
import { Card, Field, Notice } from "@/components/ui";
import { PrintButton, SubmitButton } from "@/components/client";
import { InvoiceDocument } from "@/components/InvoiceDocument";
import { ErrorNotice, base, first, requireEntity, type Search } from "../../../../shared";
import { invoiceRecipient } from "../../../_data";
import { sendReceiptAction } from "../../../actions";

export const dynamic = "force-dynamic";

/**
 * The payment receipt of one payment received on an invoice: the document as the client gets it (the entity's
 * invoice layout), with Print, Download PDF and "Send receipt to client". The PDF of the API route prints the same
 * description (lib/receipt.ts).
 */
export default async function ReceiptPage({ params, searchParams }: { params: Promise<{ entityId: string; invoiceId: string; paymentId: string }>; searchParams: Search }) {
  const user = await requireUser();
  const { entityId, invoiceId, paymentId } = await params;
  const sp = await searchParams;
  await requireEntity(entityId);
  let receipt: LoadedReceipt;
  try { receipt = await loadReceipt(entityId, paymentId); } catch (e) { if (e instanceof BooksError) notFound(); throw e; }
  if (receipt.invoice.id !== invoiceId) notFound();
  const { entity, invoice, payment } = receipt;
  const input = receiptInput(receipt);
  const doc = receiptDocument(input);
  const draft = receiptEmailDraft(input, await invoiceRecipient(invoice));
  const writable = can(user, "books:write");
  const configured = emailConfigured();
  const b = base(entityId);
  const pdfHref = `/api/books/${entityId}/invoices/${invoice.id}/receipts/${payment.id}/pdf`;
  return (
    <div className="mx-auto max-w-3xl space-y-4 pb-10">
      <div className="no-print"><ErrorNotice error={first(sp.error)} ok={first(sp.ok)} /></div>
      <div className="no-print flex flex-wrap items-center justify-between gap-3">
        <Link href={`${b}/sales/${invoice.id}`} className="text-xs text-brand-600 underline">← Back to invoice {invoice.number}</Link>
        <div className="flex items-center gap-3">
          {writable && <Link href={`${b}/sales/settings`} className="text-xs text-brand-600 underline" title="Receipts use the colours, logo, language and signature of the invoices">Invoice settings</Link>}
          <a href={pdfHref} target="_blank" rel="noopener" className="btn-secondary">Download PDF</a>
          <PrintButton />
        </div>
      </div>
      <div className="card !p-10 print:!p-0" data-testid="receipt-document"><InvoiceDocument doc={doc} logoSrc={invoiceLogoUrl(entity)} /></div>
      <div className="no-print">
        <Card title={payment.receiptSentAt ? "Send the receipt again" : "Send receipt to client"} actions={<a href={pdfHref} className="text-xs text-brand-600 underline" target="_blank" rel="noopener">Download PDF</a>}>
          {payment.receiptSentAt && <p className="mb-2 text-xs text-ink-500">Last sent {fmtDateTime(payment.receiptSentAt)}{payment.receiptSentTo ? ` to ${payment.receiptSentTo}` : ""}.</p>}
          {!configured && (
            <div className="mb-3">
              <Notice tone="amber">
                Email sending is not configured on this installation (set <code>RESEND_API_KEY</code> and <code>EMAIL_FROM</code>).
                Use <a className="underline" href={mailtoLink(draft.to, draft.subject, draft.text)}>Open in Mail</a> to get the message prefilled, and attach the <a className="underline" href={pdfHref} target="_blank" rel="noopener">PDF</a>.
              </Notice>
            </div>
          )}
          {writable ? (
            <form action={sendReceiptAction.bind(null, entityId, invoice.id, payment.id)} className="space-y-3">
              <Field label="To"><input name="to" type="email" defaultValue={draft.to} required className="input" placeholder="client@example.com" /></Field>
              <Field label="CC (optional, comma-separated)"><input name="cc" defaultValue="" className="input" /></Field>
              <Field label="Subject"><input name="subject" defaultValue={draft.subject} required className="input" /></Field>
              <Field label="Message"><textarea name="message" defaultValue={draft.text} rows={8} className="input font-mono text-xs" /></Field>
              <SubmitButton pendingText="Sending…" className={configured ? "btn-primary" : "btn-secondary"}>{configured ? `Send email with ${draft.filename}` : "Mark as sent (no email service)"}</SubmitButton>
            </form>
          ) : <p className="text-xs text-ink-500">Sending needs the accountant or admin role. <a href={pdfHref} className="text-brand-600 underline" target="_blank" rel="noopener">Download the PDF</a> instead.</p>}
        </Card>
      </div>
    </div>
  );
}
