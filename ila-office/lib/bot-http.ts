import { z } from "zod";
import { authenticateApiKey, type ApiKey } from "./api-keys";
import { withAuditActor } from "./audit";
import { BotError } from "./bot-api";

const json = (body: unknown, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/**
 * Wraps a route under /api/bot/: the request must carry a live API key (`Authorization: Bearer ila_…`), everything
 * the handler writes is attributed to that key in the audit trail, and a refusal comes back as `{ "error": "…" }`
 * with a status that says what kind (400 bad request, 403 not allowed for this key, 404 not found, 409 not in a
 * state to be sent, 422 nothing on record, 429 too many, 503 mail not available). Anything unexpected is logged and
 * answered without detail.
 */
export async function withBot(req: Request, handler: (key: ApiKey) => Promise<unknown>): Promise<Response> {
  const key = await authenticateApiKey(req.headers.get("authorization"));
  if (!key) return json({ error: "A valid API key is required, in the header: Authorization: Bearer ila_…" }, 401);
  try {
    return json(await withAuditActor({ name: `${key.label} (API key)` }, () => handler(key)), 200);
  } catch (e) {
    if (e instanceof BotError) return json({ error: e.message }, e.status);
    if (e instanceof z.ZodError) return json({ error: `The request is not in the expected form: ${e.issues.slice(0, 3).map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")}` }, 400);
    console.error("[bot]", e);
    return json({ error: "The request could not be completed." }, 500);
  }
}

export const sendBody = z.object({ company: z.string().max(200).optional(), to: z.string().max(254).optional(), cc: z.array(z.string().max(254)).max(10).optional(), message: z.string().max(5000).optional() });

export async function bodyOf(req: Request): Promise<unknown> {
  try { return await req.json(); } catch { throw new BotError("The body must be JSON."); }
}

/** The description of the API a bot is given (OpenAPI 3.1), with this installation's address. */
export function botOpenApi(origin: string) {
  const err = { description: "Refused. The body is { \"error\": \"why\" }." };
  const send = (what: string, field: string, example: string) => ({
    post: {
      operationId: `send_${what}`, summary: `Email ${what === "invoice" ? "an invoice" : "a payment receipt"} to the client with its PDF attached`,
      description: `Sends to the customer's email address on record, with ILA's standard message unless "message" is given. "to" and "cc" are refused unless the key was created with "may send to any address". ${what === "invoice" ? "A draft or void invoice is not sent." : "A receipt exists once a payment is recorded on the invoice."}`,
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: [field], properties: {
        [field]: { type: "string", description: `Number (${example}) or id.` }, company: { type: "string", description: "Company name or id, when the number exists in several companies." },
        to: { type: "string", format: "email" }, cc: { type: "array", items: { type: "string", format: "email" } }, message: { type: "string", description: "Replaces the standard message." },
      } } } } },
      responses: { "200": { description: "Sent. Says to whom, from which mailbox, and the attachment's name." }, "400": err, "403": err, "404": err, "409": err, "422": err, "429": err, "503": err },
    },
  });
  const list = (what: string, extra: Record<string, unknown>) => ({
    get: {
      operationId: `list_${what}`, summary: what === "invoices" ? "Find invoices, newest first" : "Find payments received on invoices and their receipt numbers, newest first",
      parameters: [
        { name: "search", in: "query", schema: { type: "string" }, description: "Part of a number or of the customer's name." },
        { name: "company", in: "query", schema: { type: "string" }, description: "Company name or id." },
        { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
        ...Object.entries(extra).map(([name, schema]) => ({ name, in: "query", schema })),
      ],
      responses: { "200": { description: `{ "${what}": [ … ] }` }, "401": err, "404": err },
    },
  });
  return {
    openapi: "3.1.0",
    info: { title: "ILA Office: sending invoices and payment receipts", version: "1", description: "For a program holding an API key created under Settings, API access. Every call carries the header Authorization: Bearer <key>." },
    servers: [{ url: origin }],
    security: [{ apiKey: [] }],
    components: { securitySchemes: { apiKey: { type: "http", scheme: "bearer" } } },
    paths: {
      "/api/bot/invoices": list("invoices", { status: { type: "string", enum: ["draft", "sent", "partial", "paid", "void"] } }),
      "/api/bot/invoices/send": send("invoice", "invoice", "INV-2026-0007"),
      "/api/bot/receipts": list("receipts", { invoice: { type: "string", description: "Invoice number or id." } }),
      "/api/bot/receipts/send": send("receipt", "receipt", "RCP-2026-0003"),
    },
  };
}
