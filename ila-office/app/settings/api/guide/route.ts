import { guard } from "@/lib/auth";
import { listApiKeys } from "@/lib/api-keys";
import { botGuide } from "@/lib/bot-guide";

export const runtime = "nodejs";

/**
 * Settings, API access: downloads the working guide an administrator hands to whoever runs the bot, to be used as the
 * assistant's instructions. `?key=<id>` gives the guide of that key (its permissions, its sending rule); without it,
 * the guide of a key that works as an administrator and sends to the address on record.
 */
export async function GET(req: Request) {
  const user = await guard("admin");
  if (user instanceof Response) return user;
  const url = new URL(req.url);
  const id = url.searchParams.get("key");
  const key = id ? (await listApiKeys()).find((k) => k.id === id) : undefined;
  if (id && !key) return new Response("Not found", { status: 404 });
  const origin = `${req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "")}://${req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host}`;
  return new Response(botGuide(key ?? { scopes: ["admin"], anyRecipient: false }, { origin }), {
    headers: { "content-type": "text/markdown; charset=utf-8", "content-disposition": 'attachment; filename="ila-office-bot-guide.md"', "cache-control": "private, no-store" },
  });
}
