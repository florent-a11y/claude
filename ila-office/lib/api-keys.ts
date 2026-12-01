/**
 * API keys: how a program that is not a person (an assistant such as a Grok bot, an automation) is let in to do a
 * few named things, today sending invoices and payment receipts (lib/bot-api.ts, /api/bot/*).
 *
 * - An administrator creates a key under Settings → API access and copies it once: only its SHA-256 hash is kept.
 *   The key is random (192 bits), so a plain hash is enough.
 * - A key is not a user: it opens /api/bot/* and nothing else, cannot sign in, and what it does is written in the
 *   audit trail and on the timeline under its label.
 * - By default a key may send a document only to the customer's address on record. "Any address" is a choice made
 *   when the key is created: an assistant that was talked into something cannot then mail documents elsewhere.
 * - A key is revoked in one click and stops working at once. Sending is limited per key and per hour.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { db } from "./db";

export const API_KEY_PREFIX = "ila_";
const SETTING_PREFIX = "api-key:";
/** Documents one key may send in any 60 minutes. */
export const SEND_LIMIT_PER_HOUR = 60;

export interface ApiKey {
  id: string; label: string;
  /** SHA-256 of the key. */ hash: string;
  /** The last four characters, to tell keys apart in the list. */ hint: string;
  /** May send to addresses other than the customer's address on record, and add CC recipients. */ anyRecipient: boolean;
  createdAt: string; createdByName?: string; lastUsedAt?: string; revokedAt?: string; revokedByName?: string;
  /** When it last sent documents (within the hour), for the limit. */ sends?: string[];
}
export type ApiKeyView = Omit<ApiKey, "hash" | "sends"> & { sentLastHour: number };

export class ApiLimitError extends Error {}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(`ila-office:api-key:${key}`).digest("hex");
}

function isKey(v: unknown): v is ApiKey {
  const k = v as Partial<ApiKey> | null;
  return Boolean(k && typeof k === "object" && typeof k.id === "string" && typeof k.hash === "string" && typeof k.label === "string");
}

export async function listApiKeys(): Promise<ApiKey[]> {
  const rows = await db.list("settings", { where: (s) => s.id.startsWith(SETTING_PREFIX) });
  return rows.map((r) => r.value).filter(isKey).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const withinHour = (sends: string[] | undefined, now: number) => (sends ?? []).filter((t) => now - Date.parse(t) < 3_600_000);

export function viewOfKey(k: ApiKey, now = Date.now()): ApiKeyView {
  const { hash: _hash, sends, ...view } = k;
  return { ...view, sentLastHour: withinHour(sends, now).length };
}

async function store(k: ApiKey): Promise<void> {
  await db.upsert("settings", { id: `${SETTING_PREFIX}${k.id}`, value: k, updatedAt: new Date().toISOString() });
}

/** Creates a key. The clear key is returned here and nowhere else, ever. */
export async function createApiKey(input: { label: string; anyRecipient?: boolean }, by?: { name?: string }): Promise<{ key: string; record: ApiKey }> {
  const label = input.label.replace(/[\r\n]+/g, " ").trim().slice(0, 60);
  if (!label) throw new Error("Give the key a name, for example the bot that will use it.");
  const key = `${API_KEY_PREFIX}${randomBytes(24).toString("base64url")}`;
  const record: ApiKey = { id: db.newId(), label, hash: hashApiKey(key), hint: key.slice(-4), anyRecipient: Boolean(input.anyRecipient), createdAt: new Date().toISOString(), createdByName: by?.name };
  await store(record);
  return { key, record };
}

export async function revokeApiKey(id: string, by?: { name?: string }): Promise<ApiKey | null> {
  const k = (await listApiKeys()).find((x) => x.id === id);
  if (!k) return null;
  if (!k.revokedAt) await store({ ...k, revokedAt: new Date().toISOString(), revokedByName: by?.name });
  return k;
}

/** The key behind an `Authorization: Bearer ila_…` header, or null when there is none, it is unknown, or it was revoked. */
export async function authenticateApiKey(header: string | null | undefined): Promise<ApiKey | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  const key = m?.[1] ?? "";
  if (!key.startsWith(API_KEY_PREFIX) || key.length < 24 || key.length > 120) return null;
  const hash = Buffer.from(hashApiKey(key));
  let found: ApiKey | null = null;
  // Every stored key is compared, so the time taken does not tell which one matched.
  for (const k of await listApiKeys()) {
    const stored = Buffer.from(k.hash);
    if (stored.length === hash.length && timingSafeEqual(stored, hash) && !found) found = k;
  }
  if (!found || found.revokedAt) return null;
  if (!found.lastUsedAt || Date.now() - Date.parse(found.lastUsedAt) > 300_000) {
    found = { ...found, lastUsedAt: new Date().toISOString() };
    await store(found).catch(() => undefined);
  }
  return found;
}

/** Counts one document sent by the key; throws when the key has sent its share for the hour. */
export async function countSend(id: string, now = Date.now()): Promise<void> {
  const k = (await listApiKeys()).find((x) => x.id === id);
  if (!k || k.revokedAt) throw new ApiLimitError("This key no longer works.");
  const recent = withinHour(k.sends, now);
  if (recent.length >= SEND_LIMIT_PER_HOUR) throw new ApiLimitError(`This key has sent ${SEND_LIMIT_PER_HOUR} documents in the last hour, which is its limit. Try again later.`);
  await store({ ...k, sends: [...recent, new Date(now).toISOString()], lastUsedAt: new Date(now).toISOString() });
}
