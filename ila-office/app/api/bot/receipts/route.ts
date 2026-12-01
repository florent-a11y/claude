import { botListReceipts } from "@/lib/bot-api";
import { withBot } from "@/lib/bot-http";

export const runtime = "nodejs";

/** GET /api/bot/receipts?invoice=&search=&company=&limit= → { receipts: [...] } (API key). */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  return withBot(req, async () => ({ receipts: await botListReceipts({ invoice: q.get("invoice") ?? undefined, search: q.get("search") ?? undefined, company: q.get("company") ?? undefined, limit: Number(q.get("limit")) || undefined }) }));
}
