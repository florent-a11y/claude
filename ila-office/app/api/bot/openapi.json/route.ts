import { botOpenApi, withBot } from "@/lib/bot-http";

export const runtime = "nodejs";

/** GET /api/bot/openapi.json → the description of these calls, to hand to the bot's tool set-up (API key). */
export async function GET(req: Request) {
  return withBot(req, async () => botOpenApi(new URL(req.url).origin));
}
