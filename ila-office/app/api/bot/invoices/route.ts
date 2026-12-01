import { botListInvoices } from "@/lib/bot-api";
import { withBot } from "@/lib/bot-http";

export const runtime = "nodejs";

/** GET /api/bot/invoices?search=&status=&company=&limit= → { invoices: [...] } (API key). */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  return withBot(req, async () => ({ invoices: await botListInvoices({ search: q.get("search") ?? undefined, status: q.get("status") ?? undefined, company: q.get("company") ?? undefined, limit: Number(q.get("limit")) || undefined }) }));
}
