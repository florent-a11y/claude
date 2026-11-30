/**
 * Payment receipts: the document a client gets once money has been received against an invoice (accounting team
 * request: "once we receive the payment we shall be able to generate a receipt and send the PDF by email").
 *
 * A receipt is laid out like the entity's invoices (lib/invoice-settings.ts: colours, logo, company details,
 * language, signature, footer) and described with the same `InvoiceDoc`, so the printable page
 * (components/InvoiceDocument.tsx) and the PDF (lib/invoice-pdf.ts) render it without knowing what it is. Pure: no
 * database, no Next.js. The store side (number, PDF) is lib/receipt-services.ts.
 *
 * One receipt per payment recorded on the invoice, numbered RCP-<year>-<nnnn> per entity. It states the amount
 * received, how and when, and where the invoice stands after it: its total, what had been paid before, and the
 * balance still due or "Paid in full".
 */
import { fmtDate } from "./dates";
import { invoiceDescription, type InvoiceEmailDraft } from "./invoice-email";
import { INVOICE_LABELS, invoiceDocument, resolveInvoiceSettings, type InvoiceDoc, type InvoiceDocRow, type InvoiceLanguage } from "./invoice-settings";
import { columnDecimals, fmtAmount, fmtMoneyAt, roundMoney } from "./money";
import type { BankAccount, Entity, Invoice, Payment } from "./types";

/** Prefix of receipt numbers: RCP-2026-0001. */
export const RECEIPT_PREFIX = "RCP";

type Method = NonNullable<Payment["method"]>;

export interface ReceiptLabels {
  title: string; date: string; invoice: string; invoiceDate: string; method: string; reference: string; receivedFrom: string;
  description: string; amount: string; paymentFor: (invoiceNumber: string) => string;
  invoiceTotal: string; paidBefore: string; received: string; balance: string; paidInFull: string;
  receivedInto: string; notes: string; methods: Record<Method, string>;
}

export const RECEIPT_LABELS: Record<InvoiceLanguage, ReceiptLabels> = {
  en: {
    title: "PAYMENT RECEIPT", date: "Receipt date", invoice: "Invoice", invoiceDate: "Invoice date", method: "Paid by", reference: "Reference", receivedFrom: "Received from",
    description: "Description", amount: "Amount", paymentFor: (n) => `Payment for invoice ${n}`,
    invoiceTotal: "Invoice total", paidBefore: "Paid before this receipt", received: "Amount received", balance: "Balance due", paidInFull: "Paid in full",
    receivedInto: "Received into", notes: "Notes", methods: { transfer: "Bank transfer", cash: "Cash", card: "Card", other: "Other" },
  },
  id: {
    title: "KWITANSI", date: "Tanggal kwitansi", invoice: "Faktur", invoiceDate: "Tanggal faktur", method: "Cara pembayaran", reference: "Referensi", receivedFrom: "Diterima dari",
    description: "Keterangan", amount: "Jumlah", paymentFor: (n) => `Pembayaran faktur ${n}`,
    invoiceTotal: "Total faktur", paidBefore: "Dibayar sebelumnya", received: "Jumlah diterima", balance: "Sisa tagihan", paidInFull: "Lunas",
    receivedInto: "Diterima di", notes: "Catatan", methods: { transfer: "Transfer bank", cash: "Tunai", card: "Kartu", other: "Lainnya" },
  },
};

type ReceiptEntity = Parameters<typeof resolveInvoiceSettings>[0];
type ReceiptBank = Pick<BankAccount, "name" | "currency"> & Partial<Pick<BankAccount, "bankName" | "accountNumber">>;

export interface ReceiptInput {
  payment: Pick<Payment, "date" | "amount" | "currency" | "fxRate" | "method" | "reference" | "notes" | "receiptNumber">;
  invoice: Invoice;
  entity: ReceiptEntity;
  /** The account the money arrived in; left out for cash. */
  bank?: ReceiptBank;
  /** What had been received on the invoice before this payment, in the invoice's currency. */
  paidBefore: number;
}

/**
 * What a list of payments on one invoice had brought in before one of them: payments in the order they were
 * received (date, then the moment they were recorded). 0 for the first, and for a payment that is not in the list.
 */
export function paidBeforePayment(payments: ReadonlyArray<Pick<Payment, "id" | "date" | "amount" | "createdAt">>, paymentId: string, currency: string): number {
  const ordered = [...payments].sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt));
  const at = ordered.findIndex((p) => p.id === paymentId);
  return at <= 0 ? 0 : roundMoney(ordered.slice(0, at).reduce((s, p) => s + p.amount, 0), currency);
}

