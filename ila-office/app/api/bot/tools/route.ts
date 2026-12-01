import { toolDefinitions, withBot } from "@/lib/bot-http";

export const runtime = "nodejs";

/** GET /api/bot/tools → the tools this key may use, as function-calling definitions (API key). */
export async function GET(req: Request) {
  return withBot(req, async (key) => toolDefinitions(key, new URL(req.url).origin));
}
