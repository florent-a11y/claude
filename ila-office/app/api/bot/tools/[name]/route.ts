import { withBot } from "@/lib/bot-http";
import { callTool } from "@/lib/bot-tools";
import { BotError } from "@/lib/bot-api";

export const runtime = "nodejs";
export const maxDuration = 60;

/** POST /api/bot/tools/<name> with the tool's arguments as the JSON body → the tool's result (API key). */
export async function POST(req: Request, ctx: { params: Promise<{ name: string }> }) {
  const { name } = await ctx.params;
  return withBot(req, async (key) => {
    const text = await req.text();
    let args: unknown = {};
    if (text.trim()) { try { args = JSON.parse(text); } catch { throw new BotError("The body must be JSON: the tool's arguments."); } }
    return callTool(key, name, args);
  });
}
