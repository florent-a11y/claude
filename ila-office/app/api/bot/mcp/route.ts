import { handleMcp } from "@/lib/bot-http";

export const runtime = "nodejs";
export const maxDuration = 60;

/** POST /api/bot/mcp → the bot's tools over the Model Context Protocol (API key in the Authorization header). */
export async function POST(req: Request) {
  return handleMcp(req);
}

/** No server-initiated stream is offered: a client that asks for one is told so and carries on with POST. */
export async function GET() {
  return new Response(null, { status: 405, headers: { allow: "POST" } });
}
