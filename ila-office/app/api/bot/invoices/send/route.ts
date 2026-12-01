import { z } from "zod";
import { botSendInvoice } from "@/lib/bot-api";
import { bodyOf, sendBody, withBot } from "@/lib/bot-http";

export const runtime = "nodejs";
export const maxDuration = 60;

/** POST /api/bot/invoices/send { invoice, company?, to?, cc?, message? } → emails the invoice with its PDF (API key). */
export async function POST(req: Request) {
  return withBot(req, async (key) => botSendInvoice(key, sendBody.extend({ invoice: z.string().min(1).max(100) }).parse(await bodyOf(req))));
}
