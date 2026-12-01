import { handleGuide } from "@/lib/bot-http";

export const runtime = "nodejs";

/** GET /api/bot/guide → the working guide of the calling key, as Markdown (or JSON with ?format=json). API key required. */
export async function GET(req: Request) {
  return handleGuide(req);
}