/** Where the invoice stands once this payment is counted. */
export function receiptPosition(input: Pick<ReceiptInput, "payment" | "invoice" | "paidBefore">): { paidToDate: number; balance: number; paidInFull: boolean } {
  const ccy = input.invoice.currency;
  const paidToDate = roundMoney(input.paidBefore + input.payment.amount, ccy);
  const balance = Math.max(0, roundMoney(input.invoice.total - paidToDate, ccy));
  return { paidToDate, balance, paidInFull: balance < 0.005 };
}

/** The receipt as a printable document, in the layout and language of the entity's invoices. */
export function receiptDocument(input: ReceiptInput): InvoiceDoc {
  const { payment, invoice, entity, bank } = input;
  const base = invoiceDocument({ invoice, entity });
  const L = RECEIPT_LABELS[base.language];
  const I = INVOICE_LABELS[base.language];
  const ccy = invoice.currency;
  const { balance, paidInFull } = receiptPosition(input);
  const dec = columnDecimals(ccy, [payment.amount, invoice.total, input.paidBefore, balance]);
  const money = (x: number) => fmtMoneyAt(x, dec, ccy);
  const day = (d: string) => fmtDate(d, I.dateLocale);
  const method = payment.method ?? "transfer";
  const totals: InvoiceDocRow[] = [
    { label: L.invoiceTotal, value: money(invoice.total), kind: "normal" },
    ...(input.paidBefore > 0 ? [{ label: L.paidBefore, value: money(input.paidBefore), kind: "normal" } as InvoiceDocRow] : []),
    { label: L.received, value: money(payment.amount), kind: "total" },
    { label: L.balance, value: paidInFull ? L.paidInFull : money(balance), kind: "normal" },
  ];
  const into = bank && method !== "cash" ? [bank.bankName, bank.name !== bank.bankName ? bank.name : "", bank.accountNumber].filter(Boolean).join(" · ") : "";
  const blocks = [
    ...(into ? [{ label: L.receivedInto, text: `${into} (${bank!.currency})` }] : []),
    ...(payment.notes?.trim() ? [{ label: L.notes, text: payment.notes.trim().replace(/\r\n?/g, "\n") }] : []),
  ];
  const what = invoiceDescription(invoice);
  return {
    ...base,
    title: L.title,
    number: payment.receiptNumber ?? "",
    stamp: undefined,
    meta: [
      { label: L.date, value: day(payment.date), strong: true },
      { label: L.invoice, value: invoice.number },
      { label: L.invoiceDate, value: day(invoice.date) },
      { label: L.method, value: L.methods[method] },
      ...(payment.reference?.trim() ? [{ label: L.reference, value: payment.reference.trim() }] : []),
    ],
    billTo: { ...base.billTo, label: L.receivedFrom },
    showQty: false,
    columns: { ...base.columns, description: L.description, amount: L.amount },
    lines: [{ description: what ? `${L.paymentFor(invoice.number)}: ${what}` : L.paymentFor(invoice.number), qty: "", unitPrice: "", amount: money(payment.amount) }],
    totals,
    totalsNote: ccy !== "IDR" && payment.fxRate > 1 ? `${I.rate}: 1 ${ccy} = ${fmtMoneyAt(payment.fxRate, columnDecimals("IDR", [payment.fxRate]), "IDR")}` : undefined,
    blocks,
  };
}

/**
 * The message a receipt is sent with:
 *   Dear <name>, Thank you for your payment. Please find attached receipt <no> for <amount> received on <date> for
 *   invoice <no>. Invoice <no> is now paid in full. | The balance due on invoice <no> is <amount>. Kind regards, <entity>
 */
export function receiptEmailDraft(input: ReceiptInput & { entity: Pick<Entity, "name" | "legalName"> & ReceiptEntity }, opts: { greetingName?: string; to?: string } = {}): InvoiceEmailDraft {
  const { payment, invoice, entity } = input;
  const ccy = invoice.currency;
  const { balance, paidInFull } = receiptPosition(input);
  const signer = entity.legalName || entity.name;
  const number = payment.receiptNumber ?? "";
  const amount = (x: number) => `${ccy} ${fmtAmount(x, ccy)}`;
  const text = [
    `Dear ${(opts.greetingName ?? invoice.customer.name).trim()},`,
    `Thank you for your payment. Please find attached receipt ${number} for ${amount(payment.amount)} received on ${fmtDate(payment.date)} for invoice ${invoice.number}.`,
    paidInFull ? `Invoice ${invoice.number} is now paid in full.` : `The balance due on invoice ${invoice.number} is ${amount(balance)}.`,
    `Kind regards,\n${signer}`,
  ].join("\n\n");
  return { to: opts.to ?? invoice.customer.email ?? "", subject: `Payment receipt ${number} from ${signer}`, text, filename: `${number || "receipt"}.pdf` };
}
