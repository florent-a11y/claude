"use server";
import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth";
import { BOT_SCOPES, createApiKey, revokeApiKey, type BotScope } from "@/lib/api-keys";
import { db } from "@/lib/db";
import { bool, str } from "@/lib/util";

export interface NewKeyState { key?: string; label?: string; anyRecipient?: boolean; scopes?: BotScope[]; error?: string }

/** A key's creation and its revocation are written on the timeline (settings themselves are not in the audit trail). */
async function note(subject: string, user: { id: string; name: string }): Promise<void> {
  await db.insert("activities", { id: db.newId(), kind: "system", subject, at: new Date().toISOString(), byUserId: user.id, byName: user.name });
}

/** Creates an API key and hands the clear key back to the form once; nothing but its hash is kept. */
export async function createApiKeyAction(_prev: NewKeyState, fd: FormData): Promise<NewKeyState> {
  const user = await requirePermission("admin");
  try {
    const scopes = BOT_SCOPES.filter((x) => fd.getAll("scope").includes(x));
    const { key, record } = await createApiKey({ label: str(fd, "label") ?? "", anyRecipient: bool(fd, "anyRecipient"), scopes }, { name: user.name });
    await note(`API key created: ${record.label} (may: ${(record.scopes ?? []).join(", ")}${record.anyRecipient ? "; any recipient and own message" : ""})`, user);
    revalidatePath("/settings/api");
    return { key, label: record.label, anyRecipient: record.anyRecipient, scopes: record.scopes };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

export async function revokeApiKeyAction(id: string) {
  const user = await requirePermission("admin");
  const k = await revokeApiKey(id, { name: user.name });
  if (k && !k.revokedAt) await note(`API key revoked: ${k.label}`, user);
  revalidatePath("/settings/api");
}
