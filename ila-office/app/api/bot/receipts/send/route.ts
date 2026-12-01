import { z } from "zod";
import { botSendReceipt } from "@/lib/bot-api";
import { bodyOf, sendBody, withBot } from "@/lib/bot-http";

export const runtime = "nodejs";
export const maxDuration = 60;

/** POST /api/bot/receipts/send { receipt, company?, to?, cc?, message? } → emails the payment receipt with its PDF (API key). */
export async function POST(req: Request) {
  return withBot(req, async (key) => botSendReceipt(key, sendBody.extend({ receipt: z.string().min(1).max(100) }).parse(await bodyOf(req))));
}
