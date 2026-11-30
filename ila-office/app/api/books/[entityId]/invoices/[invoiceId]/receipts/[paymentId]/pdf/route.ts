import { guard } from "@/lib/auth";
import { BooksError } from "@/lib/books";
import { loadReceipt, receiptPdf } from "@/lib/receipt-services";

export const runtime = "nodejs";

/** Downloads a payment receipt as a PDF (the same file that "Send receipt to client" attaches). */
export async function GET(_req: Request, ctx: { params: Promise<{ entityId: string; invoiceId: string; paymentId: string }> }) {
  const user = await guard("read", (await ctx.params).entityId);
  if (user instanceof Response) return user;
  const { entityId, invoiceId, paymentId } = await ctx.params;
  try {
    const receipt = await loadReceipt(entityId, paymentId);
    if (receipt.invoice.id !== invoiceId) return new Response("Not found", { status: 404 });
    const pdf = await receiptPdf(receipt);
    return new Response(new Uint8Array(pdf), {
      headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="${receipt.payment.receiptNumber}.pdf"`, "cache-control": "private, no-store" },
    });
  } catch (e) {
    if (e instanceof BooksError) return new Response("Not found", { status: 404 });
    throw e;
  }
}
